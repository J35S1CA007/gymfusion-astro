import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { createEmbeddedAuth } from "../../../lib/better-auth";
import { getActiveIdentityMapping } from "../../../lib/identity-mapping";
import { createSessionAuthorityCheck, requireCurrentPortalAuthority } from "../../../lib/c0-eligibility";
import { resolveCompatibleMemberSession } from "../../../lib/legacy-session-compatibility";

export const GET: APIRoute = async ({ request }) => {
  try {
    const bindings = env as unknown as { BETTER_AUTH_DB: D1Database } & import("../../../lib/auth-store.ts").AuthRuntimeBindings;
    const db = bindings.BETTER_AUTH_DB;
    const authorityBindings = env as { C0_PROVISIONING_ELIGIBILITY_READ_SECRET?: string; C0_PROVISIONING_ELIGIBILITY_READ_URL?: string };
    const authoritySecret = String(authorityBindings.C0_PROVISIONING_ELIGIBILITY_READ_SECRET ?? "");
    const authorityUrl = String(authorityBindings.C0_PROVISIONING_ELIGIBILITY_READ_URL ?? "");
    const auth = createEmbeddedAuth(db, new URL(request.url).origin, undefined, createSessionAuthorityCheck(db, authoritySecret, authorityUrl));
    const session = await resolveCompatibleMemberSession(request, {
      db,
      bindings,
      getBetterAuthSession: (incoming) => auth.api.getSession({ headers: incoming.headers }),
    });
    if (!session) return Response.json({ authenticated: false }, { status: 401 });
    const mapping = await getActiveIdentityMapping(db, session.user.id);
    if (!mapping) return Response.json({ authenticated: false }, { status: 401 });
    const authority = await requireCurrentPortalAuthority(db, session.user.id, authoritySecret, { endpointUrl: authorityUrl });
    if (!authority.ok) return Response.json({ authenticated: false }, { status: 401 });
    return Response.json({ authenticated: true, member: { displayName: session.user.name || session.user.email, memberId: mapping.wixMemberId } }, { status: 200 });
  } catch {
    return Response.json({ authenticated: false }, { status: 401 });
  }
};
