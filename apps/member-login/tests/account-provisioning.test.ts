import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import test from "node:test";
import {
  C0_ACCOUNT_PROVISIONING_PATH,
  C0_ACCOUNT_PROVISIONING_REQUEST_DOMAIN,
  handleC0AccountProvisioning,
} from "../src/lib/c0-account-provisioning.ts";
import {
  C0_ELIGIBILITY_URL,
  C0_ELIGIBILITY_PATH,
  C0_ELIGIBILITY_RESPONSE_DOMAIN,
  verifyCurrentC0Eligibility,
} from "../src/lib/c0-eligibility.ts";
import { beginC0LifecycleChange, commitC0LifecycleChange, readC0LifecycleAuthority } from "../src/lib/c0-lifecycle-journal.ts";
import { redeemPasswordSetupToken } from "../src/lib/password-setup-redemption.ts";
import { requestPasswordSetupReplacement, reservePasswordSetupRecoveryRequest, reservePasswordSetupRedemptionRequest } from "../src/lib/password-setup-recovery.ts";

const NOW = 1_800_000_000_000;
const REQUEST_SECRET = "synthetic-account-provisioning-signing-secret";
const ELIGIBILITY_SECRET = "synthetic-eligibility-signing-secret";
const identity = {
  FUSIONID: "JF1226-6VCQ", wixMemberID: "wix-member-synthetic-01", contactID: "wix-contact-synthetic-01",
  provisioningIntentID: "intent-synthetic-01", eventID: "event-synthetic-01", lifecycleRevision: "1", generation: 1,
  fusionIdHmac: "d".repeat(64), wixMemberIdHmac: "a".repeat(64), contactIdHmac: "b".repeat(64),
  provisioningIntentIdHmac: "c".repeat(64), eventIdHmac: "e".repeat(64),
  email: "test-episode-01@gymfusion.com.au", displayName: "Synthetic Member",
};

