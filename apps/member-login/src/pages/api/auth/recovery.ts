import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { createEmbeddedAuth } from "../../../lib/better-auth";
import { sendActivationEmail, sendActivationEmailWithOutcome, sendResetPasswordEmail } from "../../../lib/better-auth-graph-mail";
import { requestPasswordSetupReplacement, reservePasswordSetupRecoveryRequest } from "../../../lib/password-setup-recovery";

const GENERIC_RESPONSE = { ok: true, message: "If an account matches that email, reset instructions have been sent." };
const emailPattern = /^\S+@\S+\.\S+$/;

export const POST: APIRoute = async ({ request, locals }) => {
  const bindings = env as unknown as {
    BETTER_AUTH_DB?: D1Database;
    C0_PROVISIONING_ELIGIBILITY_READ_SECRET?: string;
    C0_PROVISIONING_ELIGIBILITY_READ_URL?: string;
    GYMFUSION_TENANT_ID?: string; GYMFUSION_AUTOMATION_APP_CLIENT_ID?: string;
    GYMFUSION_GRAPH_CLIENT_SECRET?: string; GYMFUSION_GRAPH_SENDER_EMAIL?: string;
  };
  const db = bindings.BETTER_AUTH_DB;
  const generic = () => Response.json(GENERIC_RESPONSE, { headers: { "cache-control": "no-store" } });
  if (!db) return generic();

  let value: unknown;
  try { value = await request.json(); } catch { return generic(); }
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).length !== 1 || Object.keys(value)[0] !== "email") return generic();
  const email = String((value as { email?: unknown }).email ?? "").trim().toLowerCase();
  if (!emailPattern.test(email) || email.length > 254) return generic();

  const ip = request.headers.get("CF-Connecting-IP") || "unavailable";
  const allowed = await reservePasswordSetupRecoveryRequest(db as never, ip).catch(() => false);
  if (!allowed) return generic();

  try {
    const account = await db.prepare(`SELECT u.id AS userId, u.email,
        EXISTS (SELECT 1 FROM account a WHERE a.userId = u.id AND a.providerId = 'credential') AS hasCredential
      FROM user u WHERE lower(u.email) = ?1 LIMIT 2`).bind(email)
      .first<{ userId: string; email: string; hasCredential: number }>();
    const baseURL = new URL(request.url).origin;
    const mailConfig = {
      tenantId: String(bindings.GYMFUSION_TENANT_ID ?? ""),
      clientId: String(bindings.GYMFUSION_AUTOMATION_APP_CLIENT_ID ?? ""),
      clientSecret: String(bindings.GYMFUSION_GRAPH_CLIENT_SECRET ?? ""),
      sender: String(bindings.GYMFUSION_GRAPH_SENDER_EMAIL ?? ""),
      replyTo: "support@gymfusion.com.au",
    };
    if (account?.email === email && Number(account.hasCredential) === 1) {
      const auth = createEmbeddedAuth(db, baseURL, (input) => input.template === "activation"
        ? sendActivationEmail(mailConfig, { recipient: input.recipient, displayName: input.displayName, activationUrl: input.resetUrl })
        : sendResetPasswordEmail(mailConfig, input));
      await auth.api.requestPasswordReset({ body: { email, redirectTo: `${baseURL}/activate` } });
      return generic();
    }
    if (account?.email === email && Number(account.hasCredential) === 0) {
      const runtime = (locals as unknown as { runtime?: { ctx?: { waitUntil?: (promise: Promise<unknown>) => void } } }).runtime;
      await requestPasswordSetupReplacement({ userId: account.userId, email }, {
        db: db as never,
        eligibilitySecret: String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_SECRET ?? ""),
        eligibilityUrl: String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_URL ?? ""),
        baseURL,
        sendSetupEmail: (message) => sendActivationEmailWithOutcome(mailConfig, message),
        schedule: (work) => {
          if (!runtime?.ctx?.waitUntil) throw new Error("BACKGROUND_DISPATCH_UNAVAILABLE");
          runtime.ctx.waitUntil(work);
        },
      });
    }
    return generic();
  } catch {
    return generic();
  }
};
