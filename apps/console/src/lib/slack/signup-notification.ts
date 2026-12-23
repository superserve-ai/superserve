import "server-only"
import {
  normalizeRequestedOffer,
  REQUESTED_OFFER_LABELS,
} from "@/lib/auth/requested-offer"
import sendToSlackHook from "@/lib/slack/send-to-webhook"
import {
  formatSignupEligibility,
  type SignupEligibilityPresentationOutcome,
} from "@/lib/slack/signup-eligibility"

// Names and emails are user-controlled; keep Slack from parsing them as
// mentions or links.
function escapeSlack(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}

// Signup is a shared console event. The eligibility decision can refer to
// a realm without identifying any sandbox deployment.
function signupEnvironment(): string {
  switch (process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV) {
    case "production":
      return "Production"
    case "staging":
      return "Staging"
    case "preview":
      return "Preview"
    case "development":
      return "Development"
    default:
      return "Unknown"
  }
}

/**
 * Send the original signup notification from a server-only continuation.
 *
 * Callers must first obtain and normalize the trusted signup outcome. Keeping
 * this helper outside a `use server` module prevents browser callers from
 * choosing an authoritative-looking eligibility annotation themselves.
 */
export const notifySlackOfNewUser = async (
  email: string,
  fullName: string | null,
  provider: string | null,
  outcome?: SignupEligibilityPresentationOutcome,
  offer?: string,
  awaitingEnterpriseSetup = false,
  signedUpAt: Date = new Date(),
) => {
  try {
    const requestedOffer = normalizeRequestedOffer(offer)
    const annotation = formatSignupEligibility(outcome)
    const annotationText = annotation.emoji
      ? `${annotation.emoji} ${annotation.text}`
      : annotation.text
    const title = `[${signupEnvironment()} | shared | target unknown] New User Sign Up`
    await sendToSlackHook({
      text: `${title} — ${annotationText}`,
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: title, emoji: true },
        },
        {
          type: "section",
          fields: [
            {
              type: "mrkdwn",
              text: `*Email:* ${email ? escapeSlack(email) : "N/A"}`,
            },
            {
              type: "mrkdwn",
              text: `*Name:* ${fullName ? escapeSlack(fullName) : "N/A"}`,
            },
            { type: "mrkdwn", text: `*Provider:* ${provider || "N/A"}` },
            ...(requestedOffer
              ? [
                  {
                    type: "mrkdwn",
                    text: `*Requested offer:* ${REQUESTED_OFFER_LABELS[requestedOffer]}`,
                  },
                ]
              : []),
            ...(awaitingEnterpriseSetup
              ? [
                  {
                    type: "mrkdwn",
                    text: "*Enterprise:* no access until staff grant it in Admin › Pending Signups",
                  },
                ]
              : []),
            {
              type: "mrkdwn",
              text: `*Signup Eligibility:* ${annotationText}`,
            },
          ],
        },
        { type: "divider" },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Signed up on ${signedUpAt.toLocaleString()}`,
            },
          ],
        },
      ],
    })
  } catch (error) {
    console.error("Error sending Slack message:", error)
  }
}
