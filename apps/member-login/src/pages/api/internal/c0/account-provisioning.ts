import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleC0AccountProvisioning } from "../../../../lib/c0-account-provisioning";
import { sendActivationEmailWithOutcome } from "../../../../lib/better-auth-graph-mail";
import { isCutoverPaused } from "../../../../lib/cutover-pause";

export const POST: APIRoute = ({ request }) => {
  const bindings = env as unknown as {
    BETTER_AUTH_DB?: D1Database;
    C0_ACCOUNT_PROVISIONING_HMAC_SECRET?: string;
    C0_PROVISIONING_ELIGIBILITY_READ_SECRET?: string;
    C0_PROVISIONING_ELIGIBILITY_READ_URL?: string;
    GYMFUSION_TENANT_ID?: string;
    GYMFUSION_AUTOMATION_APP_CLIENT_ID?: string;
    GYMFUSION_GRAPH_CLIENT_SECRET?: string;
    GYMFUSION_GRAPH_SENDER_EMAIL?: string;
    CREDENTIAL_CUTOVER_STATE?: string;
  };
  if (!bindings.BETTER_AUTH_DB) return Response.json({ ok: false, code: "PROVISIONING_UNAVAILABLE" }, { status: 503, headers: { "cache-control": "no-store" } });
  const mailConfig = {
    tenantId: String(bindings.GYMFUSION_TENANT_ID ?? ""),
    clientId: String(bindings.GYMFUSION_AUTOMATION_APP_CLIENT_ID ?? ""),
    clientSecret: String(bindings.GYMFUSION_GRAPH_CLIENT_SECRET ?? ""),
    sender: String(bindings.GYMFUSION_GRAPH_SENDER_EMAIL ?? ""),
    replyTo: "support@gymfusion.com.au",
  };
  return handleC0AccountProvisioning(request, {
    db: bindings.BETTER_AUTH_DB,
    requestSecret: String(bindings.C0_ACCOUNT_PROVISIONING_HMAC_SECRET ?? ""),
    eligibilitySecret: String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_SECRET ?? ""),
    eligibilityUrl: String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_URL ?? ""),
    cutoverPaused: isCutoverPaused(bindings.CREDENTIAL_CUTOVER_STATE),
    baseURL: new URL(request.url).origin,
    sendSetupEmail: (message, options) => sendActivationEmailWithOutcome(mailConfig, message, options),
  });
};
