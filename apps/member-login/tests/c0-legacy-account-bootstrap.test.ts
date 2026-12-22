import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { bootstrapExistingMemberAuthority, C0_ELIGIBILITY_URL, requireCurrentPortalAuthority } from "../src/lib/c0-eligibility.ts";
import { readC0LifecycleAuthority } from "../src/lib/c0-lifecycle-journal.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const C0 = resolve(ROOT, "wix-c0/src/backend");
const { createC0ProvisioningEligibilityReadHandler, C0_PROVISIONING_ELIGIBILITY_READ_SECRET } =
  await import(pathToFileURL(resolve(C0, "c0ProvisioningEligibilityReadHandler.js")).href);
const { hmacCorrelation } = await import(pathToFileURL(resolve(C0, "c0BridgeHmacCore.js")).href);

const SECRET = "synthetic-legacy-bootstrap-eligibility-secret";
const REVISION_SECRET = "synthetic-legacy-bootstrap-revision-secret";
const NOW = 1_797_799_200_000;
const identity = {
  FUSIONID: "JF1226-SYNTHETIC-LEGACY",
  wixMemberID: "member-synthetic-legacy-01",
  contactID: "contact-synthetic-legacy-01",
  provisioningIntentID: "intent-synthetic-legacy-01",
  eventID: "event-synthetic-legacy-01",
  lifecycleRevision: "7",
  generation: 2,
};
const hmacs = {
  fusionIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-fusion-id-v1", identity.FUSIONID),
  wixMemberIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-wix-member-id-v1", identity.wixMemberID),
  contactIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-contact-id-v1", identity.contactID),
  provisioningIntentIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-provisioning-intent-id-v1", identity.provisioningIntentID),
  eventIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-event-id-v1", identity.eventID),
};

