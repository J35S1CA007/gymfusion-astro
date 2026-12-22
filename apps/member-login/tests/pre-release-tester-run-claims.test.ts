import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  claimTesterApplicant,
  claimTesterRunOperation,
  completeTesterRunOperation,
  markTesterApplicantRevoked,
  reserveTesterRunRequestNonce,
} from "../src/lib/pre-release-tester-run-claims.ts";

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
        all<T>() { return statement.all(...values as never[]) as T[]; },
        async run() { const result = statement.run(...values as never[]); return { meta: { changes: result.changes } }; },
      };
      return bound;
    },
    close: () => sqlite.close(),
  };
}
const asD1 = (db: ReturnType<typeof createLocalD1>) => db as unknown as D1Database;

test("fresh migration creates only HMAC and nonce claim tables", () => {
  const db = createLocalD1();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all<{ name: string }>().map((row) => row.name);
  assert.deepEqual(tables, ["pre_release_tester_run_active_applicants", "pre_release_tester_run_claims", "pre_release_tester_run_request_nonces"]);
  db.close();
});

test("D1 applicant claim serializes concurrent runs, permits expiry and revocation", async () => {
  const db = createLocalD1();
  const applicantEmailHmac = "a".repeat(64);
  assert.deepEqual(await claimTesterApplicant(asD1(db), { applicantEmailHmac, runID: "run-1", issuedAt: 10, expiresAt: 100, now: 10 }), { state: "ACQUIRED" });
  assert.deepEqual(await claimTesterApplicant(asD1(db), { applicantEmailHmac, runID: "run-2", issuedAt: 11, expiresAt: 101, now: 11 }), { state: "ACTIVE_EXISTS" });
  assert.equal(await markTesterApplicantRevoked(asD1(db), { applicantEmailHmac, runID: "run-1", now: 12 }), true);
  assert.deepEqual(await claimTesterApplicant(asD1(db), { applicantEmailHmac, runID: "run-3", issuedAt: 13, expiresAt: 103, now: 13 }), { state: "ACQUIRED" });
  db.close();
});

test("operation claims are one-shot, payload-bound, and only completed same-payload retries replay", async () => {
  const db = createLocalD1();
  const initial = { runID: "run-1", operationKey: "BIND:run-1", requestNonceDigest: "b".repeat(64), payloadSha256: "c".repeat(64), now: 10, expiresAt: 100 };
  assert.deepEqual(await claimTesterRunOperation(asD1(db), initial), { state: "ACQUIRED" });
  assert.deepEqual(await claimTesterRunOperation(asD1(db), { ...initial, requestNonceDigest: "d".repeat(64) }), { state: "IN_PROGRESS" });
  assert.equal(await completeTesterRunOperation(asD1(db), { runID: initial.runID, operationKey: initial.operationKey, payloadSha256: initial.payloadSha256, now: 20 }), true);
  assert.deepEqual(await claimTesterRunOperation(asD1(db), { ...initial, requestNonceDigest: "e".repeat(64) }), { state: "REPLAY_SAME" });
  assert.equal(await completeTesterRunOperation(asD1(db), { runID: initial.runID, operationKey: initial.operationKey, payloadSha256: initial.payloadSha256, now: 21 }), true);
  assert.deepEqual(await claimTesterRunOperation(asD1(db), { ...initial, requestNonceDigest: "f".repeat(64), payloadSha256: "9".repeat(64) }), { state: "CONFLICT" });
  db.close();
});

test("signed request nonces are unique and invalid or reused nonce claims deny", async () => {
  const db = createLocalD1();
  const nonce = "1".repeat(64);
  assert.equal(await reserveTesterRunRequestNonce(asD1(db), nonce, 100, 10), true);
  assert.equal(await reserveTesterRunRequestNonce(asD1(db), nonce, 100, 10), false);
  assert.equal(await reserveTesterRunRequestNonce(asD1(db), "bad", 100, 10), false);
  db.close();
});
