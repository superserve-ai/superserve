import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ComponentProps } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { SandboxListItem } from "@/lib/api/types"

import { SandboxTableRow } from "./sandbox-table-row"

const { rowPush, linkPush } = vi.hoisted(() => ({
  rowPush: vi.fn(),
  linkPush: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: rowPush }),
}))

// Keep anchor semantics and model Next's navigation separately from the row.
vi.mock("next/link", () => ({
  default: ({ onClick, href, children, ...props }: ComponentProps<"a">) => (
    <a
      {...props}
      href={href}
      onClick={(event) => {
        onClick?.(event)
        if (
          !event.defaultPrevented &&
          event.button === 0 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey
        ) {
          event.preventDefault()
          linkPush(href)
        }
      }}
    >
      {children}
    </a>
  ),
}))

const sandbox: SandboxListItem = {
  id: "sbx-123",
  name: "example-sandbox",
  status: "active",
  vcpu_count: 2,
  memory_mib: 1024,
  metadata: {},
  created_at: "2026-01-01T00:00:00Z",
}
const href = `/sandboxes/${sandbox.id}/`

function mount(row: SandboxListItem = sandbox) {
  const onToggle = vi.fn()
  render(
    <table>
      <tbody>
        <SandboxTableRow
          sandbox={row}
          selected={false}
          onToggle={onToggle}
          onConnect={vi.fn()}
          onDelete={vi.fn()}
          onPause={vi.fn()}
          onResume={vi.fn()}
          onOpenTerminal={vi.fn()}
          onTakeSnapshot={vi.fn()}
        />
      </tbody>
    </table>,
  )
  return { onToggle }
}

beforeEach(() => vi.clearAllMocks())

describe("SandboxTableRow accessibility", () => {
  it("exposes the sandbox name as a link without making the row interactive", () => {
    mount()

    expect(screen.getByRole("link", { name: sandbox.name })).toHaveAttribute(
      "href",
      href,
    )
    const row = screen.getByRole("row")
    expect(row).not.toHaveAttribute("tabindex")
    expect(row).not.toHaveAttribute("role")
  })

  it("allows Tab followed by Enter to navigate once through the name link", async () => {
    const user = userEvent.setup()
    mount()
    const link = screen.getByRole("link", { name: sandbox.name })

    for (let i = 0; i < 10 && document.activeElement !== link; i++) {
      await user.tab()
    }
    expect(link).toHaveFocus()

    vi.clearAllMocks()
    await user.keyboard("{Enter}")

    expect(linkPush).toHaveBeenCalledExactlyOnceWith(href)
    expect(rowPush).toHaveBeenCalledTimes(0)
  })

  it("clicks the name link without also navigating through the row", async () => {
    const user = userEvent.setup()
    mount()

    vi.clearAllMocks()
    await user.click(screen.getByRole("link", { name: sandbox.name }))

    expect(linkPush).toHaveBeenCalledExactlyOnceWith(href)
    expect(rowPush).toHaveBeenCalledTimes(0)
  })

  it.each(["ctrlKey", "metaKey", "shiftKey", "altKey"])(
    "preserves native %s clicks without navigating through the row",
    (modifier) => {
      mount()

      vi.clearAllMocks()
      const nativeBehaviorAllowed = fireEvent.click(
        screen.getByRole("link", { name: sandbox.name }),
        { button: 0, [modifier]: true },
      )

      expect(nativeBehaviorAllowed).toBe(true)
      expect(linkPush).toHaveBeenCalledTimes(0)
      expect(rowPush).toHaveBeenCalledTimes(0)
    },
  )

  it("preserves native middle clicks without navigating through the row", () => {
    mount()
    const link = screen.getByRole("link", { name: sandbox.name })
    const event = new MouseEvent("auxclick", {
      button: 1,
      bubbles: true,
      cancelable: true,
    })

    vi.clearAllMocks()
    expect(fireEvent(link, event)).toBe(true)
    expect(event.defaultPrevented).toBe(false)
    expect(linkPush).toHaveBeenCalledTimes(0)
    expect(rowPush).toHaveBeenCalledTimes(0)
  })

  it("keeps the resources cell as a mouse navigation target", async () => {
    const user = userEvent.setup()
    mount()

    vi.clearAllMocks()
    await user.click(screen.getByRole("cell", { name: "2CPU | 1024MB" }))

    expect(rowPush).toHaveBeenCalledExactlyOnceWith(href)
    expect(linkPush).toHaveBeenCalledTimes(0)
  })

  it("toggles the checkbox without navigating", async () => {
    const user = userEvent.setup()
    const { onToggle } = mount()

    vi.clearAllMocks()
    await user.click(
      screen.getByRole("checkbox", { name: `Select ${sandbox.name}` }),
    )

    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(rowPush).toHaveBeenCalledTimes(0)
    expect(linkPush).toHaveBeenCalledTimes(0)
  })

  it.each(["Connect", "Stop", "Sandbox actions"])(
    "does not navigate when clicking %s in the actions cell",
    async (name) => {
      const user = userEvent.setup()
      mount()

      vi.clearAllMocks()
      await user.click(screen.getByRole("button", { name }))

      expect(rowPush).toHaveBeenCalledTimes(0)
      expect(linkPush).toHaveBeenCalledTimes(0)
    },
  )
})

describe("SandboxTableRow memory", () => {
  it("shows the memory a growable sandbox holds within its range", () => {
    mount({ ...sandbox, memory_max_mib: 4096, memory_current_mib: 3072 })
    expect(
      screen.getByRole("cell", { name: "2CPU | 3072 of 1024–4096MB" }),
    ).toBeInTheDocument()
  })

  it("shows only the range until the current size is known", () => {
    mount({ ...sandbox, memory_max_mib: 4096, memory_current_mib: null })
    expect(
      screen.getByRole("cell", { name: "2CPU | 1024–4096MB" }),
    ).toBeInTheDocument()
  })

  it("shows a sized sandbox's growth ceiling as its range", () => {
    mount({
      ...sandbox,
      vcpu_max: 6,
      memory_max_mib: 8192,
      memory_current_mib: 2048,
    })
    expect(
      screen.getByRole("cell", { name: "2–6CPU | 2048 of 1024–8192MB" }),
    ).toBeInTheDocument()
  })
})

describe("SandboxTableRow lifecycle actions", () => {
  it.each([
    ["starting", "Starting…"],
    ["pausing", "Pausing…"],
    ["resuming", "Resuming…"],
    ["migrating", "Migrating…"],
    ["failed", "Failed"],
  ] as [SandboxListItem["status"], string][])(
    "does not offer Start or Stop while %s",
    (status, label) => {
      mount({ ...sandbox, status })
      expect(screen.getByRole("button", { name: label })).toBeDisabled()
      expect(screen.queryByRole("button", { name: "Start" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
    },
  )

  it("allows Start after the sandbox is paused", () => {
    mount({ ...sandbox, status: "paused" })
    expect(screen.getByRole("button", { name: "Start" })).toBeEnabled()
  })
})
