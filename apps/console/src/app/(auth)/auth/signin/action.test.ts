import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mockSendToSlackHook = vi.fn()
vi.mock("@/lib/slack/send-to-webhook", () => ({
  default: (...args: unknown[]) => mockSendToSlackHook(...args),
}))

import { notifySlackOfNewUser } from "@/lib/slack/signup-notification"

describe("notifySlackOfNewUser", () => {
  beforeEach(() => {
    mockSendToSlackHook.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ["staging", "preview", "Staging"],
    [undefined, "preview", "Preview"],
    [undefined, "development", "Development"],
    [undefined, undefined, "Unknown"],
    ["<!channel>", "production", "Unknown"],
  ])(
    "keeps the blocked signup header and fallback aligned for target %s and environment %s",
    async (target, environment, label) => {
      vi.stubEnv("VERCEL_TARGET_ENV", target)
      vi.stubEnv("VERCEL_ENV", environment)
      await notifySlackOfNewUser("user@example.com", null, "email", {
        kind: "blocked",
        reason: "known_abuse",
      })

      const message = mockSendToSlackHook.mock.calls[0][0]
      const title = `[${label} | shared | target unknown] New User Sign Up`
      expect(message.blocks[0].text.text).toBe(title)
      expect(message.text).toBe(`${title} — ❌ Signup blocked by abuse policy`)
    },
  )

  it("keeps identity fields and annotates the original payload", async () => {
    vi.stubEnv("VERCEL_TARGET_ENV", undefined)
    vi.stubEnv("VERCEL_ENV", "production")
    await notifySlackOfNewUser("user@example.com", "Test User", "google", {
      kind: "eligible",
    })

    expect(mockSendToSlackHook).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "[Production | shared | target unknown] New User Sign Up — ✅ Signup Fingerprint eligible for first account in East",
        blocks: expect.arrayContaining([
          expect.objectContaining({
            type: "header",
            text: expect.objectContaining({
              text: "[Production | shared | target unknown] New User Sign Up",
            }),
          }),
          expect.objectContaining({
            type: "section",
            fields: expect.arrayContaining([
              { type: "mrkdwn", text: "*Email:* user@example.com" },
              { type: "mrkdwn", text: "*Name:* Test User" },
              { type: "mrkdwn", text: "*Provider:* google" },
              {
                type: "mrkdwn",
                text: "*Signup Eligibility:* ✅ Signup Fingerprint eligible for first account in East",
              },
            ]),
          }),
        ]),
      }),
    )
  })

  it("uses safe blocked and unavailable annotations", async () => {
    await notifySlackOfNewUser("", null, "google", {
      kind: "blocked",
      reason: "blocked_email",
    })
    expect(mockSendToSlackHook.mock.calls[0][0].text).toContain(
      "❌ Signup blocked by configured signup restriction",
    )
    expect(mockSendToSlackHook.mock.calls[0][0].blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "section",
          fields: expect.arrayContaining([
            { type: "mrkdwn", text: "*Email:* N/A" },
            { type: "mrkdwn", text: "*Name:* N/A" },
            { type: "mrkdwn", text: "*Provider:* google" },
          ]),
        }),
      ]),
    )

    await notifySlackOfNewUser("user@example.com", null, "google")
    expect(mockSendToSlackHook.mock.calls[1][0].text).toContain(
      "Signup eligibility unavailable",
    )
  })

  it("contains webhook failures", async () => {
    mockSendToSlackHook.mockRejectedValueOnce(new Error("webhook down"))
    await expect(
      notifySlackOfNewUser("user@example.com", null, "email", {
        kind: "unavailable",
      }),
    ).resolves.toBeUndefined()
  })
})
