/**
 * Lifecycle + discovery tools:
 * `sandbox_create`, `sandbox_list`, `sandbox_info`,
 * `sandbox_pause`, `sandbox_resume`, `sandbox_kill`.
 */

import {
  ConflictError,
  type BuildStep,
  type NetworkConfig,
} from "@superserve/sdk"
import * as z from "zod"

import type { SandboxClient, TemplateSummary } from "../client.js"
import {
  DEFAULT_NETWORK_LOG_LIMIT,
  MAX_AUTO_DELETE_SECONDS,
  MAX_NETWORK_LOG_LIMIT,
  MAX_MEMORY_SHRINK_AFTER_SECONDS,
  MAX_TIMEOUT_SECONDS,
  MIN_IDLE_TIMEOUT_SECONDS,
  MIN_MEMORY_SHRINK_AFTER_SECONDS,
} from "../constants.js"
import { formatSdkError } from "../lib/errors.js"
import { RESERVED_PREVIEW_PORT } from "../lib/previewUrl.js"
import { toolError, toolOk } from "../lib/result.js"
import type { McpServer } from "../lib/sdk.js"
import { defineTool } from "../lib/tool.js"

/**
 * A `Record<string, string>` schema. A factory — not a shared constant —
 * because reusing one Zod instance for two fields of the *same* tool makes the
 * SDK's zod→JSON-Schema converter dedupe the second into a `$ref`
 * (`#/properties/...`). Strict clients/models (OpenAI function-calling, Gemini)
 * don't resolve `$ref`, so the field silently becomes uncallable. A fresh
 * instance per field keeps every property inlined.
 */
const stringRecord = () => z.record(z.string(), z.string())

/** A `string[]` schema — a factory for the same anti-`$ref` reason as {@link stringRecord}. */
const stringArray = () => z.array(z.string())

interface CreateArgs {
  name?: string
  from_template?: string
  from_snapshot?: string
  vcpu?: number
  memory_mib?: number
  vcpu_max?: number
  memory_max_mib?: number
  timeout_seconds?: number
  idle_timeout_seconds?: number
  auto_delete_seconds?: number
  metadata?: Record<string, string>
  env_vars?: Record<string, string>
  secrets?: Record<string, string>
  allow_out?: string[]
  deny_out?: string[]
  preview_access?: "public" | "private"
}

interface UpdateArgs {
  sandbox_id: string
  metadata?: Record<string, string>
  allow_out?: string[]
  deny_out?: string[]
  auto_delete_seconds?: number | null
  timeout_seconds?: number | null
  idle_timeout_seconds?: number | null
  preview_access?: "public" | "private"
}

interface TemplateCreateArgs {
  name: string
  from: string
  vcpu?: number
  memory_mib?: number
  memory_max_mib?: number
  memory_shrink_after_seconds?: number
  vcpu_max?: number
  size_range?: { vcpu_max?: number; memory_max_mib?: number }
  disk_mib?: number
  run_steps?: string[]
  start_cmd?: string
  ready_cmd?: string
}

interface PreviewUrlArgs {
  sandbox_id: string
  port: number
  expires_in_seconds?: number
}

interface NetworkLogArgs {
  sandbox_id: string
  limit?: number
  before?: string
  verdict?: "allowed" | "blocked" | "failed"
}

interface ListArgs {
  metadata?: Record<string, string>
}

interface TemplateListArgs {
  name_prefix?: string
}

interface IdArg {
  sandbox_id: string
}

/**
 * Build the SDK `network` config from flat `allow_out`/`deny_out` tool args.
 * Returns `undefined` when neither is supplied so an update leaves egress rules
 * untouched (rather than clearing them).
 */
function toNetwork(
  allowOut?: string[],
  denyOut?: string[],
): NetworkConfig | undefined {
  if (allowOut === undefined && denyOut === undefined) return undefined
  return { allowOut, denyOut }
}

