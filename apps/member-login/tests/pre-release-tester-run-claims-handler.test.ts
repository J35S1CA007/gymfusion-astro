import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleTesterRunClaims, TESTER_RUN_CLAIMS_PATH, TESTER_RUN_CLAIMS_REQUEST_DOMAIN, TESTER_RUN_CLAIMS_RESPONSE_DOMAIN } from "../src/lib/pre-release-tester-run-claims-handler.ts";
import { createStaffTesterControl } from "../../../../wix/src/public/staffTesterControl.js";
import { issueTesterRun } from "../../../../wix/src/backend/c0PreReleaseTesterRunCore.js";

const SECRET = "test-only-pre-release-tester-run-secret";
const NOW = 1_800_000_000_000;
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const hmac = (value: string) => createHmac("sha256", SECRET).update(value, "utf8").digest("hex");
};
const runIssue = issueTesterRun as unknown as (input: Record<string, unknown>) => Promise<{
  ok: boolean; code?: string; runID?: string; diagnostics?: Array<{ stage: string; status: string; code: string }>;
}>;

function createLocalD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0010_pre_release_tester_run_claims.sql", import.meta.url), "utf8"));
  return {
    prepare(sql: string) {
      let values: unknown[] = [];
      const statement = sqlite.prepare(sql);
      const bound = {
        bind(...args: unknown[]) { values = args; return bound; },
        first<T>() { return statement.get(...values as never[]) as T | undefined; },
        async run() { const result = statement.run(...values as never[]); return { meta: { changes: result.changes } }; },
      };
      return bound;
    },
    close: () => sqlite.close(),
  };
}

function signedRequest(body: string, nonce: string, timestamp = String(NOW), domain = TESTER_RUN_CLAIMS_REQUEST_DOMAIN) {
  const bodyHash = sha256(body);
  const canonical = [domain, "POST", TESTER_RUN_CLAIMS_PATH, timestamp, nonce, bodyHash].join("\n");
  return new Request(`https://worker.test${TESTER_RUN_CLAIMS_PATH}`, { method: "POST", body,
    headers: { "X-GF-Timestamp": timestamp, "X-GF-Nonce": nonce, "X-GF-Body-SHA256": bodyHash, "X-GF-Signature": hmac(canonical) } });
}


test("claims handler rejects methods, paths and unauthenticated requests", async () => {
  const db = createLocalD1() as unknown as D1Database;
  const wrongMethod = await handleTesterRunClaims(new Request(`https://worker.test${TESTER_RUN_CLAIMS_PATH}`, { method: "GET" }), db, SECRET, NOW);
  assert.equal(wrongMethod.status, 404);
  const wrongPath = await handleTesterRunClaims(signedRequest("{}", "a".repeat(32)), db, SECRET, NOW);
  assert.equal(wrongPath.status, 400);
  const forged = signedRequest("{}", "b".repeat(32));
  forged.headers.set("X-GF-Signature", "0".repeat(64));
  assert.equal((await handleTesterRunClaims(forged, db, SECRET, NOW)).status, 401);
  db && (db as unknown as { close(): void }).close();
});

