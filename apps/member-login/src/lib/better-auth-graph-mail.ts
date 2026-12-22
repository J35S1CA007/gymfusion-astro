import { env } from "cloudflare:workers";
import { isCutoverPaused } from "./cutover-pause";
import { createPortalActivationEmail } from "./portal-activation-email.ts";
import { createPortalResetPasswordEmail } from "./portal-reset-password-email.ts";

export type GraphMailConfig = {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  sender: string;
  replyTo?: string;
};

type Mail = ReturnType<typeof createPortalActivationEmail>;
const CUTOVER_TESTER_EMAIL = "test-episode-01@gymfusion.com.au";

async function graphFailureDetails(response: Response) {
  const payload = await response.clone().json().catch(() => null) as { error?: { code?: string } | string } | null;
  const error = payload?.error;
  return {
    status: response.status,
    code: typeof error === "string" ? error : error?.code ?? "unknown",
  };
}

async function sendGraphMail(config: GraphMailConfig, mail: Mail) {
  if (isCutoverPaused((env as unknown as { CREDENTIAL_CUTOVER_STATE?: string }).CREDENTIAL_CUTOVER_STATE)) throw new Error("ISSUANCE_TEMPORARILY_PAUSED");
  const tokenResponse = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
  });

  if (!tokenResponse.ok) {
    const details = await graphFailureDetails(tokenResponse);
    console.error("Microsoft Graph token request failed", details);
    throw new Error(`Microsoft Graph token request failed (${details.status})`);
  }
  const token = (await tokenResponse.json() as { access_token?: string }).access_token;
  if (!token) throw new Error("Microsoft Graph token response was incomplete");

  const mailResponse = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.sender)}/sendMail`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message: {
        subject: mail.subject,
        body: { contentType: "HTML", content: mail.html },
        toRecipients: [{ emailAddress: { address: mail.to } }],
        ...(config.replyTo ? { replyTo: [{ emailAddress: { address: config.replyTo } }] } : {}),
      },
      saveToSentItems: false,
    }),
  });

  if (!mailResponse.ok) {
    const details = await graphFailureDetails(mailResponse);
    console.error("Microsoft Graph email delivery failed", details);
    throw new Error(`Microsoft Graph email delivery failed (${details.status})`);
  }
}

/** Dispatch classification for the one-time initial setup flow. */
export async function sendActivationEmailWithOutcome(config: GraphMailConfig, input: {
  recipient: string; displayName: string; activationUrl: string;
}, options: { allowTesterUat?: boolean } = {}): Promise<"ACCEPTED" | "FAILED_CONFIRMED" | "INDETERMINATE"> {
  if (isCutoverPaused((env as unknown as { CREDENTIAL_CUTOVER_STATE?: string }).CREDENTIAL_CUTOVER_STATE)
      && (options.allowTesterUat !== true || input.recipient.trim().toLowerCase() !== CUTOVER_TESTER_EMAIL)) return "FAILED_CONFIRMED";
  if (!config.tenantId || !config.clientId || !config.clientSecret || !config.sender) return "FAILED_CONFIRMED";
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        scope: "https://graph.microsoft.com/.default",
        grant_type: "client_credentials",
      }),
    });
  } catch { return "FAILED_CONFIRMED"; }
  if (!tokenResponse.ok) {
    const details = await graphFailureDetails(tokenResponse);
    console.error("Microsoft Graph token request failed", details);
    return "FAILED_CONFIRMED";
  }
  const token = (await tokenResponse.json() as { access_token?: string }).access_token;
  if (!token) return "FAILED_CONFIRMED";
  const mail = createPortalActivationEmail({ ...input, linkLifetime: "one hour" });
  let response: Response;
  try {
    response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.sender)}/sendMail`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        message: {
          subject: mail.subject,
          body: { contentType: "HTML", content: mail.html },
          toRecipients: [{ emailAddress: { address: mail.to } }],
          ...(config.replyTo ? { replyTo: [{ emailAddress: { address: config.replyTo } }] } : {}),
        },
        saveToSentItems: false,
      }),
    });
  } catch { return "INDETERMINATE"; }
  if (response.ok) return "ACCEPTED";
  const details = await graphFailureDetails(response);
  console.error("Microsoft Graph email delivery failed", details);
  return response.status >= 500 ? "INDETERMINATE" : "FAILED_CONFIRMED";
}

export async function sendActivationEmail(config: GraphMailConfig, input: {
  recipient: string;
  displayName: string;
  activationUrl: string;
}) {
  await sendGraphMail(config, createPortalActivationEmail(input));
}

export async function sendResetPasswordEmail(config: GraphMailConfig, input: {
  recipient: string;
  displayName: string;
  resetUrl: string;
}) {
  await sendGraphMail(config, createPortalResetPasswordEmail(input));
}
