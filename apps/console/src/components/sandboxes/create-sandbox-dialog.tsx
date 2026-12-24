"use client"

import {
  CaretDownIcon,
  CheckIcon,
  CopyIcon,
  PlusIcon,
  TrashIcon,
} from "@phosphor-icons/react"
import {
  Button,
  cn,
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
  Field,
  HighlightedCode,
  Input,
  Switch,
  useToast,
} from "@superserve/ui"
import { AnimatePresence, LayoutGroup, motion } from "motion/react"
import { usePostHog } from "posthog-js/react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal, flushSync } from "react-dom"

import { CornerBrackets } from "@/components/corner-brackets"
import {
  chosenSizeLine,
  keepMax,
  type SizeMax,
  SizeSection,
  type SizeSource,
  snapshotSource,
  templateSource,
} from "@/components/sandboxes/sandbox-size-section"
import type { SecretBindingEntry } from "@/components/secrets/secret-binding-editor"
import { SecretBindingEditor } from "@/components/secrets/secret-binding-editor"
import { snapshotLabel } from "@/components/snapshots/snapshot-status-badge"
import { useCreateSandbox } from "@/hooks/use-sandboxes"
import { useSnapshots } from "@/hooks/use-snapshots"
import { useTemplates } from "@/hooks/use-templates"
import type { CreateSandboxRequest, PreviewAccessPolicy } from "@/lib/api/types"
import { SANDBOX_EVENTS } from "@/lib/posthog/events"
import { isSystemTemplate } from "@/lib/templates/is-system-template"

const DEFAULT_TEMPLATE = "superserve/base"
const NO_MAX: SizeMax = { vcpu: null, memoryMib: null }

export function generateSandboxName() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
  const bytes = crypto.getRandomValues(new Uint8Array(6))
  const suffix = Array.from(bytes, (byte) =>
    alphabet.charAt(byte % alphabet.length),
  ).join("")
  return `sandbox-${suffix}`
}

interface PickerItem {
  value: string
  label: string
  /** Short mono tag beside the label, e.g. "System" or the resources. */
  tag?: string
}

function SourcePicker({
  value,
  items,
  onChange,
  emptyText,
  placeholder,
}: {
  value: string
  items: PickerItem[]
  onChange: (value: string) => void
  emptyText: string
  placeholder?: string
}) {
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const current = items.find((i) => i.value === value)

  useEffect(() => setMounted(true), [])

  // Track trigger position for the portalled, fixed-positioned panel.
  // Re-measures on scroll / resize so the panel stays anchored even when
  // the dialog's inner scroll container moves.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const measure = () => {
      if (triggerRef.current)
        setRect(triggerRef.current.getBoundingClientRect())
    }
    measure()
    window.addEventListener("resize", measure)
    window.addEventListener("scroll", measure, true)
    return () => {
      window.removeEventListener("resize", measure)
      window.removeEventListener("scroll", measure, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const handlePointer = (e: MouseEvent) => {
      const target = e.target as Node
      if (triggerRef.current?.contains(target)) return
      if (panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", handlePointer)
    document.addEventListener("keydown", handleKey)
    return () => {
      document.removeEventListener("mousedown", handlePointer)
      document.removeEventListener("keydown", handleKey)
    }
  }, [open])

  const panel =
    open && rect && mounted
      ? createPortal(
          <div
            ref={panelRef}
            style={{
              position: "fixed",
              top: rect.bottom + 4,
              left: rect.left,
              width: rect.width,
              zIndex: 100,
            }}
            className="max-h-60 overflow-y-auto border border-dashed border-border bg-surface shadow-lg"
          >
            {items.length === 0 ? (
              <div className="px-3 py-2 font-mono text-xs text-muted">
                {emptyText}
              </div>
            ) : (
              items.map((item) => {
                const selected = item.value === value
                return (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => {
                      onChange(item.value)
                      setOpen(false)
                    }}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors",
                      selected
                        ? "bg-brand/10 text-foreground"
                        : "text-foreground/80 hover:bg-surface-hover",
                    )}
                  >
                    <span className="font-mono">{item.label}</span>
                    {item.tag && (
                      <span className="font-mono text-[10px] text-muted uppercase">
                        {item.tag}
                      </span>
                    )}
                  </button>
                )
              })
            )}
          </div>,
          document.body,
        )
      : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex h-9 w-full items-center justify-between border border-control bg-background px-3 text-sm text-foreground",
          "focus:border-border-focus focus:ring-2 focus:ring-border-focus focus:outline-none",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "truncate font-mono",
              !current && !value && "text-muted",
            )}
          >
            {current?.label ?? (value || placeholder)}
          </span>
          {current?.tag && (
            <span className="font-mono text-[10px] text-muted uppercase">
              {current.tag}
            </span>
          )}
        </span>
        <CaretDownIcon
          className={cn(
            "size-4 shrink-0 text-muted transition-transform",
            open && "rotate-180",
          )}
          weight="light"
        />
      </button>
      {panel}
    </>
  )
}

