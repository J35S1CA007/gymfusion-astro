import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import test from "node:test";
import {
  acknowledgeHoldProjection,
  claimPostScreenProgression,
  completeProvisioning,
  createSubjectAndClaimScreening,
  recordHoldBeforeProgression,
  recordScreeningClear,
  recordScreeningUnknown,
} from "../src/lib/part1-journal.ts";

const HMAC_A = "a".repeat(64);
const HMAC_B = "b".repeat(64);
const uuid = () => crypto.randomUUID();

type SqliteBinding = string | number | bigint | null | NodeJS.ArrayBufferView;
type SqliteBoundStatement = {
  sql: string;
  values: SqliteBinding[];
  bind(...values: SqliteBinding[]): SqliteBoundStatement;
  first<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<T | undefined>;
  run(): Promise<{ results: Record<string, unknown>[]; meta: { changes: number } }>;
};

class LocalSqliteD1Adapter {
  private readonly sqlite: DatabaseSync;
  constructor(sqlite: DatabaseSync) { this.sqlite = sqlite; }
  prepare(sql: string): SqliteBoundStatement {
    const db = this;
    return { sql, values: [], bind(...values: SqliteBinding[]) { return { ...this, values }; },
      async first<T extends Record<string, unknown> = Record<string, unknown>>() { return db.sqlite.prepare(sql).get(...this.values) as T | undefined; },
      async run() { const statement = db.sqlite.prepare(sql); const results = statement.all(...this.values); return { results, meta: { changes: Number(db.sqlite.prepare("SELECT changes() AS count").get()?.count ?? 0) } }; },
    };
  }
  async batch(statements: SqliteBoundStatement[]) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => {
        const rows = this.sqlite.prepare(statement.sql).all(...statement.values);
        return { results: rows, meta: { changes: Number(this.sqlite.prepare("SELECT changes() AS count").get()?.count ?? 0) } };
      });
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }
}

const asD1 = (db: LocalSqliteD1Adapter) => db as unknown as Parameters<typeof createSubjectAndClaimScreening>[0];

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  const db = new LocalSqliteD1Adapter(sqlite);
  const migrations = path.resolve(import.meta.dirname, "../migrations");
  for (const name of ["0001_better_auth.sql", "0002_identity_mapping.sql", "0003_part1_setup_journal.sql"]) {
    sqlite.exec(await readFile(path.join(migrations, name), "utf8"));
  }
  return { db, close: async () => sqlite.close() };
}

test("fresh schema is dormant and duplicate claims screen once", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.db.prepare("SELECT enabled FROM portal_session_guard_state WHERE singleton_id=1").first<{ enabled: number }>())?.enabled, 0);
    const input = { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() };
    const results = await Promise.all(Array.from({ length: 12 }, () => createSubjectAndClaimScreening(asD1(f.db), input)));
    assert.equal(results.filter((r) => r.code === "SCREENING_AUTHORIZED").length, 1);
    assert.equal(new Set(results.map((r) => r.subjectId)).size, 1);
    assert.equal((await createSubjectAndClaimScreening(asD1(f.db), { ...input, requestDigestHmac: "c".repeat(64) })).code, "IDEMPOTENCY_CONFLICT");
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM part1_decision_events WHERE event_type='SCREENING_CLAIMED'").first<{ n: number }>())?.n, 1);
  } finally { await f.close(); }
});

test("uncertain screening becomes reconciliation-only and cannot be rerun", async () => {
  const f = await fixture();
  try {
    const input = { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() };
    const claimed = await createSubjectAndClaimScreening(asD1(f.db), input);
    assert.equal(claimed.code, "SCREENING_AUTHORIZED");
    assert.equal((await recordScreeningUnknown(asD1(f.db), { subjectId: claimed.subjectId!, screeningClaimId: claimed.screeningClaimId!, commandId: uuid() })).ok, true);
    assert.equal((await createSubjectAndClaimScreening(asD1(f.db), { ...input, commandId: uuid() })).code, "RECONCILIATION_REQUIRED");
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM part1_decision_events WHERE event_type='SCREENING_CLAIMED'").first<{ n: number }>())?.n, 1);
  } finally { await f.close(); }
});

test("hold is journalled before projection and fences later progression", async () => {
  const f = await fixture();
  try {
    const claimed = await createSubjectAndClaimScreening(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() });
    const hold = await recordHoldBeforeProgression(asD1(f.db), { subjectId: claimed.subjectId!, commandId: uuid() });
    assert.equal(hold.code, "HOLD_PROJECTION_PENDING");
    assert.equal((await createSubjectAndClaimScreening(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() })).code, "HOLD_PROJECTION_PENDING");
    assert.equal((await acknowledgeHoldProjection(asD1(f.db), { holdId: hold.holdId!, revision: hold.revision!, wixProjectionId: "wix-projection-001", commandId: uuid() })).code, "HOLD_ACTIVE");
    assert.equal((await recordScreeningClear(asD1(f.db), { subjectId: claimed.subjectId!, screeningClaimId: claimed.screeningClaimId!, commandId: uuid() })).ok, true);
    assert.equal((await claimPostScreenProgression(asD1(f.db), { subjectId: claimed.subjectId!, commandId: uuid() })).code, "HELD");
    assert.equal((await f.db.prepare("SELECT state FROM part1_holds WHERE hold_id=?1").bind(hold.holdId!).first<{ state: string }>())?.state, "ACTIVE");
  } finally { await f.close(); }
});

