import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isMemberPortalPath, proxyMemberPortalRequest, type MemberPortalService } from "../src/lib/member-portal-proxy.ts";

const portalURL = "https://portal.gymfusion.com.au";
const request = (path: string, init?: RequestInit) => new Request(`${portalURL}${path}`, init);
const response = (status: number, headers?: HeadersInit, body?: BodyInit | null) => new Response(body, { status, headers });

test("recognized Portal routes, including the RFM prefix, use the service binding path", () => {
  for (const path of ["/dashboard", "/eoi/part-2", "/__portal_assets/_astro/app.js", "/api/eoi/part-2", "/api/rfm-part2", "/api/rfm-part4"]) {
    assert.equal(isMemberPortalPath(path), true, path);
  }
  assert.equal(isMemberPortalPath("/api/auth/login"), false);
  assert.equal(isMemberPortalPath("/api/eoi/part-2/extra"), false);
  assert.equal(isMemberPortalPath("/dashboardx"), false);
});

test("authorized internal request forwards the browser cookie and body without asserting identity", async () => {
  let received: Request | undefined;
  const service: MemberPortalService = { fetch: async (incoming) => {
    received = incoming;
    return response(200, { "content-type": "text/html; charset=utf-8", "content-length": "99" }, '<img src="/_astro/a.svg"><a href="/assets/logo.svg">logo</a>');
  } };
  const incoming = request("/api/rfm-part2?attempt=1", {
    method: "POST",
    headers: { cookie: "gf_member_session=synthetic", origin: portalURL, "content-type": "application/json" },
    body: JSON.stringify({ answer: "synthetic" }),
  });

  const result = await proxyMemberPortalRequest(incoming, service);
  assert.equal(received?.url, `${portalURL}/api/rfm-part2?attempt=1`);
  assert.equal(received?.method, "POST");
  assert.equal(received?.redirect, "manual");
  assert.equal(received?.headers.get("cookie"), "gf_member_session=synthetic");
  assert.equal(received?.headers.get("host"), "portal.gymfusion.com.au");
  assert.equal(received?.headers.has("x-member-id"), false);
  assert.equal(received?.headers.has("x-fusionid"), false);
  assert.deepEqual(await received?.json(), { answer: "synthetic" });
  assert.equal(result.status, 200);
  assert.equal(result.headers.has("content-length"), false);
  const html = await result.text();
  assert.match(html, /\/__portal_assets\/_astro\/a\.svg/);
  assert.match(html, /\/__portal_assets\/assets\/logo\.svg/);
});

test("missing binding fails closed instead of falling back to a public URL or local route", async () => {
  const result = await proxyMemberPortalRequest(request("/dashboard"));
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("cache-control"), "no-store");
});

test("unauthenticated and wrong-session requests preserve the downstream login redirect", async () => {
  for (const cookie of [undefined, "gf_member_session=wrong-identity"]) {
    let seenCookie: string | null = null;
    const service: MemberPortalService = { fetch: async (incoming) => {
      seenCookie = incoming.headers.get("cookie");
      return response(303, { location: "/login", "cache-control": "no-store" });
    } };
    const result = await proxyMemberPortalRequest(request("/dashboard", cookie ? { headers: { cookie } } : undefined), service);
    assert.equal(result.status, 303);
    assert.equal(result.headers.get("location"), "/login");
    assert.equal(seenCookie, cookie ?? null);
  }
});

test("failed and timed-out upstream requests return generic 503 and are never retried", async () => {
  for (const failure of [new Error("synthetic upstream failure"), new DOMException("synthetic timeout", "AbortError")]) {
    let calls = 0;
    const service: MemberPortalService = { fetch: async () => { calls++; throw failure; } };
    const result = await proxyMemberPortalRequest(request("/api/rfm-part3", { method: "POST", body: "synthetic" }), service);
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(calls, 1);
    assert.match(await result.text(), /temporarily unavailable/i);
  }
});

test("internal 5xx result is returned once without retry after an ambiguous write outcome", async () => {
  let calls = 0;
  const service: MemberPortalService = { fetch: async () => { calls++; return response(504); } };
  assert.equal((await proxyMemberPortalRequest(request("/api/rfm-part2", { method: "POST", body: "synthetic" }), service)).status, 504);
  assert.equal(calls, 1);
});

test("production configs keep the Portal private and bind it only from Member Login", () => {
  const portalConfig = JSON.parse(readFileSync(new URL("../../member-portal/wrangler.jsonc", import.meta.url), "utf8"));
  const loginConfig = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(portalConfig.workers_dev, false);
  assert.equal(portalConfig.preview_urls, false);
  assert.deepEqual(portalConfig.routes, []);
  assert.deepEqual(loginConfig.services, [{ binding: "MEMBER_PORTAL", service: "gymfusion-member-portal" }]);
  assert.equal(Object.hasOwn(loginConfig.vars, "MEMBER_PORTAL_SERVICE_URL"), false);
});