test("claims handler atomically claims applicant and binds response to request", async () => {
  const local = createLocalD1();
  const db = local as unknown as D1Database;
  const body = JSON.stringify({ operation: "CLAIM_ACTIVE_APPLICANT", applicantEmailHmac: "a".repeat(64), runID: "run-1", issuedAt: NOW, expiresAt: NOW + 60_000 });
  const request = signedRequest(body, "c".repeat(32));
  const response = await handleTesterRunClaims(request, db, SECRET, NOW);
  assert.equal(response.status, 200);
  const raw = await response.text();
  const timestamp = response.headers.get("X-GF-Timestamp") || "";
  const nonce = response.headers.get("X-GF-Request-Nonce") || "";
  const requestHash = response.headers.get("X-GF-Request-Body-SHA256") || "";
  const responseHash = response.headers.get("X-GF-Body-SHA256") || "";
  const signature = response.headers.get("X-GF-Signature") || "";
  assert.equal(timestamp, String(NOW));
  assert.equal(nonce, "c".repeat(32));
  assert.equal(requestHash, sha256(body));
  assert.equal(responseHash, sha256(raw));
  const canonical = [TESTER_RUN_CLAIMS_RESPONSE_DOMAIN, "POST", TESTER_RUN_CLAIMS_PATH, timestamp, nonce, requestHash, responseHash].join("\n");
  assert.equal(signature, hmac(canonical));
  assert.deepEqual(JSON.parse(raw), { ok: true, result: { state: "ACQUIRED" } });
  const replay = await handleTesterRunClaims(signedRequest(body, "c".repeat(32)), db, SECRET, NOW);
  assert.equal(replay.status, 409);
  local.close();
});

test("claims handler rejects diagnostic-domain requests before D1", async () => {
  const noWriteDb = { prepare() { throw new Error("diagnostic must not reach claims D1"); } } as unknown as D1Database;
  const body = JSON.stringify({ operation: "VERIFY_SIGNING_COMPATIBILITY", challenge: "d".repeat(64) });
  const bodyHash = sha256(body);
  const canonical = ["GF-C0-TESTER-RUN-DIAGNOSTIC-REQUEST-V1", "POST", TESTER_RUN_CLAIMS_PATH, String(NOW), "e".repeat(32), bodyHash].join("\n");
  const request = new Request("https://portal.gymfusion.com.au" + TESTER_RUN_CLAIMS_PATH, { method: "POST", body,
    headers: { "X-GF-Timestamp": String(NOW), "X-GF-Nonce": "e".repeat(32), "X-GF-Body-SHA256": bodyHash, "X-GF-Signature": hmac(canonical) } });
  assert.equal((await handleTesterRunClaims(request, noWriteDb, SECRET, NOW)).status, 401);
});





test("staff Check access forwards only authorized sanitized diagnostics and never issues a run", async () => {
  const sent: Array<Record<string, unknown>> = [];
  let issueCalls = 0;
  const stages = [
    { stage: "IDENTIFIER_GENERATION", status: "PASS", code: "OK" },
    { stage: "ACTIVATION_CODE_GENERATION", status: "PASS", code: "OK" },
    { stage: "SECRET_RETRIEVAL", status: "PASS", code: "OK" },
    { stage: "REQUEST_SIGNING", status: "PASS", code: "OK" },
    { stage: "WORKER_TRANSPORT", status: "PASS", code: "OK" },
    { stage: "SIGNATURE_VERIFICATION", status: "PASS", code: "OK" },
    { stage: "CLAIM_RESERVATION", status: "NOT_TESTED", code: "NO_WRITE_PERFORMED" },
    { stage: "RUN_PERSISTENCE", status: "NOT_TESTED", code: "NO_WRITE_PERFORMED" },
  ];
  const handle = createStaffTesterControl({ getAccess: async () => ({ canIssue: true, canRevoke: true }),
    diagnose: async () => ({ ok: true, stages }), issue: async () => { issueCalls += 1; return { ok: false }; },
    revoke: async () => ({ ok: false }), login: async () => {}, live: () => true, send: (message: Record<string, unknown>) => sent.push(message) });
  await handle({ type: "DIAGNOSE" });
  assert.equal(sent.some((message) => message.type === "DIAGNOSTICS" && JSON.stringify(message.stages) === JSON.stringify(stages)), true);
  assert.equal(issueCalls, 0);

  const deniedSent: Array<Record<string, unknown>> = [];
  let diagnosticCalls = 0;
  const denied = createStaffTesterControl({ getAccess: async () => ({ canIssue: false, canRevoke: false }),
    diagnose: async () => { diagnosticCalls += 1; return { ok: true, stages }; }, issue: async () => ({ ok: false }),
    revoke: async () => ({ ok: false }), login: async () => {}, live: () => true, send: (message: Record<string, unknown>) => deniedSent.push(message) });
  await denied({ type: "DIAGNOSE" });
  assert.equal(diagnosticCalls, 0);
  assert.equal(deniedSent.some((message) => message.type === "DIAGNOSTICS"), false);
});