type Binding = string | number | bigint | null | NodeJS.ArrayBufferView;
type Statement = { sql: string; values: Binding[]; bind(...values: Binding[]): Statement; first<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<T | undefined>; run(): Promise<{ meta: { changes: number } }> };
class LocalD1 {
  private readonly sqlite: DatabaseSync;
  constructor(sqlite: DatabaseSync) { this.sqlite = sqlite; }
  prepare(sql: string): Statement {
    const db = this;
    return { sql, values: [], bind(...values) { return { ...this, values }; },
      async first<T extends Record<string, unknown>>() { return db.sqlite.prepare(sql).get(...this.values) as T | undefined; },
      async run() { const statement = db.sqlite.prepare(sql); statement.run(...this.values); return { meta: { changes: Number(db.sqlite.prepare("SELECT changes() AS n").get()?.n ?? 0) } }; },
    };
  }
  async batch(statements: Statement[]) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const result = statements.map((item) => {
        const query = this.sqlite.prepare(item.sql);
        const rows = query.all(...item.values) as Record<string, unknown>[];
        return { results: rows, meta: { changes: Number(this.sqlite.prepare("SELECT changes() AS n").get()?.n ?? 0) } };
      });
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }
  exec(sql: string, ...values: Binding[]) { return values.length ? this.sqlite.prepare(sql).run(...values) : this.sqlite.exec(sql); }
  close() { this.sqlite.close(); }
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const mac = (secret: string, value: string) => createHmac("sha256", secret).update(value).digest("hex");
const canonical = (domain: string, method: string, route: string, timestamp: string, nonce: string, bodyHash: string, responseHash?: string) =>
  [domain, method, route, timestamp, nonce, bodyHash, ...(responseHash ? [responseHash] : [])].join("\n");

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  const db = new LocalD1(sqlite);
  const migrations = path.resolve(import.meta.dirname, "../migrations");
  for (const migration of ["0001_better_auth.sql", "0002_identity_mapping.sql", "0003_part1_setup_journal.sql", "0004_c0_lifecycle_revision_coordination.sql", "0005_revision_and_password_setup_fences.sql", "0006_portal_authorization_action_fences.sql", "0007_session_creation_authorization_fence.sql", "0008_password_setup_redemption_claims.sql"]) {
    sqlite.exec(await readFile(path.join(migrations, migration), "utf8"));
  }
  const init = { fusionIdHmac: identity.fusionIdHmac, expectedRevision: "0", commandId: "cmd-init-synthetic-01", payloadSha256: "1".repeat(64), initialize: true };
  assert.equal((await beginC0LifecycleChange(db as never, init)).code, "CHANGE_PENDING");
  assert.equal((await commitC0LifecycleChange(db as never, { commandId: init.commandId, payloadSha256: init.payloadSha256, snapshot: {
    fusionIdHmac: identity.fusionIdHmac, wixMemberIdHmac: identity.wixMemberIdHmac, contactIdHmac: identity.contactIdHmac,
    provisioningIntentIdHmac: identity.provisioningIntentIdHmac, eventIdHmac: identity.eventIdHmac,
    lifecycleRevision: "1", generation: 1, lifecycleState: "CURRENT", eligibilityState: "ELIGIBLE",
    restrictionState: "CLEAR", provisioningComplete: true,
  }, now: NOW })).ok, true);
  let portalEligible = true;
  let testerRunRequired = false;
  let testerRunActive = false;
  let eligibilityCalls = 0;
  let testerRevokedAtEligibilityCall = Number.POSITIVE_INFINITY;
  const fetchImpl: typeof fetch = async (_url, init) => {
    eligibilityCalls += 1;
    if (eligibilityCalls >= testerRevokedAtEligibilityCall) testerRunActive = false;
    const requestBody = String(init?.body ?? "");
    const requestHash = sha(requestBody);
    const requestNonce = new Headers(init?.headers).get("X-GF-Nonce") ?? "";
    const evaluatedAt = Number(new Headers(init?.headers).get("X-GF-Timestamp")) || NOW;
    const responsePayload = {
      FUSIONID: identity.FUSIONID, wixMemberID: identity.wixMemberID, contactID: identity.contactID,
      provisioningIntentID: identity.provisioningIntentID, eventID: identity.eventID,
      lifecycleRevision: identity.lifecycleRevision, generation: identity.generation,
      lifecycleState: "CURRENT", eligibilityState: "ELIGIBLE", provisioningComplete: true, restrictionState: "CLEAR",
      testerRunRequired, testerRunActive,
      evaluatedAt, requestNonce, requestBodySha256: requestHash,
      fusionIdHmac: identity.fusionIdHmac, wixMemberIdHmac: identity.wixMemberIdHmac,
      contactIdHmac: identity.contactIdHmac, provisioningIntentIdHmac: identity.provisioningIntentIdHmac,
      eventIdHmac: identity.eventIdHmac, portalEligible,
    };
    const body = JSON.stringify(responsePayload);
    const timestamp = String(evaluatedAt);
    const bodyHash = sha(body);
    const signature = mac(ELIGIBILITY_SECRET, canonical(C0_ELIGIBILITY_RESPONSE_DOMAIN, "POST", C0_ELIGIBILITY_PATH, timestamp, requestNonce, requestHash, bodyHash));
    return new Response(body, { status: 200, headers: {
      "X-GF-Timestamp": timestamp, "X-GF-Request-Nonce": requestNonce, "X-GF-Request-Body-SHA256": requestHash,
      "X-GF-Body-SHA256": bodyHash, "X-GF-Signature": signature,
    } });
  };
  return { db, fetchImpl, setPortalEligible(value: boolean) { portalEligible = value; },
    setTesterRun(required: boolean, active: boolean) { testerRunRequired = required; testerRunActive = active; },
    revokeTesterAtEligibilityCall(call: number) { testerRevokedAtEligibilityCall = call; }, close: () => db.close() };
}

