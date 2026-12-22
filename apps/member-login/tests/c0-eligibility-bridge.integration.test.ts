import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  C0_ELIGIBILITY_PATH,
  C0_ELIGIBILITY_REQUEST_DOMAIN,
  C0_ELIGIBILITY_SECRET,
  C0_ELIGIBILITY_URL,
  requestC0LegacyBootstrap,
  requestCurrentC0Eligibility,
  type EligibilityBinding,
} from "../src/lib/c0-eligibility.ts";

const c0Root = process.env.GYMFUSION_C0_SOURCE_ROOT;
if (!c0Root) throw new Error("Set GYMFUSION_C0_SOURCE_ROOT to the isolated Wix/C0 candidate.");
const c0Module = (name: string) => pathToFileURL(resolve(c0Root, "src/backend", name)).href;
const { createC0ProvisioningEligibilityReadHandler, C0_PROVISIONING_ELIGIBILITY_READ_SECRET } = await import(c0Module("c0ProvisioningEligibilityReadHandler.js"));
const { buildC0BridgeRequest, hmacCorrelation } = await import(c0Module("c0BridgeHmacCore.js"));

const NOW = 1_797_799_200_000;
const SECRET = "synthetic-eligibility-bridge-secret";
const REVISION_SECRET = "synthetic-lifecycle-revision-secret";
const identity = {
  FUSIONID: "JF1226-TEST",
  wixMemberID: "member-synthetic-01",
  contactID: "contact-synthetic-01",
  provisioningIntentID: "intent-synthetic-01",
  eventID: "event-synthetic-01",
  lifecycleRevision: "2",
  generation: 1,
};
const purposes = ["fusion-id", "wix-member-id", "contact-id", "provisioning-intent-id", "event-id"] as const;
const identityValues = [identity.FUSIONID, identity.wixMemberID, identity.contactID, identity.provisioningIntentID, identity.eventID] as const;
const hmacs = Object.fromEntries(purposes.map((purpose, index) => [
  ["fusionIdHmac", "wixMemberIdHmac", "contactIdHmac", "provisioningIntentIdHmac", "eventIdHmac"][index],
  hmacCorrelation(REVISION_SECRET, `c0-lifecycle-${purpose}-v1`, identityValues[index]),
])) as Record<string, string>;
const binding: EligibilityBinding = {
  betterAuthUserId: "gf-synthetic-user-01",
  fusionId: identity.FUSIONID,
  wixMemberId: identity.wixMemberID,
  contactId: identity.contactID,
  provisioningIntentId: identity.provisioningIntentID,
  eventId: identity.eventID,
  lifecycleRevision: identity.lifecycleRevision,
  generation: identity.generation,
  fusionIdHmac: hmacs.fusionIdHmac,
  wixMemberIdHmac: hmacs.wixMemberIdHmac,
  contactIdHmac: hmacs.contactIdHmac,
  provisioningIntentIdHmac: hmacs.provisioningIntentIdHmac,
  eventIdHmac: hmacs.eventIdHmac,
};

