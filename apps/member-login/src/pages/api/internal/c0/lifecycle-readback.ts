import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { C0_LIFECYCLE_READBACK_SECRET, handleC0LifecycleReadback } from "../../../../lib/c0-lifecycle-readback";

export const POST: APIRoute = ({ request }) => {
  const bindings = env as unknown as { BETTER_AUTH_DB?: D1Database; C0_LIFECYCLE_READBACK_HMAC_SECRET?: string };
  if (!bindings.BETTER_AUTH_DB || !bindings[C0_LIFECYCLE_READBACK_SECRET]) return Response.json({ ok: false }, { status: 503 });
  return handleC0LifecycleReadback(request, bindings.BETTER_AUTH_DB, bindings[C0_LIFECYCLE_READBACK_SECRET] || "");
};