function d1Adapter(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      let values: unknown[] = [];
      const bound = {
        sql,
        get values() { return values; },
        bind(...args: unknown[]) { values = args; return bound; },
        async first<T>() { return sqlite.prepare(sql).get(...values as never[]) as T | undefined; },
        async all<T>() { return { results: sqlite.prepare(sql).all(...values as never[]) as T[] }; },
        async run() { const result = sqlite.prepare(sql).run(...values as never[]); return { meta: { changes: Number(result.changes) } }; },
      };
      return bound;
    },
    async batch(statements: Array<{ sql: string; values: unknown[] }>) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map(({ sql, values }) => {
          const rows = sqlite.prepare(sql).all(...values as never[]);
          return { results: rows, meta: { changes: Number(sqlite.prepare("SELECT changes() AS n").get()?.n ?? 0) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
  };
}

async function fixture(canonicalFusionId = identity.FUSIONID, provisioningEventID = identity.eventID) {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = resolve(ROOT, "astro/apps/member-login/migrations");
  for (const name of ["0001_better_auth.sql", "0002_identity_mapping.sql"]) {
    sqlite.exec(await readFile(resolve(migrations, name), "utf8"));
  }
  const db = d1Adapter(sqlite);
  sqlite.prepare("INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)")
    .run("synthetic-user-legacy-01", "Synthetic Member", "legacy-bootstrap@example.invalid", 1, NOW - 10000, NOW - 10000);
  sqlite.prepare("INSERT INTO account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)")
    .run("synthetic-account-01", "synthetic-account-01", "credential", "synthetic-user-legacy-01", "synthetic-password-hash", NOW - 9000, NOW - 9000);
  sqlite.prepare("INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)")
    .run("synthetic-session-01", NOW + 600000, "synthetic-session-token", NOW - 8000, NOW - 8000, "synthetic-user-legacy-01");
  sqlite.prepare(`INSERT INTO better_auth_identity_mapping(better_auth_user_id,fusion_id,wix_member_id,status,created_at,updated_at)
    VALUES(?,?,?,'ACTIVE',?,?)`).run("synthetic-user-legacy-01", canonicalFusionId, identity.wixMemberID, NOW - 9000, NOW - 9000);
  sqlite.prepare("INSERT INTO portal_account_status(better_auth_user_id,status,updated_at) VALUES(?,'ACTIVE',?)")
    .run("synthetic-user-legacy-01", NOW - 9000);
  for (const name of [
    "0003_part1_setup_journal.sql",
    "0004_c0_lifecycle_revision_coordination.sql", "0005_revision_and_password_setup_fences.sql",
    "0006_portal_authorization_action_fences.sql", "0007_session_creation_authorization_fence.sql",
    "0008_password_setup_redemption_claims.sql", "0009_irreversible_session_guard_activation.sql",
    "0010_pre_release_tester_run_claims.sql",
  ]) sqlite.exec(await readFile(resolve(migrations, name), "utf8"));

  const canonical = { _id: "canonical-synthetic-legacy-01", ...identity };
  const lifecycle = { _id: "lifecycle-synthetic-legacy-01", fusionId: identity.FUSIONID, ...identity,
    crmContactID: identity.contactID, authorizationGeneration: identity.generation,
    lifecycleState: "CURRENT", eligibilityState: "ELIGIBLE", restrictionState: "CLEAR", provisioningComplete: true };
  const rows = new Map<string, Array<Record<string, unknown>>>([
    ["CanonicalIdentityRegistry", [canonical]], ["C0PortalLifecycleCurrent", [lifecycle]],
  ]);
  const data = {
    query(collection: string) {
      let field = ""; let expected: unknown;
      const query = {
        eq(name: string, value: unknown) { field = name; expected = value; return query; },
        limit() { return query; },
        async find() { return { items: (rows.get(collection) ?? []).filter((row) => row[field] === expected) }; },
      };
      return query;
    },
  };
  const lifecycleClient = {
    async lifecycleIdentifierHmacs(input: Record<string, string>) {
      return {
        fusionIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-fusion-id-v1", input.FUSIONID),
        wixMemberIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-wix-member-id-v1", input.wixMemberID),
        contactIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-contact-id-v1", input.contactId),
        provisioningIntentIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-provisioning-intent-id-v1", input.provisioningIntentId),
        eventIdHmac: hmacCorrelation(REVISION_SECRET, "c0-lifecycle-event-id-v1", input.eventId),
      };
    },
    async readLifecycleAuthority(fusionIdHmac: string) {
      const authority = await readC0LifecycleAuthority(db as never, fusionIdHmac) as Record<string, unknown> | undefined;
      return { ok: Boolean(authority), authority };
    },
  };
  const usedNonces = new Set<string>();
  const handler = createC0ProvisioningEligibilityReadHandler({
    data, getSecret: async (name: string) => name === C0_PROVISIONING_ELIGIBILITY_READ_SECRET ? SECRET : "",
    nonceStore: { reserve: async (nonce: string) => { if (usedNonces.has(nonce)) return false; usedNonces.add(nonce); return true; } },
    lifecycleClient,
    membersAdapter: { getMember: async (id: string) => id === identity.wixMemberID ? { _id: id, status: "APPROVED" } : null },
    contactsAdapter: { getContact: async (id: string) => id === identity.contactID ? { _id: id } : null },
    readers: {
      readMemberLinkage: async () => ({ valid: true, approved: true }),
      readProvisioning: async () => ({ complete: true, eventID: provisioningEventID }),
      readRestrictionState: async () => ({ result: "CLEAR", blocked: false, manualReview: false }),
      readTesterRunAuthority: async () => ({ required: false, active: false }),
    },
    now: () => NOW,
  });
  return { sqlite, db, handler, data, rows, close: () => sqlite.close() };
}

const requestLocal = (handler: (request: Request) => Promise<Response>) => async (url: string | URL | Request, init?: RequestInit) =>
  handler(url instanceof Request ? url : new Request(String(url), init));

test("existing active member is mirrored only from a signed, exact C0 snapshot; credential and session remain unchanged", async () => {
  const f = await fixture();
  try {
    const credentialBefore = f.sqlite.prepare("SELECT id,password,createdAt,updatedAt FROM account").get();
    const sessionBefore = f.sqlite.prepare("SELECT id,token,expiresAt,createdAt,updatedAt,userId FROM session").get();
    const bootstrap = await bootstrapExistingMemberAuthority({ db: f.db as never, userId: "synthetic-user-legacy-01", secret: SECRET,
      endpointUrl: C0_ELIGIBILITY_URL, fetchImpl: requestLocal(f.handler), now: () => NOW });
    assert.equal(bootstrap.ok, true, JSON.stringify(bootstrap));
    const result = await requireCurrentPortalAuthority(f.db as never, "synthetic-user-legacy-01", SECRET, {
      endpointUrl: C0_ELIGIBILITY_URL, fetchImpl: requestLocal(f.handler), now: () => NOW,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(f.sqlite.prepare("SELECT id,password,createdAt,updatedAt FROM account").get(), credentialBefore);
    assert.deepEqual(f.sqlite.prepare("SELECT id,token,expiresAt,createdAt,updatedAt,userId FROM session").get(), sessionBefore);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM user").get()?.n, 1);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM account").get()?.n, 1);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM session").get()?.n, 1);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM c0_lifecycle_authority").get()?.n, 1);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM portal_c0_lifecycle_heads").get()?.n, 1);
    const mapping = f.sqlite.prepare("SELECT c0_revision,generation,contact_id,provisioning_intent_id,c0_event_id FROM better_auth_identity_mapping").get();
    assert.deepEqual({ ...mapping }, { c0_revision: identity.lifecycleRevision, generation: identity.generation,
      contact_id: identity.contactID, provisioning_intent_id: identity.provisioningIntentID, c0_event_id: identity.eventID });
    assert.equal(f.sqlite.prepare("SELECT enabled FROM portal_session_guard_state WHERE singleton_id=1").get()?.enabled, 0);
  } finally { f.close(); }
});

