import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { C0_LIFECYCLE_COMMAND_SECRET, handlePart1LifecycleCommand } from "../../../../lib/part1-command-handler";

export const POST: APIRoute = async ({ request }) => {
  const bindings = env as unknown as { BETTER_AUTH_DB?: D1Database; C0_LIFECYCLE_COMMAND_HMAC_SECRET?: string };
  if (!bindings.BETTER_AUTH_DB || !bindings.C0_LIFECYCLE_COMMAND_HMAC_SECRET) {
    return Response.json({ ok: false, code: "COMMAND_UNAVAILABLE" }, { status: 503 });
  }
  return handlePart1LifecycleCommand(request, bindings.BETTER_AUTH_DB, bindings[C0_LIFECYCLE_COMMAND_SECRET] || "");
};