export function registerLifecycleTools(
  server: McpServer,
  client: SandboxClient,
): void {
  defineTool<CreateArgs>(
    server,
    "sandbox_create",
    {
      title: "Create a sandbox",
      description:
        "Create a new Superserve sandbox (a Firecracker microVM). Returns the sandbox id to use in " +
        "subsequent tool calls. The sandbox is active and ready immediately.",
      inputSchema: {
        name: z
          .string()
          .optional()
          .describe("Human-readable name (auto-generated if omitted)."),
        from_template: z
          .string()
          .optional()
          .describe(
            "Template (prebuilt base image) name or ID to base the sandbox on. " +
              "Call sandbox_template_list first to see what your team has — don't guess a name.",
          ),
        from_snapshot: z
          .string()
          .optional()
          .describe("Snapshot ID to restore the sandbox from."),
        vcpu: z
          .number()
          .int()
          .min(1)
          .max(32)
          .optional()
          .describe(
            "Fixed vCPU count for this sandbox, both ends of the range included and within the plan's limits. " +
              "With from_template: within the template's size range (vcpu to sizeRange.vcpuMax in sandbox_template_list). " +
              "With from_snapshot: within the CPU range the snapshot recorded from its template. The count stays " +
              "fixed for the sandbox's life unless vcpu_max is set. Omit for the source's default CPU. If a template was " +
              "built before custom sizes were available, rebuild it (or omit vcpu and memory_mib).",
          ),
        memory_mib: z
          .number()
          .int()
          .min(256)
          .max(131072)
          .optional()
          .describe(
            "Fixed memory in MiB for this sandbox. With from_template: a template built with a size range " +
              "for memory (memory_mib to sizeRange.memoryMaxMib). With from_snapshot: a snapshot of a sandbox created with a fixed " +
              "memory_mib. Must be within that range in 2 MiB steps from its minimum, and within the plan's " +
              "limits. Stays fixed for the " +
              "sandbox's life unless memory_max_mib is set. Omit for the source's default memory. If a template was built before " +
              "custom sizes were available, rebuild it (or omit vcpu and memory_mib).",
          ),
        vcpu_max: z
          .number()
          .int()
          .min(1)
          .max(32)
          .optional()
          .describe(
            "Let the chosen vcpu grow under load up to this many vCPUs and shrink back when idle. Requires " +
              "vcpu; must be at least vcpu and within the same template or snapshot range. Omit to keep vcpu fixed.",
          ),
        memory_max_mib: z
          .number()
          .int()
          .min(256)
          .max(131072)
          .optional()
          .describe(
            "Let the chosen memory_mib grow under memory pressure up to this size in MiB and shrink back. " +
              "Requires memory_mib; must be at least memory_mib and within the same template or snapshot " +
              "range in 2 MiB steps. Omit to keep memory_mib fixed.",
          ),
        timeout_seconds: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMEOUT_SECONDS)
          .optional()
          .describe(
            "Auto-pause the sandbox once it has been active this long, used or not (max 604800 = 7 days).",
          ),
        idle_timeout_seconds: z
          .number()
          .int()
          .min(MIN_IDLE_TIMEOUT_SECONDS)
          .max(MAX_TIMEOUT_SECONDS)
          .optional()
          .describe(
            "Auto-pause the sandbox after this long with no activity (60 to 604800 seconds). " +
              "Running commands, open terminals and command streams, file operations and preview " +
              "traffic count as activity. Off when omitted.",
          ),
        auto_delete_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_AUTO_DELETE_SECONDS)
          .optional()
          .describe(
            "Delete the sandbox once continuously paused for this many seconds (0 = delete on " +
              "pause, max 2592000 = 30 days). Resume cancels the countdown. Omit to keep paused " +
              "sandboxes forever.",
          ),
        metadata: stringRecord()
          .optional()
          .describe("Arbitrary key/value tags for filtering in sandbox_list."),
        env_vars: stringRecord()
          .optional()
          .describe(
            "Plain environment variables for commands in the sandbox. Do NOT put credentials " +
              "here — bind them with `secrets` instead so the real value never enters the sandbox.",
          ),
        secrets: stringRecord()
          .optional()
          .describe(
            "Bind team-stored secrets to env vars: { ENV_VAR: secret_name }. The agent sees a " +
              "proxy token; the platform swaps in the real credential at egress. List bindable " +
              "secrets with secret_list. Create secrets via the Superserve SDK/console.",
          ),
        allow_out: stringArray()
          .optional()
          .describe(
            "Egress allow rules — domain patterns (e.g. 'api.github.com', '*.github.com'), IPs, or CIDRs to permit. " +
              "For a strict allowlist (deny everything except these), always also pass deny_out: ['0.0.0.0/0']. " +
              "Do not use allow_out alone to keep other egress open: it can also block destinations that are not " +
              "listed, so list every host the workload needs. If the allowlist has domain rules or " +
              "the workload resolves hostnames, also include the sandbox DNS resolvers '1.1.1.1/32' and '8.8.8.8/32', " +
              "or no hostname will resolve; leave them out of an IP-only allowlist.",
          ),
        deny_out: stringArray()
          .optional()
          .describe(
            "Egress deny rules — IPs or CIDRs, no domains (a bare IP is stored as its /32; use '0.0.0.0/0' to deny all " +
              "egress). Combine deny_out: ['0.0.0.0/0'] with allow_out to lock the sandbox down to just the allowed " +
              "destinations; deny-all also blocks DNS, so allow_out needs '1.1.1.1/32' and '8.8.8.8/32' whenever names must resolve.",
          ),
        preview_access: z
          .enum(["public", "private"])
          .optional()
          .describe(
            "Default access for newly published ports. 'private' requires a per-port credential; " +
              "'public' requires publication but no credential (default).",
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      name,
      from_template,
      from_snapshot,
      vcpu,
      memory_mib,
      vcpu_max,
      memory_max_mib,
      timeout_seconds,
      idle_timeout_seconds,
      auto_delete_seconds,
      metadata,
      env_vars,
      secrets,
      allow_out,
      deny_out,
      preview_access,
    }) => {
      try {
        const s = await client.create({
          name,
          fromTemplate: from_template,
          fromSnapshot: from_snapshot,
          vcpu,
          memoryMib: memory_mib,
          vcpuMax: vcpu_max,
          memoryMaxMib: memory_max_mib,
          timeoutSeconds: timeout_seconds,
          idleTimeoutSeconds: idle_timeout_seconds,
          autoDeleteSeconds: auto_delete_seconds,
          metadata,
          envVars: env_vars,
          secrets,
          network: toNetwork(allow_out, deny_out),
          previewAccess: preview_access,
        })
        return toolOk(
          `created sandbox ${s.id} (${s.name}), status ${s.status}`,
          { ...s },
        )
      } catch (e) {
        // A create conflict is about the source (e.g. a template to rebuild),
        // not a sandbox's state, so the generic sandbox_info hint misleads.
        if (e instanceof ConflictError) return toolError(e.message)
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<TemplateListArgs>(
    server,
    "sandbox_template_list",
    {
      title: "List templates",
      description:
        "List the templates (prebuilt base images) your team can launch sandboxes from. Call this " +
        "before sandbox_create to choose a from_template instead of guessing a name. Official " +
        "templates are curated by Superserve, available to every team, and named with the reserved " +
        "`superserve/` prefix — e.g. `superserve/python-3.11`, `superserve/node-22`, " +
        "`superserve/openclaw`; names without that prefix are your team's own templates. Returns " +
        "each template's name, status, and resources; only templates whose status is ready can be used.",
      inputSchema: {
        name_prefix: z
          .string()
          .optional()
          .describe(
            "Only return templates whose name starts with this prefix — e.g. 'superserve/' " +
              "for the official curated templates, or 'python'.",
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ name_prefix }) => {
      try {
        const templates = await client.listTemplates(name_prefix)
        const text = templates.length
          ? templates
              .map(
                (t) =>
                  `${t.name}\t${t.status}\t${cpuText(t.vcpu, t.vcpuMax)} / ${memoryText(t.memoryMib, t.memoryMaxMib)}${sizeRangeText(t)}`,
              )
              .join("\n")
          : "(no templates)"
        return toolOk(text, { templates })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<TemplateCreateArgs>(
    server,
    "sandbox_template_create",
    {
      title: "Build a custom template",
      description:
        "Build a reusable template (base image) so you can launch sandboxes with a specific vCPU/memory/disk " +
        "shape or preinstalled software. Sandboxes inherit the template's resources; set size_range to let " +
        "sandbox_create pick a fixed vcpu or memory_mib within it. The build runs asynchronously: this " +
        "returns immediately with status 'building' (or 'pending'). Poll sandbox_template_list (filter by name) " +
        "until the template's status is 'ready' before passing it to sandbox_create's from_template. A build " +
        "can take a few minutes.",
      inputSchema: {
        name: z
          .string()
          .describe(
            "Template name (your team's namespace; cannot start with the reserved 'superserve/').",
          ),
        from: z
          .string()
          .describe(
            "Base image to build from, e.g. a Docker image like 'python:3.11' or 'ubuntu:24.04'.",
          ),
        vcpu: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("vCPU count for sandboxes built from this template."),
        memory_mib: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Memory (MiB) for sandboxes built from this template."),
        memory_max_mib: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Optional ceiling (MiB) sandboxes from this template can grow memory to while running; " +
              "memory_mib stays the boot size. Must exceed memory_mib, be at most 4 times it, and differ " +
              "from it by a multiple of 128. Omit for a fixed memory size.",
          ),
        memory_shrink_after_seconds: z
          .number()
          .int()
          .min(MIN_MEMORY_SHRINK_AFTER_SECONDS)
          .max(MAX_MEMORY_SHRINK_AFTER_SECONDS)
          .optional()
          .describe(
            "Optional. How long, in seconds, a sandbox's memory must stay low after growing before " +
              "it shrinks back toward memory_mib (60 to 1800). Requires memory_max_mib. Sandboxes " +
              "created from the template inherit it. Omit for the platform default.",
          ),
        vcpu_max: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Optional ceiling sandboxes from this template can grow their vCPU count to while running; " +
              "vcpu stays the starting count. Must exceed vcpu, be at most 4 times it and at most 32. " +
              "Omit for a fixed vCPU count.",
          ),
        size_range: z
          .object({
            vcpu_max: z.number().int().positive().optional(),
            memory_max_mib: z.number().int().positive().optional(),
          })
          .optional()
          .describe(
            "Optional. Lets sandbox_create choose a fixed vcpu or memory_mib for each sandbox, from the " +
              "template's vcpu / memory_mib up to these maximums. Each maximum follows the same limits as " +
              "vcpu_max / memory_max_mib, and must equal it when both are set. A sandbox that chooses a size " +
              "does not grow.",
          ),
        disk_mib: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Disk (MiB) for sandboxes built from this template."),
        run_steps: stringArray()
          .optional()
          .describe(
            "Shell commands run in order at build time, e.g. ['pip install numpy', 'apt-get install -y git']. " +
              "Use these for env/workdir too (e.g. 'export X=Y && ...').",
          ),
        start_cmd: z
          .string()
          .optional()
          .describe(
            "Command to start when a sandbox boots from this template.",
          ),
        ready_cmd: z
          .string()
          .optional()
          .describe(
            "Command that must exit 0 before the build is considered ready.",
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      name,
      from,
      vcpu,
      memory_mib,
      memory_max_mib,
      memory_shrink_after_seconds,
      vcpu_max,
      size_range,
      disk_mib,
      run_steps,
      start_cmd,
      ready_cmd,
    }) => {
      try {
        const steps: BuildStep[] | undefined = run_steps?.map((run) => ({
          run,
        }))
        const t = await client.createTemplate({
          name,
          from,
          vcpu,
          memoryMib: memory_mib,
          memoryMaxMib: memory_max_mib,
          memoryShrinkAfterSeconds: memory_shrink_after_seconds,
          vcpuMax: vcpu_max,
          sizeRange: size_range && {
            vcpuMax: size_range.vcpu_max,
            memoryMaxMib: size_range.memory_max_mib,
          },
          diskMib: disk_mib,
          steps,
          startCmd: start_cmd,
          readyCmd: ready_cmd,
        })
        return toolOk(
          `building template ${t.name} (${cpuText(t.vcpu, t.vcpuMax)} / ${memoryText(t.memoryMib, t.memoryMaxMib)}${sizeRangeText(t)}), status ${t.status}. ` +
            `Poll sandbox_template_list until status is 'ready', then use from_template: "${t.name}".`,
          { template: t },
        )
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<ListArgs>(
    server,
    "sandbox_list",
    {
      title: "List sandboxes",
      description:
        "List your sandboxes (active and paused), optionally filtered by metadata. " +
        "Returns ids, names, and statuses.",
      inputSchema: {
        metadata: stringRecord()
          .optional()
          .describe(
            "Filter to sandboxes whose metadata matches these key/values.",
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ metadata }) => {
      try {
        const sandboxes = await client.list(metadata)
        const text = sandboxes.length
          ? sandboxes.map((s) => `${s.id}  ${s.status}\t${s.name}`).join("\n")
          : "(no sandboxes)"
        return toolOk(text, { sandboxes })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<IdArg>(
    server,
    "sandbox_info",
    {
      title: "Get sandbox details",
      description:
        "Get current details (status, resources, metadata, timeouts) for one sandbox by id. " +
        "Read-only — does not resume a paused sandbox.",
      inputSchema: {
        sandbox_id: z.string().describe("ID of the sandbox."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ sandbox_id }) => {
      try {
        const i = await client.info(sandbox_id)
        const structured: Record<string, unknown> = {
          id: i.id,
          name: i.name,
          status: i.status,
          vcpu_count: i.vcpuCount,
          memory_mib: i.memoryMib,
          created_at: toIsoOrUndefined(i.createdAt),
          metadata: i.metadata,
        }
        if (i.memoryMaxMib !== undefined) {
          structured.memory_max_mib = i.memoryMaxMib
        }
        if (i.memoryShrinkAfterSeconds !== undefined) {
          structured.memory_shrink_after_seconds = i.memoryShrinkAfterSeconds
        }
        if (i.vcpuMax !== undefined) {
          structured.vcpu_max = i.vcpuMax
        }
        if (i.timeoutSeconds !== undefined) {
          structured.timeout_seconds = i.timeoutSeconds
        }
        if (i.idleTimeoutSeconds !== undefined) {
          structured.idle_timeout_seconds = i.idleTimeoutSeconds
        }
        if (i.autoDeleteSeconds !== undefined) {
          structured.auto_delete_seconds = i.autoDeleteSeconds
        }
        if (i.autoDeleteAt !== undefined) {
          structured.auto_delete_at = toIsoOrUndefined(i.autoDeleteAt)
        }
        if (i.network) {
          structured.network = {
            allow_out: i.network.allowOut,
            deny_out: i.network.denyOut,
          }
        }
        if (i.secrets?.length) {
          // Bindings only (env var → secret name + revoked); never the value.
          structured.secrets = i.secrets.map((b) => ({
            env_key: b.envKey,
            secret_name: b.secretName,
            revoked: b.revoked,
          }))
        }
        return toolOk(
          `${i.id} (${i.name}) — ${i.status}, ${cpuText(i.vcpuCount, i.vcpuMax)} / ${memoryText(i.memoryMib, i.memoryMaxMib)}`,
          structured,
        )
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<IdArg>(
    server,
    "sandbox_pause",
    {
      title: "Pause a sandbox",
      description:
        "Pause a sandbox to save resources. State is preserved; resume it, or just run a command " +
        "(exec auto-resumes).",
      inputSchema: {
        sandbox_id: z.string().describe("ID of the sandbox to pause."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ sandbox_id }) => {
      try {
        await client.pause(sandbox_id)
        return toolOk(`paused ${sandbox_id}`, {
          id: sandbox_id,
          status: "paused",
        })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<IdArg>(
    server,
    "sandbox_resume",
    {
      title: "Resume a sandbox",
      description:
        "Explicitly resume a paused sandbox. Usually unnecessary — sandbox_exec and the file tools " +
        "auto-resume a paused sandbox.",
      inputSchema: {
        sandbox_id: z.string().describe("ID of the sandbox to resume."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ sandbox_id }) => {
      try {
        const s = await client.resume(sandbox_id)
        return toolOk(`resumed ${s.id}`, { id: s.id, status: "active" })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<IdArg>(
    server,
    "sandbox_kill",
    {
      title: "Delete a sandbox",
      description:
        "Permanently delete a sandbox and all its state. Irreversible. Idempotent — deleting an " +
        "already-deleted sandbox succeeds.",
      inputSchema: {
        sandbox_id: z.string().describe("ID of the sandbox to delete."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ sandbox_id }) => {
      try {
        await client.kill(sandbox_id)
        return toolOk(`deleted ${sandbox_id}`, {
          id: sandbox_id,
          deleted: true,
        })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<UpdateArgs>(
    server,
    "sandbox_update",
    {
      title: "Update a sandbox",
      description:
        "Change a sandbox's metadata, egress network rules, auto-delete window, or auto-pause timeouts after " +
        "creation. Use this to lock down or open up outbound network access (rules apply to new connections), " +
        "or to schedule cleanup of a sandbox you no longer need running. Only the fields you pass are changed.",
      inputSchema: {
        sandbox_id: z.string().describe("ID of the sandbox to update."),
        metadata: stringRecord()
          .optional()
          .describe("Replacement key/value metadata tags."),
        allow_out: stringArray()
          .optional()
          .describe(
            "Egress allow rules — domain patterns, IPs, or CIDRs to permit. For a strict allowlist, always also pass " +
              "deny_out: ['0.0.0.0/0']. allow_out alone can also block destinations that are not listed, so list every " +
              "host the workload needs; if it has domain rules or the workload resolves hostnames, include the sandbox " +
              "DNS resolvers '1.1.1.1/32' and '8.8.8.8/32'.",
          ),
        deny_out: stringArray()
          .optional()
          .describe(
            "Egress deny rules — IPs or CIDRs, no domains (a bare IP is stored as its /32; '0.0.0.0/0' denies all egress). " +
              "Combine with allow_out to lock down egress; deny-all also blocks DNS, so allow_out needs '1.1.1.1/32' and " +
              "'8.8.8.8/32' whenever names must resolve.",
          ),
        auto_delete_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_AUTO_DELETE_SECONDS)
          .nullable()
          .optional()
          .describe(
            "Delete the sandbox once continuously paused for this many seconds (max 2592000 = 30 " +
              "days); the countdown starts now if it is already paused. Pass null to disable " +
              "auto-delete. Omit to leave unchanged.",
          ),
        timeout_seconds: z
          .number()
          .int()
          .positive()
          .max(MAX_TIMEOUT_SECONDS)
          .nullable()
          .optional()
          .describe(
            "Auto-pause the sandbox once it has been active this long, used or not (max 604800 = " +
              "7 days). Pass null to disable. Omit to leave unchanged.",
          ),
        idle_timeout_seconds: z
          .number()
          .int()
          .min(MIN_IDLE_TIMEOUT_SECONDS)
          .max(MAX_TIMEOUT_SECONDS)
          .nullable()
          .optional()
          .describe(
            "Auto-pause the sandbox after this long with no activity (60 to 604800 seconds). " +
              "Pass null to turn idle pausing off. Omit to leave unchanged.",
          ),
        preview_access: z
          .enum(["public", "private"])
          .optional()
          .describe(
            "Change the default access for newly published ports. Existing ports keep their own mode.",
          ),
      },
      annotations: {
        readOnlyHint: false,
        // auto_delete_seconds can schedule (or, at 0 on a paused sandbox,
        // effectively trigger) deletion, so this tool is destructive.
        destructiveHint: true,
        // Re-arming auto_delete_seconds on a paused sandbox restarts the
        // countdown from now, so the same call repeated moves the deadline —
        // not idempotent.
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      sandbox_id,
      metadata,
      allow_out,
      deny_out,
      auto_delete_seconds,
      timeout_seconds,
      idle_timeout_seconds,
      preview_access,
    }) => {
      try {
        await client.update(sandbox_id, {
          metadata,
          network: toNetwork(allow_out, deny_out),
          autoDeleteSeconds: auto_delete_seconds,
          timeoutSeconds: timeout_seconds,
          idleTimeoutSeconds: idle_timeout_seconds,
          previewAccess: preview_access,
        })
        return toolOk(`updated ${sandbox_id}`, { id: sandbox_id })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<PreviewUrlArgs>(
    server,
    "sandbox_preview_url",
    {
      title: "Publish a port and get its preview URL",
      description:
        "Publish a sandbox port and return a browser-ready preview URL. Private ports receive an expiring " +
        "signed URL; public ports receive a clean URL, and unpublished ports remain closed. This does " +
        "not verify that a process is listening (start one with sandbox_exec, e.g. `python3 -m http.server 8000`).",
      inputSchema: {
        sandbox_id: z.string().describe("ID of the sandbox."),
        port: z
          .number()
          .int()
          .min(1024)
          .max(65535)
          .refine((port) => port !== RESERVED_PREVIEW_PORT, {
            message: `Port ${RESERVED_PREVIEW_PORT} is reserved for sandbox control traffic.`,
          })
          .describe("The port a process is (or will be) listening on."),
        expires_in_seconds: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMEOUT_SECONDS)
          .optional()
          .describe(
            "Private signed-link lifetime in seconds (default 3600, max 604800 = 7 days). Ignored for public previews.",
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ sandbox_id, port, expires_in_seconds }) => {
      try {
        const link = await client.previewUrl(
          sandbox_id,
          port,
          expires_in_seconds ?? 3600,
        )
        return toolOk(link.url, { sandbox_id, port, ...link })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )

  defineTool<NetworkLogArgs>(
    server,
    "sandbox_network_log",
    {
      title: "Audit a sandbox's egress",
      description:
        "List the outbound network connections a sandbox made (newest first) — host, verdict (allowed/blocked), " +
        "bytes, and credential-injected requests. Use it to audit what a sandbox actually reached and to verify " +
        "allow_out/deny_out rules. When has_more is true, pass next_cursor as before to fetch the next page. " +
        "Read-only — does not resume a paused sandbox.",
      inputSchema: {
        sandbox_id: z.string().describe("ID of the sandbox."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Max rows to return (default ${DEFAULT_NETWORK_LOG_LIMIT}, capped at ${MAX_NETWORK_LOG_LIMIT}).`,
          ),
        before: z
          .string()
          .optional()
          .describe(
            "Pagination cursor from the previous page's next_cursor, or an RFC3339 timestamp to return older events.",
          ),
        verdict: z
          .enum(["allowed", "blocked", "failed"])
          .optional()
          .describe("Filter to connections with this verdict."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ sandbox_id, limit, before, verdict }) => {
      try {
        const capped = Math.min(
          limit ?? DEFAULT_NETWORK_LOG_LIMIT,
          MAX_NETWORK_LOG_LIMIT,
        )
        const page = await client.networkLog(sandbox_id, {
          limit: capped,
          before,
          verdict,
        })
        const text = page.events.length
          ? page.events
              .map((e) =>
                e.kind === "request"
                  ? `${e.ts.toISOString()}\treq ${e.method ?? ""} ${e.host ?? ""}${e.path ?? ""} → ${e.status ?? ""}`
                  : `${e.ts.toISOString()}\t${e.verdict ?? "conn"} ${e.host ?? e.dstIp ?? ""}`,
              )
              .join("\n")
          : "(no network activity)"
        return toolOk(text, {
          events: page.events,
          has_more: page.hasMore,
          next_cursor: page.nextCursor,
        })
      } catch (e) {
        return toolError(formatSdkError(e))
      }
    },
  )
}

/**
 * ISO-8601 string for a Date, or undefined when it is missing or invalid.
 * Guards `.toISOString()`, which throws a RangeError on an Invalid Date — a case
 * optional chaining would not catch (the value is a Date object, just NaN).
 */
function cpuText(min: number, max: number | undefined): string {
  return max === undefined ? `${min} vCPU` : `${min}-${max} vCPU`
}

function memoryText(min: number, max: number | undefined): string {
  return max === undefined ? `${min} MiB` : `${min}-${max} MiB`
}

function sizeRangeText(t: TemplateSummary): string {
  const parts = []
  if (t.sizeRange?.vcpuMax !== undefined)
    parts.push(cpuText(t.vcpu, t.sizeRange.vcpuMax))
  if (t.sizeRange?.memoryMaxMib !== undefined)
    parts.push(memoryText(t.memoryMib, t.sizeRange.memoryMaxMib))
  return parts.length ? `, size range ${parts.join(" / ")}` : ""
}

function toIsoOrUndefined(d: Date | undefined): string | undefined {
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined
}