function harness(overrides: { canonical?: Record<string, unknown>; lifecycle?: Record<string, unknown>; restriction?: Record<string, unknown>; duplicateCanonical?: boolean; provisioningComplete?: boolean } = {}) {
  const canonical = {
    _id: "canonical-synthetic-01", FUSIONID: identity.FUSIONID, wixMemberID: identity.wixMemberID,
    crmContactID: identity.contactID, provisioningIntentID: identity.provisioningIntentID,
    ...overrides.canonical,
  };
  const rows = new Map<string, Record<string, unknown>[]>([
    ["CanonicalIdentityRegistry", [canonical, ...(overrides.duplicateCanonical ? [{ ...canonical, _id: "canonical-synthetic-duplicate", FUSIONID: "JF1226-OTHER" }] : [])]],
    ["C0PortalLifecycleCurrent", [{
      _id: "lifecycle-synthetic-01",
      fusionId: identity.FUSIONID, FUSIONID: identity.FUSIONID,
      wixMemberID: identity.wixMemberID, crmContactID: identity.contactID,
      provisioningIntentID: identity.provisioningIntentID, eventID: identity.eventID,
      lifecycleRevision: identity.lifecycleRevision, authorizationGeneration: identity.generation,
      lifecycleState: "CURRENT", eligibilityState: "ELIGIBLE", restrictionState: "CLEAR",
      provisioningComplete: true, ...overrides.lifecycle,
    }]],
  ]);
  const data = {
    query(collection: string) {
      let field = ""; let expected = "";
      const query = {
        eq(name: string, value: string) { field = name; expected = value; return query; },
        limit() { return query; },
        async find() {
          return { items: (rows.get(collection) || []).filter((row) => row[field] === expected) };
        },
      };
      return query;
    },
  };
  const authority = {
    state: "READY", lifecycleRevision: identity.lifecycleRevision,
    fusionIdHmac: hmacs.fusionIdHmac, wixMemberIdHmac: hmacs.wixMemberIdHmac,
    contactIdHmac: hmacs.contactIdHmac, provisioningIntentIdHmac: hmacs.provisioningIntentIdHmac,
    eventIdHmac: hmacs.eventIdHmac, lifecycleState: "CURRENT", eligibilityState: "ELIGIBLE",
    restrictionState: "CLEAR", provisioningComplete: true, generation: identity.generation,
  };
  const used = new Set<string>();
  const handler = createC0ProvisioningEligibilityReadHandler({
    data,
    getSecret: async (name: string) => name === C0_PROVISIONING_ELIGIBILITY_READ_SECRET ? SECRET : "",
    nonceStore: { reserve: async (nonce: string) => { if (used.has(nonce)) return false; used.add(nonce); return true; } },
    lifecycleClient: {
      lifecycleIdentifierHmacs: async () => hmacs,
      readLifecycleAuthority: async () => ({ ok: true, authority }),
    },
    membersAdapter: { getMember: async (id: string) => id === identity.wixMemberID ? { _id: id, status: "APPROVED" } : null },
    contactsAdapter: { getContact: async (id: string) => id === identity.contactID ? { _id: id } : null },
    readers: {
      readMemberLinkage: async () => ({ valid: true, approved: true }),
      readProvisioning: async () => ({ complete: overrides.provisioningComplete ?? true, eventID: identity.eventID }),
      readRestrictionState: async () => overrides.restriction || { result: "CLEAR", manualReview: false, blocked: false },
      readTesterRunAuthority: async () => ({ required: false, active: false }),
    },
    now: () => NOW,
  });
  return { handler, used };
}

test("legacy bootstrap resolves one existing Wix member to a fresh signed C0 lifecycle snapshot", async () => {
  const { handler } = harness();
  const result = await requestC0LegacyBootstrap({ wixMemberId: identity.wixMemberID, secret: SECRET,
    endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
    fetchImpl: async (url, init) => handler(new Request(String(url), init)) });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) {
    assert.equal(result.response.FUSIONID, identity.FUSIONID);
    assert.equal(result.response.wixMemberID, identity.wixMemberID);
    assert.equal(result.response.contactID, identity.contactID);
    assert.equal(result.response.lifecycleRevision, identity.lifecycleRevision);
    assert.equal(result.response.portalEligible, true);
  }
});

test("legacy bootstrap fails closed for duplicate member linkage, missing provisioning proof, and holds", async (t) => {
  const denied = async (overrides: Parameters<typeof harness>[0]) => {
    const { handler } = harness(overrides);
    return requestC0LegacyBootstrap({ wixMemberId: identity.wixMemberID, secret: SECRET,
      endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
      fetchImpl: async (url, init) => handler(new Request(String(url), init)) });
  };
  await t.test("duplicate canonical member link", async () => {
    assert.equal((await denied({ duplicateCanonical: true })).ok, false);
  });
  await t.test("no trusted provisioning completion", async () => {
    assert.equal((await denied({ provisioningComplete: false })).ok, false);
  });
  await t.test("active restriction", async () => {
    const result = await denied({ restriction: { result: "ACTIVE", blocked: true, manualReview: false } });
    assert.equal(result.ok, false);
  });
});