type Mode = "form" | "code"
type Source = "template" | "snapshot"

const SOURCES: { label: string; value: Source }[] = [
  { label: "Template", value: "template" },
  { label: "Snapshot", value: "snapshot" },
]
type Language = "typescript" | "python"

const LANGUAGES: { label: string; value: Language }[] = [
  { label: "TypeScript", value: "typescript" },
  { label: "Python", value: "python" },
]

const INSTALL_COMMANDS: Record<Language, string> = {
  typescript: "npm install @superserve/sdk",
  python: "pip install superserve",
}

function getCreateSnippet(language: Language): string {
  if (language === "typescript") {
    return `import { Sandbox } from "@superserve/sdk"

const sandbox = await Sandbox.create({
  name: "my-sandbox",
  apiKey: "YOUR_API_KEY",
  previewAccess: "public",
})
console.log(sandbox.id)`
  }

  return `from superserve import Sandbox

sandbox = Sandbox.create(
    name="my-sandbox",
    api_key="YOUR_API_KEY",
    preview_access="public",
)
print(sandbox.id)`
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)

  const copy = async () => {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? "Copied" : "Copy"}
      className="shrink-0 cursor-pointer text-muted transition-colors hover:text-foreground"
    >
      {copied ? (
        <CheckIcon className="size-4 text-success" weight="light" />
      ) : (
        <CopyIcon className="size-4" weight="light" />
      )}
    </button>
  )
}

interface FormState {
  name: string
  timeout: string
  idleTimeout: string
  autoDelete: string
  allowRules: string[]
  denyRules: string[]
  secretEntries: SecretBindingEntry[]
  envEntries: { key: string; value: string }[]
  metadataEntries: { key: string; value: string }[]
  previewAccess: PreviewAccessPolicy
  templateRef?: string
  /** Saved snapshot to continue from; takes the place of `templateRef`. */
  snapshotId?: string
  /** Chosen size (null = the source's default); only sent within its range. */
  vcpu?: number | null
  memoryMib?: number | null
  /** Ceilings the chosen size may grow to; the server checks the range. */
  vcpuMax?: number | null
  memoryMaxMib?: number | null
  /** The selected template's or snapshot's size and choosable ranges. */
  size?: SizeSource
}

/** Max auto-pause timeout (7 days) and auto-delete window (30 days), matching
 *  the control-plane API caps. */
export const MAX_TIMEOUT_SECONDS = 604800
export const MAX_AUTO_DELETE_SECONDS = 2592000
export const MIN_IDLE_TIMEOUT_SECONDS = 60

/**
 * Coerce a form string to a whole-second lifecycle window, or throw if the
 * value is one a `type="number"` field can still emit past its min/max — the
 * dialog submits from a click handler, not a validated form, so fractional,
 * out-of-range, and non-finite inputs (e.g. `Number("1e309")` → `Infinity`,
 * which `JSON.stringify` turns into `null` and the API reads as "disable")
 * reach here. Returns undefined for an empty (unset) field.
 */
export function parseWindowSeconds(
  raw: string,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (raw.trim() === "") return undefined
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(
      `${label} must be a whole number between ${min} and ${max}.`,
    )
  }
  return n
}

function inRange(n: number, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(
      `${label} must be a whole number between ${min} and ${max}.`,
    )
  }
  return n
}

function growthCeiling(
  max: number | null | undefined,
  start: number | undefined,
  label: string,
): number | undefined {
  if (max == null) return undefined
  if (start === undefined)
    throw new Error(`Max ${label} requires a ${label} size.`)
  if (max < start) throw new Error(`Max ${label} must be at least ${label}.`)
  return max > start ? max : undefined
}

/**
 * Build the CreateSandboxRequest payload from the dialog's form state.
 *
 * Exported for unit testing. Keeps the network/env/metadata branches in
 * one place so we can assert shape without driving the full dialog UI.
 *
 * Throws if `timeout`, `idleTimeout` or `autoDelete` hold an invalid number (see
 * {@link parseWindowSeconds}); the dialog surfaces the message as a toast.
 *
 * Rules:
 *  - `name` is trimmed.
 *  - `timeout` / `idleTimeout` / `autoDelete` are only included when set, validated to a
 *    whole number in range.
 *  - `network` is only included when at least one allow or deny rule is
 *    non-empty. Within it, `allow_out` / `deny_out` are each only included
 *    when that specific list has entries.
 *  - `env_vars` / `metadata` are only included when at least one entry has
 *    a non-empty key. Empty string values are allowed but empty keys are
 *    dropped.
 *  - `secrets` is only included when at least one entry has both an env
 *    key and a secret name.
 *  - `from_snapshot` is included when `snapshotId` is set, and then
 *    `from_template` never is; otherwise `from_template` is included when
 *    `templateRef` is non-empty.
 *  - `vcpu` / `memory_mib` are only included when chosen (non-null) and the
 *    source's `size` has a range for that dimension, validated to the range
 *    (memory in 2 MiB steps from the minimum). The default sends nothing.
 *  - `vcpu_max` / `memory_max_mib` need their start size and must be at least
 *    it; one equal to it is fixed and not sent.
 *  - `preview_access` is always explicit so new console sandboxes use the
 *    published-port model instead of the compatibility-only legacy mode.
 */
