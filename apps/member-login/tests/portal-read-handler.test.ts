import assert from "node:assert/strict";
import { test } from "node:test";
import { createPortalReadHandler, PORTAL_READ_BRIDGE_PATH, PORTAL_READ_BRIDGE_URL } from "../src/lib/portal-read-handler.ts";

function request(body: unknown = { view: "dashboard" }) {
  return new Request("https://portal.example.test/api/auth/portal-read", {
    method: "POST", headers: { cookie: "synthetic-session" }, body: JSON.stringify(body),
  });
}

function dependencies(overrides: Record<string, unknown> = {}) {
  let fetched: { url?: string; init?: RequestInit } = {};
  const handler = createPortalReadHandler({
    session: async () => ({ user: { id: "user-synthetic" } }),
    authority: async () => ({ ok: true, binding: {
      fusionId: "JFTEST-001", wixMemberId: "wix-member-synthetic", lifecycleRevision: "8", generation: 2,
    }, response: { portalEligible: true, lifecycleRevision: "8", generation: 2, testerRunRequired: false, testerRunActive: false } }),
    bridgeSecret: "synthetic-bridge-secret",
    cutoverPaused: false,
    fetchImpl: async (url: RequestInfo | URL, init?: RequestInit) => {
      fetched = { url: String(url), init };
      return Response.json({ ok: true, view: "dashboard", data: { onboarding: { part2Availability: "AVAILABLE" } } });
    },
    now: () => 1_800_000_000_000,
    ...overrides,
  } as never);
  return { handler, fetched: () => fetched };
}

test("portal read binds C0 request to server-side identity and revision", async () => {
  const { handler, fetched } = dependencies();
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const responseBody = await response.json() as { authenticated?: boolean; ok?: boolean };
  assert.equal(responseBody.authenticated, true);
  assert.equal(responseBody.ok, true);
  assert.equal(fetched().url, PORTAL_READ_BRIDGE_URL);
  assert.equal(fetched().init?.method, "POST");
  const body = JSON.parse(String(fetched().init?.body));
  assert.deepEqual(body, {
    fusionId: "JFTEST-001", wixMemberId: "wix-member-synthetic", lifecycleRevision: "8", generation: 2, view: "dashboard",
  });
  const headers = new Headers(fetched().init?.headers);
  assert.ok(headers.get("X-GF-Signature"));
  assert.equal(PORTAL_READ_BRIDGE_PATH, "/_functions/member_portal_read_bridge");
});

test("portal read denies unauthenticated or stale authority", async () => {
  const noSession = dependencies({ session: async () => null });
  assert.equal((await noSession.handler(request())).status, 401);
  const stale = dependencies({ authority: async () => ({ ok: true, binding: {
    fusionId: "JFTEST-001", wixMemberId: "wix-member-synthetic", lifecycleRevision: "8", generation: 2,
  }, response: { portalEligible: true, lifecycleRevision: "7", generation: 2, testerRunRequired: false, testerRunActive: false } }) });
  assert.equal((await stale.handler(request())).status, 401);
});

test("paused portal reads require a current C0-active tester run", async () => {
  let bridgeCalls = 0;
  const ordinary = dependencies({ cutoverPaused: true });
  assert.equal((await ordinary.handler(request())).status, 401);
  const active = dependencies({
    cutoverPaused: true,
    authority: async () => ({ ok: true, binding: {
      fusionId: "JFTEST-001", wixMemberId: "wix-member-synthetic", lifecycleRevision: "8", generation: 2,
    }, response: { portalEligible: true, lifecycleRevision: "8", generation: 2, testerRunRequired: true, testerRunActive: true } }),
    fetchImpl: async () => { bridgeCalls += 1; return Response.json({ ok: true, view: "dashboard", data: { onboarding: {} } }); },
  });
  assert.equal((await active.handler(request())).status, 200);
  assert.equal(bridgeCalls, 1);
  const missing = dependencies({ cutoverPaused: true, authority: async () => ({ ok: true, binding: {
    fusionId: "JFTEST-001", wixMemberId: "wix-member-synthetic", lifecycleRevision: "8", generation: 2,
  }, response: { portalEligible: true, lifecycleRevision: "8", generation: 2 } as never }) });
  assert.equal((await missing.handler(request())).status, 401);
});

test("Portal read accepts current C0 tester authority before 24 hours and denies expiry or revocation", async () => {
  const issuedAt = 1_800_000_000_000;
  const hour = 60 * 60 * 1000;
  let now = issuedAt + 23 * hour;
  let revoked = false;
  let bridgeCalls = 0;
  const portal = dependencies({
    cutoverPaused: true,
    now: () => now,
    authority: async () => ({ ok: true, binding: {
      fusionId: "JFTEST-001", wixMemberId: "wix-member-synthetic", lifecycleRevision: "8", generation: 2,
    }, response: { portalEligible: true, lifecycleRevision: "8", generation: 2,
      testerRunRequired: true, testerRunActive: now < issuedAt + 24 * hour && !revoked } }),
    fetchImpl: async () => { bridgeCalls += 1; return Response.json({ ok: true, view: "dashboard", data: {} }); },
  });

  assert.equal((await portal.handler(request())).status, 200, "a current run is usable at 23 hours");
  now = issuedAt + 24 * hour;
  assert.equal((await portal.handler(request())).status, 401, "C0 expiry denies at 24 hours");
  now = issuedAt + 23 * hour;
  revoked = true;
  assert.equal((await portal.handler(request())).status, 401, "C0 revocation denies before expiry");
  assert.equal(bridgeCalls, 1, "expired and revoked authority never reaches the Portal read bridge");
});

test("portal read rejects unsupported view and hides C0 failures", async () => {
  const invalid = dependencies();
  assert.equal((await invalid.handler(request({ view: "admin" }))).status, 400);
  const unavailable = dependencies({ fetchImpl: async () => new Response("", { status: 503 }) });
  assert.equal((await unavailable.handler(request())).status, 503);
  let redirectCalls = 0;
  const redirect = dependencies({ fetchImpl: async (_url: RequestInfo | URL, init?: RequestInit) => {
    redirectCalls += 1;
    assert.equal(init?.redirect, "manual");
    return Response.redirect("https://redirect.example.invalid/", 302);
  } });
  assert.equal((await redirect.handler(request())).status, 503);
  assert.equal(redirectCalls, 1, "a C0 redirect must be rejected without following it");
});
