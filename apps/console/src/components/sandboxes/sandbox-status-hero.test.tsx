import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { SandboxResponse, SandboxStatus } from "@/lib/api/types"

import { SandboxStatusHero } from "./sandbox-status-hero"

const sandbox: SandboxResponse = {
  id: "sbx-123",
  name: "example-sandbox",
  status: "active",
  vcpu_count: 2,
  memory_mib: 1024,
  access_token: "test-token",
  metadata: {},
  created_at: "2026-01-01T00:00:00Z",
}

describe("SandboxStatusHero lifecycle transitions", () => {
  it.each([
    ["starting", "Starting"],
    ["pausing", "Pausing"],
    ["resuming", "Resuming"],
    ["migrating", "Migrating"],
  ] as [SandboxStatus, string][])(
    "renders %s without exposing actions that require a stable state",
    (status, label) => {
      render(
        <SandboxStatusHero
          sandbox={{ ...sandbox, status }}
          onStart={vi.fn()}
          onStop={vi.fn()}
          onOpenTerminal={vi.fn()}
          onDelete={vi.fn()}
        />,
      )

      expect(screen.getByRole("heading", { name: sandbox.name })).toBeVisible()
      expect(screen.getByText(label, { exact: true })).toBeVisible()
      expect(screen.queryByRole("button", { name: "Start" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull()
      expect(screen.getByRole("button", { name: "More actions" })).toBeEnabled()
    },
  )
})