async function signedRequest(nonce: string, payload = identity, now = NOW) {
  const body = JSON.stringify(payload);
  const timestamp = String(now);
  const bodyHash = sha(body);
  const signature = mac(REQUEST_SECRET, canonical(C0_ACCOUNT_PROVISIONING_REQUEST_DOMAIN, "POST", C0_ACCOUNT_PROVISIONING_PATH, timestamp, nonce, bodyHash));
  return new Request(`https://portal.example.test${C0_ACCOUNT_PROVISIONING_PATH}`, { method: "POST", body, headers: {
    "content-type": "application/json", "X-GF-Timestamp": timestamp, "X-GF-Nonce": nonce,
    "X-GF-Body-SHA256": bodyHash, "X-GF-Signature": signature,
  } });
}

const deps = (db: LocalD1, fetchImpl: typeof fetch, sent: string[], now = NOW, cutoverPaused = false) => ({
  db: db as never, requestSecret: REQUEST_SECRET, eligibilitySecret: ELIGIBILITY_SECRET,
  eligibilityUrl: C0_ELIGIBILITY_URL, fetchImpl, now: () => now, cutoverPaused,
  baseURL: "https://portal.example.test",
  sendSetupEmail: async (message: { activationUrl: string }) => { sent.push(message.activationUrl); return "ACCEPTED" as const; },
});

test("paused provisioning and one-time setup dispatch require active signed tester authority", async () => {
  const f = await fixture();
  const sent: string[] = [];
  try {
    const denied = await handleC0AccountProvisioning(await signedRequest("a".repeat(32)), deps(f.db, f.fetchImpl, sent, NOW, true));
    assert.equal(denied.status, 409);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM user").first<{ n: number }>())?.n, 0);
    assert.equal(sent.length, 0);

    f.setTesterRun(true, true);
    const otherEmail = { ...identity, email: "other.synthetic@example.invalid" };
    const wrongIdentity = await handleC0AccountProvisioning(await signedRequest("d".repeat(32), otherEmail), deps(f.db, f.fetchImpl, sent, NOW, true));
    assert.equal(wrongIdentity.status, 409);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM user").first<{ n: number }>())?.n, 0);

    f.setTesterRun(true, true);
    const allowed = await handleC0AccountProvisioning(await signedRequest("b".repeat(32)), deps(f.db, f.fetchImpl, sent, NOW, true));
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.equal((await allowed.json() as { setupDispatchState: string }).setupDispatchState, "ACCEPTED");
    assert.equal(sent.length, 1);
    const token = new URL(sent[0]).searchParams.get("token")!;
    const redeemed = await redeemPasswordSetupToken({ token, newPassword: "Synthetic-Password-123" }, {
      db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL,
      fetchImpl: f.fetchImpl, now: () => NOW, cutoverPaused: true,
      hashPassword: async () => "synthetic-hash",
    });
    assert.deepEqual(redeemed, { ok: true, code: "PASSWORD_CREATED" });
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM account WHERE providerId='credential'").first<{ n: number }>())?.n, 1);
  } finally { f.close(); }
});

test("revoked tester authority after account setup blocks password creation while paused", async () => {
  const f = await fixture();
  const sent: string[] = [];
  try {
    f.setTesterRun(true, true);
    const response = await handleC0AccountProvisioning(await signedRequest("c".repeat(32)), deps(f.db, f.fetchImpl, sent, NOW, true));
    assert.equal(response.status, 200);
    const token = new URL(sent[0]).searchParams.get("token")!;
    f.setTesterRun(true, false);
    let hashes = 0;
    const result = await redeemPasswordSetupToken({ token, newPassword: "Synthetic-Password-123" }, {
      db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL,
      fetchImpl: f.fetchImpl, now: () => NOW, cutoverPaused: true,
      hashPassword: async () => { hashes += 1; return "synthetic-hash"; },
    });
    assert.deepEqual(result, { ok: false, code: "AUTHORITY_DENIED" });
    assert.equal(hashes, 0);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM account WHERE providerId='credential'").first<{ n: number }>())?.n, 0);
  } finally { f.close(); }
});