test("legacy bootstrap rejects a mismatched lifecycle identity binding", async () => {
  const { handler } = harness({ lifecycle: { crmContactID: "contact-other" } });
  const result = await requestC0LegacyBootstrap({ wixMemberId: identity.wixMemberID, secret: SECRET,
    endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
    fetchImpl: async (url, init) => handler(new Request(String(url), init)) });
  assert.equal(result.ok, false);
});

test("legacy bootstrap rejects stale signed snapshots before D1 projection", async () => {
  const { handler } = harness();
  const result = await requestC0LegacyBootstrap({ wixMemberId: identity.wixMemberID, secret: SECRET,
    endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW + 31_000,
    fetchImpl: async (url, init) => handler(new Request(String(url), init)) });
  assert.equal(result.ok, false);
});

test("signed Worker-to-C0 eligibility read confirms the exact current synthetic identity", async () => {
  const { handler } = harness();
  const result = await requestCurrentC0Eligibility({
    binding, secret: SECRET, endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
    fetchImpl: async (url, init) => handler(new Request(String(url), init)),
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.response.portalEligible, true);
    assert.equal(result.response.lifecycleRevision, "2");
    assert.equal(result.response.wixMemberID, identity.wixMemberID);
    assert.equal(result.response.contactID, identity.contactID);
  }
});

test("eligibility handler accepts Wix HTTP-function body and lowercase-header semantics", async () => {
  const { handler } = harness();
  const body = JSON.stringify({
    FUSIONID: binding.fusionId, wixMemberID: binding.wixMemberId, contactID: binding.contactId,
    provisioningIntentID: binding.provisioningIntentId, eventID: binding.eventId,
    lifecycleRevision: binding.lifecycleRevision, generation: binding.generation,
    fusionIdHmac: binding.fusionIdHmac, wixMemberIdHmac: binding.wixMemberIdHmac,
    contactIdHmac: binding.contactIdHmac, provisioningIntentIdHmac: binding.provisioningIntentIdHmac,
    eventIdHmac: binding.eventIdHmac,
  });
  const signed = buildC0BridgeRequest({ secret: SECRET, body, method: "POST", path: C0_ELIGIBILITY_PATH,
    domain: C0_ELIGIBILITY_REQUEST_DOMAIN, now: NOW, nonce: "d".repeat(32) });
  const headers = Object.fromEntries(Object.entries(signed.headers).map(([name, value]) => [name.toLowerCase(), value]));
  const result = await handler({
    method: "POST", url: C0_ELIGIBILITY_URL, headers,
    body: { text: async () => signed.body },
  });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).portalEligible, true);
});

test("eligibility reads use only the configured canonical HTTPS Wix endpoint", async (t) => {
  await t.test("uses the configured endpoint", async () => {
    const { handler } = harness();
    let requestedUrl = "";
    const result = await requestCurrentC0Eligibility({
      binding, secret: SECRET, endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
      fetchImpl: async (url, init) => {
        requestedUrl = String(url);
        return handler(new Request(requestedUrl, init));
      },
    });
    assert.equal(result.ok, true);
    assert.equal(requestedUrl, C0_ELIGIBILITY_URL);
  });
  for (const endpointUrl of [
    "",
    "http://www.gymfusion.com.au/_functions/member_login_provisioning_eligibility_read",
    "https://evil.example/_functions/member_login_provisioning_eligibility_read",
    "https://www.gymfusion.com.au/_functions/other",
    "https://www.gymfusion.com.au/_functions/member_login_provisioning_eligibility_read?x=1",
  ]) {
    await t.test(`rejects ${endpointUrl || "missing setting"} before network access`, async () => {
      let fetched = false;
      const result = await requestCurrentC0Eligibility({ binding, secret: SECRET, endpointUrl, now: () => NOW,
        fetchImpl: async () => { fetched = true; throw new Error("must not fetch"); } });
      assert.deepEqual(result, { ok: false, code: "C0_AUTHORITY_UNAVAILABLE" });
      assert.equal(fetched, false);
    });
  }
});

