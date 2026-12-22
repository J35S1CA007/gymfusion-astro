import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { createEmbeddedAuth } from "../../../lib/better-auth";
import { requireCurrentPortalAuthority, createSessionAuthorityCheck } from "../../../lib/c0-eligibility";
import { createPortalReadHandler } from "../../../lib/portal-read-handler";
import { resolveCompatibleMemberSession } from "../../../lib/legacy-session-compatibility";
import { isCutoverPaused } from "../../../lib/cutover-pause";

export const POST: APIRoute = async ({ request }) => {
  const bindings = env as unknown as {
    BETTER_AUTH_DB?: D1Database;
    C0_PROVISIONING_ELIGIBILITY_READ_SECRET?: string;
    C0_PROVISIONING_ELIGIBILITY_READ_URL?: string;
    C0_BRIDGE_SIGNING_SECRET?: string;
    CREDENTIAL_CUTOVER_STATE?: string;
  } & import("../../../lib/auth-store.ts").AuthRuntimeBindings;
  const db = bindings.BETTER_AUTH_DB;
  const eligibilitySecret = String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_SECRET ?? "");
  const eligibilityUrl = String(bindings.C0_PROVISIONING_ELIGIBILITY_READ_URL ?? "");
  if (!db) return Response.json({ authenticated: false }, { status: 503, headers: { "cache-control": "no-store" } });
  const baseURL = new URL(request.url).origin;
  const auth = createEmbeddedAuth(db, baseURL, undefined, createSessionAuthorityCheck(db, eligibilitySecret, eligibilityUrl));
  const handler = createPortalReadHandler({
    session: async (incoming) => (await resolveCompatibleMemberSession(incoming, {
      db,
      bindings,
      getBetterAuthSession: (request) => auth.api.getSession({ headers: request.headers }),
    })) ?? null,
    authority: (userId) => requireCurrentPortalAuthority(db, userId, eligibilitySecret, { endpointUrl: eligibilityUrl }),
    bridgeSecret: String(bindings.C0_BRIDGE_SIGNING_SECRET ?? ""),
    cutoverPaused: isCutoverPaused(bindings.CREDENTIAL_CUTOVER_STATE),
  });
  return handler(request);
};
