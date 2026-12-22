import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleTesterRunSignatureCheck } from "../../../../lib/pre-release-tester-run-signature-check-handler";

export const POST: APIRoute = ({ request }) => {
  const secret = (env as unknown as { C0_PRE_RELEASE_TEST_RUN_SIGNING_SECRET?: string }).C0_PRE_RELEASE_TEST_RUN_SIGNING_SECRET;
  return handleTesterRunSignatureCheck(request, String(secret ?? ""));
};