test("clear screening resumes provisioning and completion is idempotent", async () => {
  const f = await fixture();
  try {
    const input = { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() };
    const claimed = await createSubjectAndClaimScreening(asD1(f.db), input);
    const clear = await recordScreeningClear(asD1(f.db), { subjectId: claimed.subjectId!, screeningClaimId: claimed.screeningClaimId!, commandId: uuid() });
    assert.equal(clear.code, "SCREENING_CLEAR");
    assert.equal((await createSubjectAndClaimScreening(asD1(f.db), { ...input, commandId: uuid() })).code, "RESUME_PROVISIONING");
    assert.equal((await claimPostScreenProgression(asD1(f.db), { subjectId: claimed.subjectId!, commandId: uuid() })).code, "PROVISIONING_AUTHORIZED");
    assert.equal((await completeProvisioning(asD1(f.db), { subjectId: claimed.subjectId!, commandId: uuid() })).code, "PROVISIONING_COMPLETE");
    assert.equal((await createSubjectAndClaimScreening(asD1(f.db), { ...input, commandId: uuid() })).code, "ALREADY_COMPLETE");
  } finally { await f.close(); }
});

test("recovery progression resolves by exact submission and payload HMACs, rejects mismatch, and resumes one claimed step", async () => {
  const f = await fixture();
  try {
    const input = { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() };
    const claimed = await createSubjectAndClaimScreening(asD1(f.db), input);
    assert.equal(claimed.code, "SCREENING_AUTHORIZED");
    assert.equal((await claimPostScreenProgression(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() })).code, "SCREENING_STATE_CONFLICT");
    await recordScreeningClear(asD1(f.db), { subjectId: claimed.subjectId!, screeningClaimId: claimed.screeningClaimId!, commandId: uuid() });

    const mismatch = await claimPostScreenProgression(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: "c".repeat(64), commandId: uuid() });
    assert.equal(mismatch.code, "IDEMPOTENCY_CONFLICT");
    assert.equal((await f.db.prepare("SELECT state FROM part1_subjects WHERE subject_id=?1").bind(claimed.subjectId!).first<{ state: string }>())?.state, "SCREENING_CLEAR");

    const [first, concurrent] = await Promise.all([
      claimPostScreenProgression(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() }),
      claimPostScreenProgression(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() }),
    ]);
    assert.deepEqual(new Set([first.code, concurrent.code]), new Set(["PROVISIONING_AUTHORIZED", "RESUME_PROVISIONING"]));
    assert.equal(first.subjectId, claimed.subjectId);
    assert.equal(concurrent.subjectId, claimed.subjectId);
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM part1_decision_events WHERE subject_id=?1 AND event_type='PROVISIONING_STARTED'").bind(claimed.subjectId!).first<{ n: number }>())?.n, 1);
    assert.equal((await claimPostScreenProgression(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() })).code, "RESUME_PROVISIONING");
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM part1_decision_events WHERE subject_id=?1 AND event_type='SCREENING_CLAIMED'").bind(claimed.subjectId!).first<{ n: number }>())?.n, 1);
  } finally { await f.close(); }
});

test("recovery progression fails closed for missing subjects and holds committed before its claim", async () => {
  const f = await fixture();
  try {
    assert.equal((await claimPostScreenProgression(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() })).code, "SUBJECT_NOT_FOUND");
    const input = { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() };
    const claimed = await createSubjectAndClaimScreening(asD1(f.db), input);
    await recordScreeningClear(asD1(f.db), { subjectId: claimed.subjectId!, screeningClaimId: claimed.screeningClaimId!, commandId: uuid() });
    await recordHoldBeforeProgression(asD1(f.db), { subjectId: claimed.subjectId!, commandId: uuid() });
    const result = await claimPostScreenProgression(asD1(f.db), { submissionIdHmac: HMAC_A, requestDigestHmac: HMAC_B, commandId: uuid() });
    assert.equal(result.code, "HELD");
    assert.equal((await f.db.prepare("SELECT state FROM part1_subjects WHERE subject_id=?1").bind(claimed.subjectId!).first<{ state: string }>())?.state, "SCREENING_HELD");
    assert.equal((await f.db.prepare("SELECT COUNT(*) AS n FROM part1_decision_events WHERE subject_id=?1 AND event_type='PROVISIONING_STARTED'").bind(claimed.subjectId!).first<{ n: number }>())?.n, 0);
  } finally { await f.close(); }
});