test("revocation before initial Password Setup dispatch prevents test email issuance", async () => {
  const f = await fixture();
  const sent: string[] = [];
  try {
    f.setTesterRun(true, true);
    f.revokeTesterAtEligibilityCall(3);
    const response = await handleC0AccountProvisioning(await signedRequest("e".repeat(32)), deps(f.db, f.fetchImpl, sent, NOW, true));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { setupDispatchState: string }).setupDispatchState, "RECONCILIATION_REQUIRED");
    assert.equal(sent.length, 0);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM account WHERE providerId='credential'").first<{ n: number }>())?.n, 0);
  } finally { f.close(); }
});

test("expired C0 tester authority at 24 hours blocks account provisioning and Password Setup email", async () => {
  const f = await fixture();
  const sent: string[] = [];
  try {
    f.setTesterRun(true, false);
    const response = await handleC0AccountProvisioning(await signedRequest("f".repeat(32), identity, NOW + 24 * 60 * 60 * 1000),
      deps(f.db, f.fetchImpl, sent, NOW + 24 * 60 * 60 * 1000, true));
    assert.equal(response.status, 409);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM user").first<{ n: number }>())?.n, 0);
    assert.equal(sent.length, 0);
  } finally { f.close(); }
});

test("trusted Part 1 provisioning creates one exact account and one setup dispatch on retries", async () => {
  const f = await fixture();
  const sent: string[] = [];
  try {
    assert.deepEqual({ ...(await readC0LifecycleAuthority(f.db as never, identity.fusionIdHmac)) }, {
      fusionIdHmac: identity.fusionIdHmac, lifecycleRevision: "1", state: "READY", wixMemberIdHmac: identity.wixMemberIdHmac,
      contactIdHmac: identity.contactIdHmac, provisioningIntentIdHmac: identity.provisioningIntentIdHmac,
      eventIdHmac: identity.eventIdHmac, generation: 1, lifecycleState: "CURRENT", eligibilityState: "ELIGIBLE",
      restrictionState: "CLEAR", provisioningComplete: 1,
    });
    const eligibility = await verifyCurrentC0Eligibility(f.db as never, { betterAuthUserId: "", fusionId: identity.FUSIONID,
      wixMemberId: identity.wixMemberID, contactId: identity.contactID, provisioningIntentId: identity.provisioningIntentID,
      eventId: identity.eventID, lifecycleRevision: "1", generation: 1, fusionIdHmac: identity.fusionIdHmac,
      wixMemberIdHmac: identity.wixMemberIdHmac, contactIdHmac: identity.contactIdHmac,
      provisioningIntentIdHmac: identity.provisioningIntentIdHmac, eventIdHmac: identity.eventIdHmac,
    }, ELIGIBILITY_SECRET, { endpointUrl: C0_ELIGIBILITY_URL, fetchImpl: f.fetchImpl, now: () => NOW });
    assert.equal(eligibility.ok, true, eligibility.ok ? "" : eligibility.code);
    const first = await handleC0AccountProvisioning(await signedRequest("1".repeat(32)), deps(f.db, f.fetchImpl, sent));
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal((await first.json() as { setupDispatchState: string }).setupDispatchState, "ACCEPTED");
    const second = await handleC0AccountProvisioning(await signedRequest("2".repeat(32)), deps(f.db, f.fetchImpl, sent));
    assert.equal(second.status, 200);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM user").first<{ n: number }>())?.n, 1);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM better_auth_identity_mapping WHERE status='ACTIVE'").first<{ n: number }>())?.n, 1);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM password_setup_intents").first<{ n: number }>())?.n, 1);
    assert.equal(sent.length, 1);
  } finally { f.close(); }
});

