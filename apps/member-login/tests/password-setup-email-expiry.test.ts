import assert from "node:assert/strict";
import test from "node:test";
import { createPortalActivationEmail } from "../src/lib/portal-activation-email.ts";
import { createPortalResetPasswordEmail } from "../src/lib/portal-reset-password-email.ts";
import { sendActivationEmailWithOutcome } from "../src/lib/better-auth-graph-mail.ts";

const input = { recipient: "synthetic@example.invalid", displayName: "Synthetic Tester", activationUrl: "https://portal.example.invalid/activate?token=synthetic" };
const config = { tenantId: "tenant-test", clientId: "client-test", clientSecret: "synthetic-only", sender: "no-reply@example.invalid" };

test("ordinary activation copy retains its 15-minute token lifetime", () => {
  const mail = createPortalActivationEmail(input);
  assert.match(mail.html, /valid for 15 minutes and can only be used once/);
});

test("Password Setup dispatch copy matches the one-hour setup intent", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body?: string }> = [];
  globalThis.fetch = async (resource, init) => {
    const url = String(resource);
    requests.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.includes("/oauth2/v2.0/token")) {
      return Response.json({ access_token: "synthetic-test-token" }, { status: 200 });
    }
    return new Response(null, { status: 202 });
  };
  try {
    const result = await sendActivationEmailWithOutcome(config, input);
    assert.equal(result, "ACCEPTED");
    assert.equal(requests.length, 2);
    const message = JSON.parse(requests[1].body || "{}");
    const html = message.message.body.content;
    assert.match(html, /valid for one hour and can only be used once/);
    assert.doesNotMatch(html, /valid for 15 minutes/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("credential reset copy remains 15 minutes", () => {
  const mail = createPortalResetPasswordEmail({ recipient: input.recipient, displayName: input.displayName, resetUrl: input.activationUrl });
  assert.match(mail.html, /Link Expiration \(Valid for 15 Minutes, One-Time Use\)/);
  assert.match(mail.html, /active for only 15 minutes and can be used just once/);
});
