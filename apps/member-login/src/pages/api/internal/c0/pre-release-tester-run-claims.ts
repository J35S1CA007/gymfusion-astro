import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleTesterRunClaims } from "../../../../lib/pre-release-tester-run-claims-handler";

export const POST: APIRoute = ({ request }) => {
  const bindings = env as unknown as { BETTER_AUTH_DB?: D1Database; C0_PRE_RELEASE_TEST_RUN_SIGNING_SECRET?: string };
  if (!bindings.BETTER_AUTH_DB || !bindings.C0_PRE_RELEASE_TEST_RUN_SIGNING_SECRET) {
    return Response.json({ ok: false, code: "UNAVAILABLE" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  return handleTesterRunClaims(request, bindings.BETTER_AUTH_DB, bindings.C0_PRE_RELEASE_TEST_RUN_SIGNING_SECRET);
};