test("candidate Worker configuration names the canonical eligibility endpoint", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(config.vars.C0_PROVISIONING_ELIGIBILITY_READ_URL, C0_ELIGIBILITY_URL);
  assert.equal(C0_ELIGIBILITY_SECRET, "C0_PROVISIONING_ELIGIBILITY_READ_SECRET");
  assert.equal(C0_PROVISIONING_ELIGIBILITY_READ_SECRET, "C0_MEMBER_ELIG_READ_SECRET");
});

test("blocking and unknown restriction states produce signed but ineligible results", async (t) => {
  for (const restriction of [
    { result: "ACTIVE", manualReview: false, blocked: false },
    { result: "UNKNOWN", manualReview: true, blocked: false },
  ]) {
    await t.test(restriction.result, async () => {
      const { handler } = harness({ restriction });
      const result = await requestCurrentC0Eligibility({ binding, secret: SECRET, endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
        fetchImpl: async (url, init) => handler(new Request(String(url), init)) });
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.response.portalEligible, false);
    });
  }
});

test("canonical identity or lifecycle revision mismatch denies portal eligibility", async (t) => {
  for (const input of [
    { canonical: { wixMemberID: "member-other" } },
    { lifecycle: { lifecycleRevision: "3" } },
  ]) {
    await t.test(JSON.stringify(input), async () => {
      const { handler } = harness(input);
      const result = await requestCurrentC0Eligibility({ binding, secret: SECRET, endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
        fetchImpl: async (url, init) => handler(new Request(String(url), init)) });
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.response.portalEligible, false);
    });
  }
});

test("tampered response signature and expired response are rejected", async (t) => {
  await t.test("tampered response", async () => {
    const { handler } = harness();
    const result = await requestCurrentC0Eligibility({ binding, secret: SECRET, endpointUrl: C0_ELIGIBILITY_URL, now: () => NOW,
      fetchImpl: async (url, init) => {
        const response = await handler(new Request(String(url), init));
        const headers = new Headers(response.headers);
        headers.set("X-GF-Signature", "0".repeat(64));
        return new Response(await response.text(), { status: response.status, headers });
      } });
    assert.deepEqual(result, { ok: false, code: "C0_AUTHORITY_UNVERIFIED" });
  });
  await t.test("expired response age", async () => {
    const { handler } = harness(); let clockCalls = 0;
    const result = await requestCurrentC0Eligibility({ binding, secret: SECRET, endpointUrl: C0_ELIGIBILITY_URL,
      now: () => clockCalls++ === 0 ? NOW : NOW + 30_001,
      fetchImpl: async (url, init) => handler(new Request(String(url), init)) });
    assert.deepEqual(result, { ok: false, code: "C0_AUTHORITY_UNVERIFIED" });
  });
});

test("C0 rejects a reused signed nonce and rejects the wrong method or route", async (t) => {
  const { handler } = harness();
  const requestBody = JSON.stringify({
    FUSIONID: binding.fusionId, wixMemberID: binding.wixMemberId, contactID: binding.contactId,
    provisioningIntentID: binding.provisioningIntentId, eventID: binding.eventId,
    lifecycleRevision: binding.lifecycleRevision, generation: binding.generation,
    fusionIdHmac: binding.fusionIdHmac, wixMemberIdHmac: binding.wixMemberIdHmac,
    contactIdHmac: binding.contactIdHmac, provisioningIntentIdHmac: binding.provisioningIntentIdHmac,
    eventIdHmac: binding.eventIdHmac,
  });
  const signed = buildC0BridgeRequest({ secret: SECRET, body: requestBody, method: "POST", path: C0_ELIGIBILITY_PATH,
    domain: C0_ELIGIBILITY_REQUEST_DOMAIN, now: NOW, nonce: "a".repeat(32) });
  const request = () => new Request(C0_ELIGIBILITY_URL, { method: "POST", body: signed.body, headers: signed.headers });
  assert.equal((await handler(request())).status, 200);
  assert.equal((await handler(request())).status, 401);
  await t.test("wrong method", async () => {
    const response = await handler(new Request(C0_ELIGIBILITY_URL, { method: "GET" }));
    assert.equal(response.status, 404);
  });
  await t.test("wrong route", async () => {
    const response = await handler(new Request("https://www.gymfusion.com.au/_functions/wrong", { method: "POST" }));
    assert.equal(response.status, 404);
  });
});