test("retry completes the durable provisioning claim after an interrupted completion write", async () => {
  const f = await fixture();
  const sent: string[] = [];
  let failOnce = true;
  const interruptedDb = {
    prepare(sql: string) {
      const base = f.db.prepare(sql);
      return {
        ...base,
        bind(...values: Binding[]) {
          const bound = base.bind(...values);
          if (failOnce && sql.includes("UPDATE portal_authorization_action_claims SET state = 'COMPLETED'")) {
            return { ...bound, async run() { failOnce = false; throw new Error("synthetic interruption"); } };
          }
          return bound;
        },
      };
    },
    batch: f.db.batch.bind(f.db),
  };
  try {
    const interrupted = await handleC0AccountProvisioning(await signedRequest("3".repeat(32)), deps(interruptedDb as LocalD1, f.fetchImpl, sent));
    assert.equal(interrupted.status, 409, await interrupted.clone().text());
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM user").first<{ n: number }>())?.n, 1);
    const recovered = await handleC0AccountProvisioning(await signedRequest("4".repeat(32)), deps(f.db, f.fetchImpl, sent));
    assert.equal(recovered.status, 200);
    assert.equal((await f.db.prepare("SELECT state FROM portal_authorization_action_claims WHERE operation='ACCOUNT_PROVISION'").first<{ state: string }>())?.state, "COMPLETED");
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM user").first<{ n: number }>())?.n, 1);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM password_setup_intents").first<{ n: number }>())?.n, 1);
    assert.equal(sent.length, 1);
  } finally { f.close(); }
});

test("Password Setup consumes one link once and rejects replay", async () => {
  const f = await fixture();
  const sent: string[] = [];
  let now = NOW;
  try {
    const response = await handleC0AccountProvisioning(await signedRequest("5".repeat(32)), deps(f.db, f.fetchImpl, sent));
    assert.equal(response.status, 200);
    const token = new URL(sent[0]).searchParams.get("token")!;
    let hashes = 0;
    const input = { token, newPassword: "Synthetic-Password-123" };
    const redemption = await redeemPasswordSetupToken(input, { db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL,
      fetchImpl: f.fetchImpl, now: () => now, hashPassword: async () => { hashes += 1; return "synthetic-password-hash"; } });
    assert.deepEqual(redemption, { ok: true, code: "PASSWORD_CREATED" });
    const replay = await redeemPasswordSetupToken(input, { db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL,
      fetchImpl: f.fetchImpl, now: () => now, hashPassword: async () => { hashes += 1; return "unexpected-hash"; } });
    assert.deepEqual(replay, { ok: false, code: "INVALID_OR_EXPIRED" });
    assert.equal(hashes, 1);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM account WHERE providerId='credential'").first<{ n: number }>())?.n, 1);
    now += 60 * 60 * 1000;
    assert.deepEqual(await redeemPasswordSetupToken(input, { db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL,
      fetchImpl: f.fetchImpl, now: () => now, hashPassword: async () => "unexpected-hash" }), { ok: false, code: "INVALID_OR_EXPIRED" });
  } finally { f.close(); }
});

test("five failed authority checks consume the per-link budget before hashing; the sixth is limited", async () => {
  const f = await fixture();
  const sent: string[] = [];
  try {
    assert.equal((await handleC0AccountProvisioning(await signedRequest("6".repeat(32)), deps(f.db, f.fetchImpl, sent))).status, 200);
    const token = new URL(sent[0]).searchParams.get("token")!;
    f.setPortalEligible(false);
    let hashes = 0;
    const input = { token, newPassword: "Synthetic-Password-123" };
    const attempt = () => redeemPasswordSetupToken(input, { db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL,
      fetchImpl: f.fetchImpl, now: () => NOW, hashPassword: async () => { hashes += 1; return "unused"; } });
    for (let index = 0; index < 5; index += 1) assert.deepEqual(await attempt(), { ok: false, code: "AUTHORITY_DENIED" });
    assert.deepEqual(await attempt(), { ok: false, code: "RATE_LIMITED" });
    assert.equal(hashes, 0);
  } finally { f.close(); }
});

test("concurrent Password Setup redemption leaves one credential and consumes the link", async () => {
  const f = await fixture();
  const sent: string[] = [];
  try {
    assert.equal((await handleC0AccountProvisioning(await signedRequest("7".repeat(32)), deps(f.db, f.fetchImpl, sent))).status, 200);
    const token = new URL(sent[0]).searchParams.get("token")!;
    const redeem = (password: string) => redeemPasswordSetupToken({ token, newPassword: password }, {
      db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL, fetchImpl: f.fetchImpl, now: () => NOW,
      hashPassword: async (value) => `hash:${value}`,
    });
    const results = await Promise.all([redeem("First-password-123"), redeem("Second-password-123")]);
    assert.ok(results.some((result) => result.ok));
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM account WHERE providerId='credential'").first<{ n: number }>())?.n, 1);
    assert.equal((await f.db.prepare("SELECT state FROM password_setup_intents LIMIT 1").first<{ state: string }>())?.state, "CONSUMED");
  } finally { f.close(); }
});