export function buildCreateSandboxRequest(
  state: FormState,
): CreateSandboxRequest {
  const allowList = state.allowRules.map((r) => r.trim()).filter(Boolean)
  const denyList = state.denyRules.map((r) => r.trim()).filter(Boolean)
  const hasNetwork = allowList.length > 0 || denyList.length > 0

  const secrets: Record<string, string> = {}
  for (const entry of state.secretEntries) {
    const k = entry.key.trim()
    if (k && entry.secret) secrets[k] = entry.secret
  }

  const envVars: Record<string, string> = {}
  for (const entry of state.envEntries) {
    const k = entry.key.trim()
    if (k) envVars[k] = entry.value.trim()
  }

  const metadata: Record<string, string> = {}
  for (const entry of state.metadataEntries) {
    const k = entry.key.trim()
    if (k) metadata[k] = entry.value.trim()
  }

  const timeoutSeconds = parseWindowSeconds(
    state.timeout,
    "Timeout",
    1,
    MAX_TIMEOUT_SECONDS,
  )
  const idleTimeoutSeconds = parseWindowSeconds(
    state.idleTimeout,
    "Idle timeout",
    MIN_IDLE_TIMEOUT_SECONDS,
    MAX_TIMEOUT_SECONDS,
  )
  const autoDeleteSeconds = parseWindowSeconds(
    state.autoDelete,
    "Auto-delete",
    0,
    MAX_AUTO_DELETE_SECONDS,
  )

  const vcpuRange = state.size?.vcpuRange
  const memoryRange = state.size?.memoryRange
  const vcpu =
    vcpuRange && state.vcpu != null
      ? inRange(state.vcpu, "vCPU", vcpuRange.min, vcpuRange.max)
      : undefined
  const memoryMib =
    memoryRange && state.memoryMib != null
      ? inRange(state.memoryMib, "Memory", memoryRange.min, memoryRange.max)
      : undefined
  if (
    memoryMib !== undefined &&
    memoryRange &&
    (memoryMib - memoryRange.min) % 2 !== 0
  ) {
    throw new Error(
      `Memory must be ${memoryRange.min} MiB plus a multiple of 2 MiB.`,
    )
  }
  const vcpuMax = growthCeiling(state.vcpuMax, vcpu, "vCPU")
  const memoryMaxMib = growthCeiling(state.memoryMaxMib, memoryMib, "Memory")

  return {
    name: state.name.trim(),
    preview_access: state.previewAccess,
    ...(state.snapshotId
      ? { from_snapshot: state.snapshotId }
      : state.templateRef
        ? { from_template: state.templateRef }
        : {}),
    ...(vcpu !== undefined ? { vcpu } : {}),
    ...(memoryMib !== undefined ? { memory_mib: memoryMib } : {}),
    ...(vcpuMax !== undefined ? { vcpu_max: vcpuMax } : {}),
    ...(memoryMaxMib !== undefined ? { memory_max_mib: memoryMaxMib } : {}),
    ...(timeoutSeconds !== undefined
      ? { timeout_seconds: timeoutSeconds }
      : {}),
    ...(idleTimeoutSeconds !== undefined
      ? { idle_timeout_seconds: idleTimeoutSeconds }
      : {}),
    ...(autoDeleteSeconds !== undefined
      ? { auto_delete_seconds: autoDeleteSeconds }
      : {}),
    ...(hasNetwork
      ? {
          network: {
            ...(allowList.length > 0 ? { allow_out: allowList } : {}),
            ...(denyList.length > 0 ? { deny_out: denyList } : {}),
          },
        }
      : {}),
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    ...(Object.keys(envVars).length > 0 ? { env_vars: envVars } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  }
}

interface CreateSandboxDialogProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hideTrigger?: boolean
  onCreated?: (sandboxId: string) => void
  /**
   * Template reference to launch the sandbox from — either a UUID or a
   * name. When set, the dialog shows a "From template" banner and the
   * create payload includes `template_id`.
   */
  initialTemplateRef?: string | null
  /** Saved snapshot to preselect; opens the dialog on the Snapshot source. */
  initialSnapshotId?: string | null
}