function authorizedIssueAdapters(overrides: Record<string, unknown> = {}) {
  let auditID = 0;
  return {
    findStaffDirectoryByEmail: async () => [{ staffID: "staff-test", email: "admin@gymfusion.com.au" }],
    findRoleAssignmentsByStaffID: async () => [{ staffID: "staff-test", staffRoleID: "role-test", active: true }],
    getStaffRole: async () => ({ active: true, roleKey: "STUDIO_MANAGER" }),
    findPermissionRules: async () => [{ _id: "rule-test", active: true, staffRoleID: "role-test", permissionKey: "PRE_RELEASE_TEST_RUN_ISSUE",
      permissionScope: "PRE_RELEASE_TEST_RUN", canView: true, canCreate: true, canEdit: false, canDelete: false, canOverride: false }],
    newAuditID: () => `audit-${++auditID}`,
    appendPermissionAudit: async (row: Record<string, unknown>) => ({ _id: row._id }),
    verifySyntheticIdentityAvailability: async () => ({ ok: true, available: true }),
    now: () => NOW,
    ...overrides,
  };
}

test("future issuance failures expose distinct claim and persistence stage codes with reconciliation reference", async () => {
  const member = { loginEmail: "admin@gymfusion.com.au", emailVerified: true };
  const common = { member, applicantEmail: "test-episode-01@gymfusion.com.au", syntheticApplicantConfirmed: true,
    lifetimeMs: 60_000, secret: SECRET };
  const claimFailure = await runIssue({ ...common, adapters: authorizedIssueAdapters({
    claimActiveApplicant: async () => { throw new Error("synthetic local claim timeout"); },
  }) });
  assert.equal(claimFailure.code, "ATOMIC_AUTHORITY_UNAVAILABLE");
  assert.match(claimFailure.runID || "", /^[0-9a-f-]{36}$/i);
  assert.deepEqual(claimFailure.diagnostics, [{ stage: "CLAIM_RESERVATION", status: "FAIL", code: "CLAIM_RESERVATION_UNCERTAIN" }]);

  const persistenceFailure = await runIssue({ ...common, adapters: authorizedIssueAdapters({
    claimActiveApplicant: async () => ({ state: "ACQUIRED" }),
    insertRun: async () => { throw new Error("synthetic local persistence failure"); },
  }) });
  assert.equal(persistenceFailure.code, "RUN_CREATION_UNCERTAIN");
  assert.match(persistenceFailure.runID || "", /^[0-9a-f-]{36}$/i);
  assert.deepEqual(persistenceFailure.diagnostics, [{ stage: "RUN_PERSISTENCE", status: "FAIL", code: "RUN_PERSISTENCE_UNCERTAIN" }]);

  let auditCount = 0;
  const outcomeAuditFailure = await runIssue({ ...common, adapters: authorizedIssueAdapters({
    claimActiveApplicant: async () => ({ state: "ACQUIRED" }),
    insertRun: async (row: Record<string, unknown>) => ({ _id: row._id, status: row.status }),
    appendPermissionAudit: async (row: Record<string, unknown>) => ++auditCount === 1 ? { _id: row._id } : null,
  }) });
  assert.equal(outcomeAuditFailure.code, "RUN_CREATION_UNCERTAIN");
  assert.deepEqual(outcomeAuditFailure.diagnostics, [{ stage: "ISSUANCE_OUTCOME_AUDIT", status: "FAIL", code: "RUN_OUTCOME_AUDIT_UNCERTAIN" }]);
});