test("concurrent same-snapshot bootstrap is idempotent and does not duplicate C0 projection", async () => {
  const f = await fixture();
  try {
    const run = () => requireCurrentPortalAuthority(f.db as never, "synthetic-user-legacy-01", SECRET, {
      endpointUrl: C0_ELIGIBILITY_URL, fetchImpl: requestLocal(f.handler), now: () => NOW,
    });
    const results = await Promise.all([run(), run(), run()]);
    assert.ok(results.every((result) => result.ok));
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM c0_lifecycle_authority").get()?.n, 1);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM portal_c0_lifecycle_heads").get()?.n, 1);
  } finally { f.close(); }
});

test("D1 identity mismatch and C0 hold fail closed without writing lifecycle projection", async (t) => {
  await t.test("D1 FUSIONID disagrees with C0 canonical identity", async () => {
    const f = await fixture("JF1226-D1-MISMATCH");
    try {
      const result = await requireCurrentPortalAuthority(f.db as never, "synthetic-user-legacy-01", SECRET, {
        endpointUrl: C0_ELIGIBILITY_URL, fetchImpl: requestLocal(f.handler), now: () => NOW,
      });
      assert.equal(result.ok, false);
      assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM c0_lifecycle_authority").get()?.n, 0);
      assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM portal_c0_lifecycle_heads").get()?.n, 0);
    } finally { f.close(); }
  });
  await t.test("provisioning completion event must match the C0 lifecycle event", async () => {
    const f = await fixture(identity.FUSIONID, "event-synthetic-legacy-other");
    try {
      const result = await bootstrapExistingMemberAuthority({ db: f.db as never, userId: "synthetic-user-legacy-01", secret: SECRET,
        endpointUrl: C0_ELIGIBILITY_URL, fetchImpl: requestLocal(f.handler), now: () => NOW });
      assert.equal(result.ok, false);
      assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM c0_lifecycle_authority").get()?.n, 0);
      assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM portal_c0_lifecycle_heads").get()?.n, 0);
    } finally { f.close(); }
  });
  await t.test("active restriction prevents projection", async () => {
    const f = await fixture();
    try {
      f.handler = createC0ProvisioningEligibilityReadHandler({
        data: f.data, getSecret: async () => SECRET,
        nonceStore: { reserve: async () => true }, lifecycleClient: { lifecycleIdentifierHmacs: async () => hmacs, readLifecycleAuthority: async () => ({ ok: false }) },
        membersAdapter: { getMember: async (id: string) => ({ _id: id, status: "APPROVED" }) },
        contactsAdapter: { getContact: async (id: string) => ({ _id: id }) },
        readers: { readMemberLinkage: async () => ({ valid: true, approved: true }), readProvisioning: async () => ({ complete: true, eventID: identity.eventID }),
          readRestrictionState: async () => ({ result: "ACTIVE", blocked: true, manualReview: false }),
          readTesterRunAuthority: async () => ({ required: false, active: false }) }, now: () => NOW,
      });
      const result = await requireCurrentPortalAuthority(f.db as never, "synthetic-user-legacy-01", SECRET, {
        endpointUrl: C0_ELIGIBILITY_URL, fetchImpl: requestLocal(f.handler), now: () => NOW,
      });
      assert.equal(result.ok, false);
      assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM c0_lifecycle_authority").get()?.n, 0);
    } finally { f.close(); }
  });
});