export function CreateSandboxDialog({
  open: controlledOpen,
  onOpenChange,
  hideTrigger,
  onCreated,
  initialTemplateRef,
  initialSnapshotId,
}: CreateSandboxDialogProps = {}) {
  const posthog = usePostHog()
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const setOpen = onOpenChange ?? setInternalOpen
  const [name, setName] = useState("")
  const [nameError, setNameError] = useState<string>()
  const nameInputRef = useRef<HTMLInputElement>(null)
  const [timeout, setTimeout] = useState("")
  const [idleTimeout, setIdleTimeout] = useState("")
  const [autoDelete, setAutoDelete] = useState("")
  const [allowRules, setAllowRules] = useState<string[]>([])
  const [denyRules, setDenyRules] = useState<string[]>([])
  const [secretEntries, setSecretEntries] = useState<SecretBindingEntry[]>([])
  const [envEntries, setEnvEntries] = useState<
    { key: string; value: string }[]
  >([])
  const [metadataEntries, setMetadataEntries] = useState<
    { key: string; value: string }[]
  >([])
  const [previewAccess, setPreviewAccess] =
    useState<PreviewAccessPolicy>("public")
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [mode, setMode] = useState<Mode>("form")
  const [language, setLanguage] = useState<Language>("typescript")
  const [hoveredMode, setHoveredMode] = useState<string | null>(null)
  const [hoveredLang, setHoveredLang] = useState<string | null>(null)
  const [templateRef, setTemplateRef] = useState<string>(
    initialTemplateRef ?? DEFAULT_TEMPLATE,
  )

  const [source, setSource] = useState<Source>(
    initialSnapshotId ? "snapshot" : "template",
  )
  const [snapshotId, setSnapshotId] = useState(initialSnapshotId ?? "")
  // Chosen size; both null means the template's default.
  const [vcpu, setVcpu] = useState<number | null>(null)
  const [memoryMib, setMemoryMib] = useState<number | null>(null)
  const [sizeMax, setSizeMax] = useState<SizeMax>(NO_MAX)

  useLayoutEffect(() => {
    if (open) {
      setName(generateSandboxName())
    } else {
      setName("")
    }
    setNameError(undefined)
  }, [open])

  // Keep `templateRef` in sync when the caller changes `initialTemplateRef`
  // (e.g. a different Launch action was fired).
  useEffect(() => {
    setTemplateRef(initialTemplateRef ?? DEFAULT_TEMPLATE)
  }, [initialTemplateRef])

  useEffect(() => {
    setSnapshotId(initialSnapshotId ?? "")
    setSource(initialSnapshotId ? "snapshot" : "template")
  }, [initialSnapshotId])

  const { data: templates } = useTemplates()
  const templateOptions = useMemo(() => {
    const list = templates ?? []
    const ready = list.filter((t) => t.status === "ready")
    // Sort: system templates first (ss/* curated), then team by name.
    return [...ready].toSorted((a, b) => {
      const aSys = isSystemTemplate(a)
      const bSys = isSystemTemplate(b)
      if (aSys !== bSys) return aSys ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  }, [templates])

  const selectItems = useMemo(() => {
    const tag = (system: boolean) => (system ? "System" : undefined)
    const mapped = templateOptions.map((t) => ({
      value: t.name,
      label: t.name,
      tag: tag(isSystemTemplate(t)),
    }))
    // Ensure the current value is always in the items list, even if the
    // templates query hasn't resolved yet.
    const names = new Set(mapped.map((t) => t.value))
    if (templateRef && !names.has(templateRef)) {
      return [
        {
          value: templateRef,
          label: templateRef,
          tag: tag(isSystemTemplate({ name: templateRef })),
        },
        ...mapped,
      ]
    }
    return mapped
  }, [templateOptions, templateRef])

  // Only while open: the dialog stays mounted on the sandboxes page.
  const { data: snapshots } = useSnapshots({ enabled: open })
  const readySnapshots = useMemo(
    () => (snapshots ?? []).filter((s) => s.status === "ready"),
    [snapshots],
  )
  const snapshotItems = useMemo(
    () =>
      readySnapshots.map((s) => ({
        value: s.id,
        label: snapshotLabel(s),
        tag: `${s.resources.vcpu_count} vCPU · ${s.resources.memory_mib} MiB`,
      })),
    [readySnapshots],
  )
  const selectedSnapshot = readySnapshots.find((s) => s.id === snapshotId)
  const fromSnapshot = source === "snapshot"
  const selectedTemplate = templateOptions.find(
    (t) => t.name === templateRef || t.id === templateRef,
  )
  const sizeSource = fromSnapshot
    ? selectedSnapshot && snapshotSource(selectedSnapshot.resources)
    : selectedTemplate && templateSource(selectedTemplate)
  const size =
    sizeSource && chosenSizeLine(sizeSource, vcpu, memoryMib, sizeMax)
  // A new source starts at its default size.
  const changeSource =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v)
      setVcpu(null)
      setMemoryMib(null)
      setSizeMax(NO_MAX)
    }

  const createMutation = useCreateSandbox()
  const { addToast } = useToast()

  const handleReset = () => {
    setName("")
    setNameError(undefined)
    setTimeout("")
    setIdleTimeout("")
    setAutoDelete("")
    setAllowRules([])
    setDenyRules([])
    setSecretEntries([])
    setEnvEntries([])
    setMetadataEntries([])
    setPreviewAccess("public")
    setShowAdvanced(false)
    setMode("form")
    setTemplateRef(initialTemplateRef ?? DEFAULT_TEMPLATE)
    setSnapshotId(initialSnapshotId ?? "")
    setSource(initialSnapshotId ? "snapshot" : "template")
    setVcpu(null)
    setMemoryMib(null)
    setSizeMax(NO_MAX)
  }

  const handleCreate = () => {
    // Ignore a late click or Enter during the closing animation.
    if (!open) return
    if (!name.trim()) {
      flushSync(() => setNameError("Enter a name for this sandbox."))
      nameInputRef.current?.focus()
      return
    }

    let payload: CreateSandboxRequest
    try {
      payload = buildCreateSandboxRequest({
        name,
        timeout,
        idleTimeout,
        autoDelete,
        allowRules,
        denyRules,
        secretEntries,
        envEntries,
        metadataEntries,
        previewAccess,
        templateRef: fromSnapshot ? undefined : templateRef || undefined,
        snapshotId: fromSnapshot ? snapshotId : undefined,
        vcpu,
        memoryMib,
        vcpuMax: sizeMax.vcpu,
        memoryMaxMib: sizeMax.memoryMib,
        size: sizeSource,
      })
    } catch (e) {
      addToast(e instanceof Error ? e.message : "Invalid input", "error")
      return
    }

    posthog.capture(SANDBOX_EVENTS.CREATED, {
      has_timeout: !!timeout,
      has_idle_timeout: !!idleTimeout,
      has_auto_delete: !!autoDelete,
      has_network_rules: !!payload.network,
      allow_rule_count: payload.network?.allow_out?.length ?? 0,
      deny_rule_count: payload.network?.deny_out?.length ?? 0,
      secret_count: payload.secrets ? Object.keys(payload.secrets).length : 0,
      env_var_count: payload.env_vars
        ? Object.keys(payload.env_vars).length
        : 0,
      metadata_key_count: payload.metadata
        ? Object.keys(payload.metadata).length
        : 0,
      advanced_expanded: showAdvanced,
      from_template: !!payload.from_template,
      from_snapshot: !!payload.from_snapshot,
      has_vcpu: payload.vcpu !== undefined,
      has_memory_mib: payload.memory_mib !== undefined,
      has_vcpu_max: payload.vcpu_max !== undefined,
      has_memory_max_mib: payload.memory_max_mib !== undefined,
      preview_access: payload.preview_access,
    })

    createMutation.mutate(payload, {
      onSuccess: (sandbox) => {
        setOpen(false)
        handleReset()
        onCreated?.(sandbox.id)
      },
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        setOpen(v)
        if (!v) handleReset()
      }}
    >
      {!hideTrigger && (
        <DialogTrigger render={<Button size="sm" />}>
          <PlusIcon className="size-3.5" weight="light" />
          Create sandbox
        </DialogTrigger>
      )}
      <DialogPopup className="max-w-xl [&>.absolute]:hidden">
        <DialogHeader className="flex flex-row items-center justify-between gap-4 p-6 pb-4">
          <DialogTitle>Create Sandbox</DialogTitle>
          <div
            className="flex items-center gap-1"
            onMouseLeave={() => setHoveredMode(null)}
          >
            {(["form", "code"] as const).map((m) => {
              const isActive = mode === m
              const isHovered = hoveredMode === m
              const label = m === "form" ? "Console" : "SDK"

              return (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMode(m)}
                  onMouseEnter={() => setHoveredMode(m)}
                  className={cn(
                    "relative inline-flex cursor-pointer items-center px-3 py-1 font-mono text-xs transition-colors",
                    isActive
                      ? "text-foreground"
                      : "text-muted hover:text-foreground",
                  )}
                >
                  {isHovered && (
                    <motion.span
                      className="absolute inset-0 bg-brand/10"
                      layoutId="create-mode-hover"
                      transition={{
                        type: "spring",
                        bounce: 0.15,
                        duration: 0.4,
                      }}
                    />
                  )}
                  {isActive && !hoveredMode && (
                    <span className="absolute inset-0 bg-brand/10" />
                  )}
                  {isActive && (
                    <motion.span
                      className="pointer-events-none absolute inset-0"
                      layoutId="create-mode-active"
                      transition={{
                        type: "spring",
                        bounce: 0.15,
                        duration: 0.5,
                      }}
                    >
                      <CornerBrackets size="sm" />
                    </motion.span>
                  )}
                  <span className="relative">{label}</span>
                </button>
              )
            })}
          </div>
        </DialogHeader>

        {mode === "form" ? (
          <>
            <div className="max-h-[60vh] space-y-5 overflow-y-auto p-6 pt-4">
              <Field label="Sandbox name" required error={nameError}>
                <Input
                  ref={nameInputRef}
                  value={name}
                  onChange={(e) => {
                    const value = e.target.value
                    setName(value)
                    if (value.trim()) setNameError(undefined)
                  }}
                />
              </Field>

              <Field label="Source">
                <div className="flex items-center gap-1">
                  {SOURCES.map((s) => (
                    <button
                      key={s.value}
                      type="button"
                      aria-pressed={source === s.value}
                      onClick={() => changeSource(setSource)(s.value)}
                      className={cn(
                        "relative inline-flex cursor-pointer items-center px-3 py-1 font-mono text-xs transition-colors",
                        source === s.value
                          ? "bg-brand/10 text-foreground"
                          : "text-muted hover:text-foreground",
                      )}
                    >
                      {source === s.value && <CornerBrackets size="sm" />}
                      {/* Keep translated text out of the brackets' insertion target. */}
                      <span>{s.label}</span>
                    </button>
                  ))}
                </div>
              </Field>

              {fromSnapshot ? (
                <Field
                  label="Snapshot"
                  required
                  description={
                    selectedSnapshot
                      ? `Starts where the snapshot left off, with its size and ${selectedSnapshot.resources.disk_mib} MiB disk.`
                      : "Starts where the snapshot left off. The snapshot sets vCPU, memory and disk."
                  }
                >
                  <SourcePicker
                    value={snapshotId}
                    items={snapshotItems}
                    onChange={changeSource(setSnapshotId)}
                    emptyText="No ready snapshots available"
                    placeholder="Select a snapshot"
                  />
                </Field>
              ) : (
                <Field
                  label="Template"
                  required
                  description="Base image the sandbox boots from."
                >
                  <SourcePicker
                    value={templateRef}
                    items={selectItems}
                    onChange={changeSource(setTemplateRef)}
                    emptyText="No ready templates available"
                  />
                </Field>
              )}

              {sizeSource && (
                <SizeSection
                  source={sizeSource}
                  vcpu={vcpu}
                  memoryMib={memoryMib}
                  max={sizeMax}
                  onChange={(v, m) => {
                    setVcpu(v)
                    setMemoryMib(m)
                    setSizeMax({
                      vcpu: keepMax(sizeMax.vcpu, v),
                      memoryMib: keepMax(sizeMax.memoryMib, m),
                    })
                  }}
                  onMaxChange={setSizeMax}
                />
              )}

              <button
                type="button"
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="flex w-full cursor-pointer items-center gap-1.5 border-t border-dashed border-border pt-4 font-mono text-xs text-muted uppercase hover:text-foreground"
              >
                <CaretDownIcon
                  className={cn(
                    "size-3 transition-transform",
                    showAdvanced && "rotate-180",
                  )}
                  weight="bold"
                />
                Advanced Options
              </button>

              <AnimatePresence initial={false}>
                {showAdvanced && (
                  <motion.div
                    key="advanced"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: "auto", opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2, ease: "easeInOut" }}
                    className="overflow-hidden"
                  >
                    <div className="space-y-5">
                      <Field
                        label="New preview port access"
                        description="Only explicitly published ports are reachable. Choose the default access for each new port."
                      >
                        <Switch
                          id="preview-authentication"
                          checked={previewAccess === "private"}
                          onCheckedChange={(checked) =>
                            setPreviewAccess(checked ? "private" : "public")
                          }
                          label="Default to private"
                        />
                      </Field>

                      <Field
                        label="Timeout"
                        description="Auto-pause after this many seconds active, used or not (max 604800 = 7 days)"
                      >
                        <Input
                          type="number"
                          placeholder={
                            fromSnapshot ? "Snapshot's timeout" : "No timeout"
                          }
                          suffix="sec"
                          min={1}
                          max={MAX_TIMEOUT_SECONDS}
                          value={timeout}
                          onChange={(e) => setTimeout(e.target.value)}
                        />
                      </Field>

                      <Field
                        label="Idle timeout"
                        description="Auto-pause after this many seconds with no activity. Running commands, open terminals, file operations and preview traffic count as activity. 60 to 604800 (7 days)."
                      >
                        <Input
                          type="number"
                          placeholder="Never pause when idle"
                          suffix="sec"
                          min={MIN_IDLE_TIMEOUT_SECONDS}
                          max={MAX_TIMEOUT_SECONDS}
                          value={idleTimeout}
                          onChange={(e) => setIdleTimeout(e.target.value)}
                        />
                      </Field>

                      <Field
                        label="Auto-delete"
                        description="Delete after this many seconds of continuous pause. 0 = delete as soon as it pauses; blank = keep forever. Max 2592000 (30 days)."
                      >
                        <Input
                          type="number"
                          placeholder="Keep forever"
                          suffix="sec"
                          min={0}
                          max={MAX_AUTO_DELETE_SECONDS}
                          value={autoDelete}
                          onChange={(e) => setAutoDelete(e.target.value)}
                        />
                      </Field>

                      <div className="space-y-4">
                        <span className="block text-sm font-medium text-foreground">
                          Network
                        </span>

                        <div className="grid grid-cols-[160px_1fr] gap-x-4 gap-y-2">
                          <span className="pt-1.5 text-xs text-muted">
                            Allow — domains or CIDRs
                          </span>
                          <div className="space-y-2">
                            {allowRules.map((rule, i) => (
                              <div key={i} className="flex items-center gap-2">
                                <Input
                                  placeholder="api.openai.com"
                                  value={rule}
                                  onChange={(e) => {
                                    const updated = [...allowRules]
                                    updated[i] = e.target.value
                                    setAllowRules(updated)
                                  }}
                                />
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  className="shrink-0"
                                  aria-label={`Remove allow rule ${i + 1}`}
                                  onClick={() =>
                                    setAllowRules(
                                      allowRules.filter((_, j) => j !== i),
                                    )
                                  }
                                >
                                  <TrashIcon
                                    className="size-3.5 text-muted"
                                    weight="light"
                                  />
                                </Button>
                              </div>
                            ))}
                            <Button
                              variant="outline"
                              size="sm"
                              className="ml-auto"
                              onClick={() => setAllowRules([...allowRules, ""])}
                            >
                              <PlusIcon className="size-3.5" weight="light" />
                              Add
                            </Button>
                          </div>
                        </div>

                        <div className="grid grid-cols-[160px_1fr] gap-x-4 gap-y-2">
                          <span className="pt-1.5 text-xs text-muted">
                            Deny — CIDRs
                          </span>
                          <div className="space-y-2">
                            {denyRules.map((rule, i) => (
                              <div key={i} className="flex items-center gap-2">
                                <Input
                                  placeholder="0.0.0.0/0"
                                  value={rule}
                                  onChange={(e) => {
                                    const updated = [...denyRules]
                                    updated[i] = e.target.value
                                    setDenyRules(updated)
                                  }}
                                />
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  className="shrink-0"
                                  aria-label={`Remove deny rule ${i + 1}`}
                                  onClick={() =>
                                    setDenyRules(
                                      denyRules.filter((_, j) => j !== i),
                                    )
                                  }
                                >
                                  <TrashIcon
                                    className="size-3.5 text-muted"
                                    weight="light"
                                  />
                                </Button>
                              </div>
                            ))}
                            <Button
                              variant="outline"
                              size="sm"
                              className="ml-auto"
                              onClick={() => setDenyRules([...denyRules, ""])}
                            >
                              <PlusIcon className="size-3.5" weight="light" />
                              Add
                            </Button>
                          </div>
                        </div>
                      </div>

                      <SecretBindingEditor
                        entries={secretEntries}
                        onChange={setSecretEntries}
                      />

                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium text-foreground">
                            Environment Variables
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setEnvEntries([
                                ...envEntries,
                                { key: "", value: "" },
                              ])
                            }
                          >
                            <PlusIcon className="size-3.5" weight="light" />
                            Add
                          </Button>
                        </div>
                        {envEntries.map((entry, i) => (
                          <div key={i} className="flex items-center gap-2">
                            <Input
                              placeholder="KEY"
                              value={entry.key}
                              onChange={(e) => {
                                const updated = [...envEntries]
                                updated[i] = { ...entry, key: e.target.value }
                                setEnvEntries(updated)
                              }}
                              className="flex-1"
                            />
                            <Input
                              placeholder="value"
                              value={entry.value}
                              onChange={(e) => {
                                const updated = [...envEntries]
                                updated[i] = { ...entry, value: e.target.value }
                                setEnvEntries(updated)
                              }}
                              className="flex-1"
                            />
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="shrink-0"
                              aria-label={`Remove environment variable ${i + 1}`}
                              onClick={() =>
                                setEnvEntries(
                                  envEntries.filter((_, j) => j !== i),
                                )
                              }
                            >
                              <TrashIcon
                                className="size-3.5 text-muted"
                                weight="light"
                              />
                            </Button>
                          </div>
                        ))}
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium text-foreground">
                            Metadata
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setMetadataEntries([
                                ...metadataEntries,
                                { key: "", value: "" },
                              ])
                            }
                          >
                            <PlusIcon className="size-3.5" weight="light" />
                            Add
                          </Button>
                        </div>
                        {metadataEntries.map((entry, i) => (
                          <div key={i} className="flex items-center gap-2">
                            <Input
                              placeholder="key"
                              value={entry.key}
                              onChange={(e) => {
                                const updated = [...metadataEntries]
                                updated[i] = { ...entry, key: e.target.value }
                                setMetadataEntries(updated)
                              }}
                              className="flex-1"
                            />
                            <Input
                              placeholder="value"
                              value={entry.value}
                              onChange={(e) => {
                                const updated = [...metadataEntries]
                                updated[i] = { ...entry, value: e.target.value }
                                setMetadataEntries(updated)
                              }}
                              className="flex-1"
                            />
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="shrink-0"
                              aria-label={`Remove metadata entry ${i + 1}`}
                              onClick={() =>
                                setMetadataEntries(
                                  metadataEntries.filter((_, j) => j !== i),
                                )
                              }
                            >
                              <TrashIcon
                                className="size-3.5 text-muted"
                                weight="light"
                              />
                            </Button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <DialogFooter className="flex-wrap items-center justify-between">
              <span
                data-testid="size-summary"
                className="basis-full font-mono text-xs text-muted tabular-nums sm:basis-auto"
              >
                {size ?? ""}
              </span>
              <div className="flex gap-3">
                <Button variant="outline" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button
                  disabled={
                    (fromSnapshot && !snapshotId) || createMutation.isPending
                  }
                  onClick={handleCreate}
                >
                  {createMutation.isPending ? "Creating..." : "Create Sandbox"}
                </Button>
              </div>
            </DialogFooter>
          </>
        ) : (
          <>
            {/* Language tabs */}
            <LayoutGroup id="create-lang">
              <div
                className="mx-6 flex items-center gap-1 border-b border-dashed border-border py-2"
                onMouseLeave={() => setHoveredLang(null)}
              >
                {LANGUAGES.map((lang) => {
                  const isActive = language === lang.value
                  const isHovered = hoveredLang === lang.value

                  return (
                    <button
                      key={lang.value}
                      type="button"
                      onClick={() => setLanguage(lang.value)}
                      onMouseEnter={() => setHoveredLang(lang.value)}
                      className={cn(
                        "relative inline-flex cursor-pointer items-center px-3 py-1.5 font-mono text-xs transition-colors",
                        isActive
                          ? "text-foreground"
                          : "text-muted hover:text-foreground",
                      )}
                    >
                      {isHovered && (
                        <motion.span
                          className="absolute inset-0 bg-brand/10"
                          layoutId="create-lang-hover"
                          transition={{
                            type: "spring",
                            bounce: 0.15,
                            duration: 0.4,
                          }}
                        />
                      )}
                      {isActive && !hoveredLang && (
                        <span className="absolute inset-0 bg-brand/10" />
                      )}
                      {isActive && (
                        <motion.span
                          className="pointer-events-none absolute inset-0"
                          layoutId="create-lang-active"
                          transition={{
                            type: "spring",
                            bounce: 0.15,
                            duration: 0.5,
                          }}
                        >
                          <CornerBrackets size="sm" />
                        </motion.span>
                      )}
                      <span className="relative">{lang.label}</span>
                    </button>
                  )
                })}
              </div>
            </LayoutGroup>

            <div className="max-h-[60vh] space-y-5 overflow-y-auto p-6 pt-4">
              {/* Step 1: Install */}
              <div className="space-y-2">
                <span className="block text-sm font-medium text-foreground">
                  Install SDK
                </span>
                <div className="flex items-start border border-dashed border-border bg-background px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <HighlightedCode
                      code={INSTALL_COMMANDS[language]}
                      lang="bash"
                    />
                  </div>
                  <CopyButton text={INSTALL_COMMANDS[language]} />
                </div>
              </div>

              {/* Step 2: Create */}
              <div className="space-y-2">
                <span className="block text-sm font-medium text-foreground">
                  Create Sandbox
                </span>
                <div className="flex items-start border border-dashed border-border bg-background px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <HighlightedCode
                      code={getCreateSnippet(language)}
                      lang={language}
                    />
                  </div>
                  <CopyButton text={getCreateSnippet(language)} />
                </div>
              </div>
            </div>

            <DialogFooter>
              <Button onClick={() => setOpen(false)}>Done</Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  )
}
