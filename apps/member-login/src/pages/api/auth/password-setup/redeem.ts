import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { hashPassword } from "better-auth/crypto";
import { redeemPasswordSetupToken } from "../../../../lib/password-setup-redemption";
import { reservePasswordSetupRedemptionRequest } from "../../../../lib/password-setup-recovery";
import { isCutoverPaused } from "../../../../lib/cutover-pause";

export const POST: APIRoute = async ({ request }) => {
  const bindings = env as unknown as { BETTER_AUTH_DB?: D1Database; C0_PROVISIONING_ELIGIBILITY_READ_SECRET?: string; C0_PROVISIONING_ELIGIBILITY_READ_URL?: string; CREDENTIAL_CUTOVER_STATE?: string };
  const db = bindings.BETTER_AUTH_DB;
  if (!db) return Response.json({ ok: false, message: "This link is invalid or expired." }, { status: 400, headers: { "cache-control": "no-store" } });
  const ipAddress = request.headers.get("CF-Connecting-IP") || "unavailable";
  const withinPathLimit = await reservePasswordSetupRedemptionRequest(db as never, ipAddress).catch(() => false);
  if (!withinPathLimit) return Response.json({ ok: false, message: "This link is invalid or expired." }, { status: 429, headers: { "cache-control": "no-store" } });
  let body: unknown;
  try { body = await request.json(); } catch { body = null; }
  if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).length !== 2 || !Object.keys(body).every((key) => ["token", "newPassword"].includes(key))) {
    return Response.json({ ok: false, message: "This link is invalid or expired." }, { status: 400, headers: { "cache-control": "no-store" } });
  }
  const result = await redeemPasswordSetupToken(body as { token: unknown; newPassword: unknown }, {
    db,
    eligibilitySecret: String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_SECRET ?? ""),
    eligibilityUrl: String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_URL ?? ""),
    cutoverPaused: isCutoverPaused(bindings.CREDENTIAL_CUTOVER_STATE),
    hashPassword,
  }).catch(() => ({ ok: false as const, code: "RECONCILIATION_REQUIRED" as const }));
  if (result.ok) return Response.json({ ok: true, message: "Password created. You can now log in." }, { headers: { "cache-control": "no-store" } });
  const status = result.code === "RATE_LIMITED" ? 429 : 400;
  return Response.json({ ok: false, message: "This link is invalid or expired." }, { status, headers: { "cache-control": "no-store" } });
};