test("passwordless recovery waits for expiry, then issues only one replacement per generation", async () => {
  const f = await fixture();
  const sent: string[] = [];
  const scheduled: Promise<unknown>[] = [];
  let now = NOW;
  const send = async (message: { activationUrl: string }) => { sent.push(message.activationUrl); return "ACCEPTED" as const; };
  try {
    assert.equal((await handleC0AccountProvisioning(await signedRequest("8".repeat(32)), deps(f.db, f.fetchImpl, sent, now))).status, 200);
    const recoveryDeps = { db: f.db as never, eligibilitySecret: ELIGIBILITY_SECRET, eligibilityUrl: C0_ELIGIBILITY_URL, baseURL: "https://portal.example.test",
      fetchImpl: f.fetchImpl, sendSetupEmail: send, schedule: (work: Promise<unknown>) => { scheduled.push(work); } };
    assert.equal(await requestPasswordSetupReplacement({ userId: "gf_" + identity.fusionIdHmac.slice(0, 32), email: identity.email, now }, recoveryDeps), "NO_ACTION");
    assert.equal(scheduled.length, 0);
    now += 60 * 60 * 1000 + 1;
    const recover = () => requestPasswordSetupReplacement({ userId: "gf_" + identity.fusionIdHmac.slice(0, 32), email: identity.email, now }, recoveryDeps);
    const results = await Promise.all([recover(), recover()]);
    assert.equal(results.filter((value) => value === "QUEUED").length, 1);
    assert.equal(scheduled.length, 1);
    await scheduled[0];
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM password_setup_intents").first<{ n: number }>())?.n, 2);
    assert.equal(sent.length, 2);
    assert.equal(await recover(), "NO_ACTION");
    now += 60 * 60 * 1000 + 1;
    const thirdGeneration = await recover();
    assert.equal(thirdGeneration, "QUEUED");
    await scheduled[1];
    assert.equal((await f.db.prepare("SELECT MAX(generation) AS generation FROM password_setup_intents").first<{ generation: number }>())?.generation, 3);
    assert.equal(sent.length, 3);
  } finally { f.close(); }
});

test("password setup recovery request rate limit is shared through D1", async () => {
  const f = await fixture();
  try {
    const results = await Promise.all(Array.from({ length: 105 }, () => reservePasswordSetupRecoveryRequest(f.db as never, "198.51.100.44", NOW)));
    assert.equal(results.filter(Boolean).length, 100);
    assert.equal(await reservePasswordSetupRecoveryRequest(f.db as never, "198.51.100.44", NOW + 10_001), true);
    assert.equal(await reservePasswordSetupRecoveryRequest(f.db as never, "198.51.100.45", NOW), true);
  } finally { f.close(); }
});

test("Password Setup redemption has a separate shared 100-per-10-second IP/path limit", async () => {
  const f = await fixture();
  const ip = "198.51.100.77";
  try {
    const results = await Promise.all(Array.from({ length: 105 }, () => reservePasswordSetupRedemptionRequest(f.db as never, ip, NOW)));
    assert.equal(results.filter(Boolean).length, 100);
    assert.equal(await reservePasswordSetupRedemptionRequest(f.db as never, ip, NOW), false);
    assert.equal(await reservePasswordSetupRedemptionRequest(f.db as never, ip, NOW + 10_001), true);
    assert.equal(await reservePasswordSetupRecoveryRequest(f.db as never, ip, NOW), true, "the recovery path has a separate bucket");
    const stored = await f.db.prepare("SELECT key_digest FROM password_setup_recovery_attempts").first<{ key_digest: string }>();
    assert.ok(stored?.key_digest);
    assert.doesNotMatch(stored.key_digest, /198\.51\.100\.77/);
  } finally { f.close(); }
});
