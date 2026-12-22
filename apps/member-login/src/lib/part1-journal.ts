export type Part1JournalInput = {
  submissionIdHmac: string;
  requestDigestHmac: string;
  commandId: string;
  now?: number;
};

export type Part1JournalResult = {
  ok: boolean;
  code: string;
  subjectId?: string;
  screeningClaimId?: string | null;
  revision?: number;
  state?: string;
  holdId?: string;
};

const HMAC = /^[a-f0-9]{64}$/i;
const ID = /^[A-Za-z0-9_-]{16,128}$/;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const changeCount = (result: D1Result | undefined) => Number(result?.meta?.changes ?? 0);

function validInput(input: Part1JournalInput): boolean {
  return HMAC.test(input.submissionIdHmac) && HMAC.test(input.requestDigestHmac) && ID.test(input.commandId);
}

/**
 * Creates the opaque subject and atomically claims its one screening attempt.
 * D1 writes are serialized; the claim update includes the hold predicate, so a
 * previously committed hold wins, while later duplicate claims cannot screen.
 */
export async function createSubjectAndClaimScreening(
  db: D1Database,
  input: Part1JournalInput,
  makeId: () => string = () => crypto.randomUUID(),
): Promise<Part1JournalResult> {
  if (!validInput(input)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  const subjectId = makeId();
  const claimId = makeId();
  try {
    const results = await db.batch([
      db.prepare(`INSERT INTO part1_subjects
        (subject_id, submission_id_hmac, request_digest_hmac, state, created_at, updated_at)
        VALUES (?1, ?2, ?3, 'SUBJECT_CREATED', ?4, ?4)
        ON CONFLICT(submission_id_hmac) DO NOTHING`)
        .bind(subjectId, input.submissionIdHmac, input.requestDigestHmac, now),
      db.prepare(`UPDATE part1_subjects
        SET state = 'SCREENING_CLAIMED', screening_claim_id = ?1,
            revision = revision + 1, updated_at = ?2
        WHERE submission_id_hmac = ?3
          AND request_digest_hmac = ?4
          AND state = 'SUBJECT_CREATED'
          AND NOT EXISTS (
            SELECT 1 FROM part1_holds h
             WHERE h.subject_id = part1_subjects.subject_id AND h.state = 'ACTIVE'
          )`)
        .bind(claimId, now, input.submissionIdHmac, input.requestDigestHmac),
      db.prepare(`INSERT INTO part1_decision_events
        (decision_id, subject_id, revision, event_type, command_id, created_at)
        SELECT ?1, subject_id, revision, 'SCREENING_CLAIMED', ?2, ?3
          FROM part1_subjects
         WHERE submission_id_hmac = ?4 AND request_digest_hmac = ?5
           AND state = 'SCREENING_CLAIMED' AND screening_claim_id = ?6
        ON CONFLICT(command_id) DO NOTHING`)
        .bind(makeId(), input.commandId, now, input.submissionIdHmac, input.requestDigestHmac, claimId),
      db.prepare(`SELECT subject_id AS subjectId, request_digest_hmac AS requestDigestHmac,
                         state, screening_claim_id AS screeningClaimId, revision
                    FROM part1_subjects WHERE submission_id_hmac = ?1 LIMIT 1`)
        .bind(input.submissionIdHmac),
    ]);
    const row = results[3]?.results?.[0] as Record<string, unknown> | undefined;
    if (!row) return { ok: false, code: "READBACK_REQUIRED" };
    if (row.requestDigestHmac !== input.requestDigestHmac) return { ok: false, code: "IDEMPOTENCY_CONFLICT" };
    const activeHold = await db.prepare(`SELECT hold_id AS holdId, state FROM part1_holds
      WHERE subject_id = ?1 AND state IN ('PROJECTION_PENDING', 'ACTIVE')
      ORDER BY revision DESC LIMIT 1`).bind(row.subjectId).first<{ holdId: string; state: string }>();
    if (activeHold) {
      return { ok: false, code: activeHold.state === "ACTIVE" ? "HELD" : "HOLD_PROJECTION_PENDING",
        subjectId: text(row.subjectId), screeningClaimId: text(row.screeningClaimId) || null,
        revision: Number(row.revision), state: text(row.state), holdId: activeHold.holdId };
    }
    if (changeCount(results[1]) === 1) {
      return { ok: true, code: "SCREENING_AUTHORIZED", subjectId: text(row.subjectId),
        screeningClaimId: claimId, revision: Number(row.revision), state: text(row.state) };
    }
    if (row.state === "SCREENING_CLEAR" || row.state === "PROVISIONING_STARTED") {
      return { ok: true, code: "RESUME_PROVISIONING", subjectId: text(row.subjectId),
        screeningClaimId: text(row.screeningClaimId) || null, revision: Number(row.revision), state: text(row.state) };
    }
    if (row.state === "PROVISIONING_COMPLETE") {
      return { ok: true, code: "ALREADY_COMPLETE", subjectId: text(row.subjectId),
        screeningClaimId: text(row.screeningClaimId) || null, revision: Number(row.revision), state: text(row.state) };
    }
    return { ok: false, code: row.state === "SCREENING_CLAIMED" ? "SCREENING_OUTCOME_UNCERTAIN" : "RECONCILIATION_REQUIRED",
      subjectId: text(row.subjectId), screeningClaimId: text(row.screeningClaimId) || null,
      revision: Number(row.revision), state: text(row.state) };
  } catch {
    return { ok: false, code: "JOURNAL_UNAVAILABLE" };
  }
}

export async function recordScreeningClear(db: D1Database, input: {
  subjectId: string; screeningClaimId: string; commandId: string; now?: number;
}): Promise<Part1JournalResult> {
  if (!ID.test(input.subjectId) || !ID.test(input.screeningClaimId) || !ID.test(input.commandId)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  try {
    const results = await db.batch([
      db.prepare(`UPDATE part1_subjects
        SET state = 'SCREENING_CLEAR', revision = revision + 1, updated_at = ?1
        WHERE subject_id = ?2 AND screening_claim_id = ?3 AND state = 'SCREENING_CLAIMED'
          AND NOT EXISTS (SELECT 1 FROM part1_decision_events WHERE command_id = ?4)`)
        .bind(now, input.subjectId, input.screeningClaimId, input.commandId),
      db.prepare(`INSERT INTO part1_decision_events
        (decision_id, subject_id, revision, event_type, command_id, created_at)
        SELECT ?1, subject_id, revision, 'SCREENING_CLEAR', ?2, ?3 FROM part1_subjects
         WHERE subject_id = ?4 AND screening_claim_id = ?5 AND state = 'SCREENING_CLEAR'
        ON CONFLICT(command_id) DO NOTHING`)
        .bind(crypto.randomUUID(), input.commandId, now, input.subjectId, input.screeningClaimId),
      db.prepare(`SELECT state, revision FROM part1_subjects WHERE subject_id = ?1 AND screening_claim_id = ?2`)
        .bind(input.subjectId, input.screeningClaimId),
    ]);
    const row = results[2]?.results?.[0] as { state: string; revision: number } | undefined;
    if (!row || row.state !== "SCREENING_CLEAR") return { ok: false, code: "SCREENING_STATE_CONFLICT" };
    const event = await db.prepare(`SELECT 1 AS confirmed FROM part1_decision_events WHERE command_id = ?1 AND event_type = 'SCREENING_CLEAR'`)
      .bind(input.commandId).first();
    if (!event) return { ok: false, code: "READBACK_REQUIRED" };
    return { ok: true, code: "SCREENING_CLEAR", subjectId: input.subjectId, state: row.state, revision: Number(row.revision) };
  } catch {
    return { ok: false, code: "JOURNAL_UNAVAILABLE" };
  }
}

export async function recordScreeningUnknown(db: D1Database, input: {
  subjectId: string; screeningClaimId: string; commandId: string; now?: number;
}): Promise<Part1JournalResult> {
  if (!ID.test(input.subjectId) || !ID.test(input.screeningClaimId) || !ID.test(input.commandId)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  try {
    const results = await db.batch([
      db.prepare(`UPDATE part1_subjects
        SET state = 'RECONCILIATION_REQUIRED', revision = revision + 1, updated_at = ?1
        WHERE subject_id = ?2 AND screening_claim_id = ?3 AND state = 'SCREENING_CLAIMED'
          AND NOT EXISTS (SELECT 1 FROM part1_decision_events WHERE command_id = ?4)`)
        .bind(now, input.subjectId, input.screeningClaimId, input.commandId),
      db.prepare(`INSERT INTO part1_decision_events
        (decision_id, subject_id, revision, event_type, command_id, created_at)
        SELECT ?1, subject_id, revision, 'SCREENING_UNKNOWN', ?2, ?3 FROM part1_subjects
         WHERE subject_id = ?4 AND screening_claim_id = ?5 AND state = 'RECONCILIATION_REQUIRED'
        ON CONFLICT(command_id) DO NOTHING`)
        .bind(crypto.randomUUID(), input.commandId, now, input.subjectId, input.screeningClaimId),
      db.prepare(`SELECT state, revision FROM part1_subjects WHERE subject_id = ?1 AND screening_claim_id = ?2`)
        .bind(input.subjectId, input.screeningClaimId),
    ]);
    const row = results[2]?.results?.[0] as { state: string; revision: number } | undefined;
    if (!row || row.state !== "RECONCILIATION_REQUIRED") return { ok: false, code: "SCREENING_STATE_CONFLICT" };
    const event = await db.prepare(`SELECT 1 AS confirmed FROM part1_decision_events WHERE command_id = ?1 AND event_type = 'SCREENING_UNKNOWN'`)
      .bind(input.commandId).first();
    if (!event) return { ok: false, code: "READBACK_REQUIRED" };
    return { ok: true, code: "RECONCILIATION_REQUIRED", subjectId: input.subjectId, state: row.state, revision: Number(row.revision) };
  } catch {
    return { ok: false, code: "JOURNAL_UNAVAILABLE" };
  }
}

export async function recordHoldBeforeProgression(db: D1Database, input: {
  subjectId: string; commandId: string; now?: number;
}): Promise<Part1JournalResult> {
  if (!ID.test(input.subjectId) || !ID.test(input.commandId)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  const holdId = crypto.randomUUID();
  try {
    const results = await db.batch([
      db.prepare(`UPDATE part1_subjects
        SET state = CASE WHEN state = 'SCREENING_CLAIMED' THEN state ELSE 'SCREENING_HELD' END,
            revision = revision + 1, updated_at = ?1
        WHERE subject_id = ?2 AND state IN ('SUBJECT_CREATED','SCREENING_CLAIMED','SCREENING_CLEAR','PROVISIONING_STARTED')
          AND NOT EXISTS (SELECT 1 FROM part1_holds WHERE command_id = ?3)`)
        .bind(now, input.subjectId, input.commandId),
      db.prepare(`INSERT INTO part1_holds
        (hold_id, subject_id, revision, state, command_id, created_at, updated_at)
        SELECT ?1, subject_id, revision, 'PROJECTION_PENDING', ?2, ?3, ?3 FROM part1_subjects
         WHERE subject_id = ?4 AND state IN ('SCREENING_HELD','SCREENING_CLAIMED')
           AND NOT EXISTS (SELECT 1 FROM part1_holds WHERE command_id = ?2)
        ON CONFLICT(command_id) DO NOTHING`)
        .bind(holdId, input.commandId, now, input.subjectId),
      db.prepare(`SELECT hold_id AS holdId, subject_id AS subjectId, revision, state
        FROM part1_holds WHERE command_id = ?1 LIMIT 1`).bind(input.commandId),
      db.prepare(`INSERT INTO part1_decision_events
        (decision_id, subject_id, revision, event_type, command_id, created_at)
        SELECT ?1, subject_id, revision, 'HOLD_RECORDED', ?2, ?3 FROM part1_holds
         WHERE command_id = ?2 ON CONFLICT(command_id) DO NOTHING`)
        .bind(crypto.randomUUID(), `hold:${input.commandId}`, now),
    ]);
    const row = results[2]?.results?.[0] as Record<string, unknown> | undefined;
    if (!row) return { ok: false, code: "HOLD_STATE_CONFLICT" };
    return { ok: true, code: "HOLD_PROJECTION_PENDING", subjectId: text(row.subjectId), holdId: text(row.holdId), revision: Number(row.revision), state: text(row.state) };
  } catch {
    return { ok: false, code: "JOURNAL_UNAVAILABLE" };
  }
}

export async function acknowledgeHoldProjection(db: D1Database, input: {
  holdId: string; revision: number; wixProjectionId: string; commandId: string; now?: number;
}): Promise<Part1JournalResult> {
  if (!ID.test(input.holdId) || !Number.isSafeInteger(input.revision) || input.revision < 1 || !ID.test(input.commandId) || !text(input.wixProjectionId)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  try {
    const results = await db.batch([db.prepare(`UPDATE part1_holds
      SET state = 'ACTIVE', wix_projection_id = ?1, updated_at = ?2
      WHERE hold_id = ?3 AND revision = ?4 AND state = 'PROJECTION_PENDING'
        AND revision = (SELECT MAX(h.revision) FROM part1_holds h WHERE h.subject_id = part1_holds.subject_id)
      RETURNING subject_id AS subjectId, revision`).bind(input.wixProjectionId, now, input.holdId, input.revision),
      db.prepare(`INSERT INTO part1_decision_events
        (decision_id, subject_id, revision, event_type, command_id, created_at)
        SELECT ?1, subject_id, revision, 'HOLD_PROJECTED', ?2, ?3 FROM part1_holds
         WHERE hold_id = ?4 AND state = 'ACTIVE' AND revision = ?5
        ON CONFLICT(command_id) DO NOTHING`)
        .bind(crypto.randomUUID(), input.commandId, now, input.holdId, input.revision),
      db.prepare(`SELECT subject_id AS subjectId, revision, state, wix_projection_id AS wixProjectionId FROM part1_holds WHERE hold_id = ?1`)
        .bind(input.holdId),
    ]);
    const result = results[2]?.results?.[0] as { subjectId: string; revision: number; state: string; wixProjectionId: string } | undefined;
    if (!result) {
      const existing = await db.prepare(`SELECT subject_id AS subjectId, revision, wix_projection_id AS wixProjectionId, state
        FROM part1_holds WHERE hold_id = ?1 AND revision =
          (SELECT MAX(h.revision) FROM part1_holds h WHERE h.subject_id = part1_holds.subject_id)`)
        .bind(input.holdId).first<{ subjectId: string; revision: number; wixProjectionId: string; state: string }>();
      if (existing?.state === "ACTIVE" && existing.revision === input.revision && existing.wixProjectionId === input.wixProjectionId) {
        return { ok: true, code: "HOLD_ACTIVE", subjectId: existing.subjectId, revision: existing.revision, state: existing.state };
      }
      return { ok: false, code: "STALE_HOLD_ACKNOWLEDGEMENT" };
    }
    if (result.state !== "ACTIVE" || result.revision !== input.revision || result.wixProjectionId !== input.wixProjectionId) return { ok: false, code: "READBACK_REQUIRED" };
    const event = await db.prepare(`SELECT 1 AS confirmed FROM part1_decision_events WHERE command_id = ?1 AND event_type = 'HOLD_PROJECTED'`)
      .bind(input.commandId).first();
    if (!event) return { ok: false, code: "READBACK_REQUIRED" };
    return { ok: true, code: "HOLD_ACTIVE", subjectId: result.subjectId, revision: result.revision, state: "ACTIVE" };
  } catch {
    return { ok: false, code: "JOURNAL_UNAVAILABLE" };
  }
}

export async function claimPostScreenProgression(db: D1Database, input: {
  subjectId?: string; submissionIdHmac?: string; requestDigestHmac?: string; commandId: string; now?: number;
}): Promise<Part1JournalResult> {
  const bySubject = typeof input.subjectId === "string" && ID.test(input.subjectId)
    && !input.submissionIdHmac && !input.requestDigestHmac;
  const bySubmission = !input.subjectId && /^[a-f0-9]{64}$/i.test(input.submissionIdHmac || "")
    && /^[a-f0-9]{64}$/i.test(input.requestDigestHmac || "");
  if ((!bySubject && !bySubmission) || !ID.test(input.commandId)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  const targetClause = bySubject ? "subject_id = ?2" : "submission_id_hmac = ?2 AND request_digest_hmac = ?3";
  const targetBinds = bySubject
    ? [now, input.subjectId, input.commandId]
    : [now, input.submissionIdHmac, input.requestDigestHmac, input.commandId];
  const subjectLookup = bySubject
    ? "SELECT subject_id AS subjectId, state, revision FROM part1_subjects WHERE subject_id = ?1 LIMIT 1"
    : "SELECT subject_id AS subjectId, state, revision FROM part1_subjects WHERE submission_id_hmac = ?1 AND request_digest_hmac = ?2 LIMIT 1";
  const subjectLookupBinds = bySubject ? [input.subjectId] : [input.submissionIdHmac, input.requestDigestHmac];
  try {
    const existing = await db.prepare(subjectLookup).bind(...subjectLookupBinds).first<{ subjectId: string; state: string; revision: number }>();
    if (!existing) {
      if (bySubmission) {
        const conflicting = await db.prepare("SELECT 1 AS found FROM part1_subjects WHERE submission_id_hmac = ?1 LIMIT 1")
          .bind(input.submissionIdHmac).first();
        if (conflicting) return { ok: false, code: "IDEMPOTENCY_CONFLICT" };
      }
      return { ok: false, code: "SUBJECT_NOT_FOUND" };
    }
    if (existing.state !== "SCREENING_CLEAR") {
      const hold = await db.prepare(`SELECT 1 AS active FROM part1_holds
        WHERE subject_id = ?1 AND state IN ('ACTIVE','PROJECTION_PENDING') LIMIT 1`).bind(existing.subjectId).first();
      if (hold || existing.state === "SCREENING_HELD") return { ok: false, code: "HELD", subjectId: existing.subjectId, revision: Number(existing.revision), state: existing.state };
      if (existing.state === "PROVISIONING_STARTED" || existing.state === "PROVISIONING_COMPLETE") {
        const eventType = existing.state === "PROVISIONING_STARTED" ? "PROVISIONING_STARTED" : "PROVISIONING_COMPLETE";
        const event = await db.prepare(`SELECT 1 AS confirmed FROM part1_decision_events
          WHERE subject_id = ?1 AND revision = ?2 AND event_type = ?3 LIMIT 1`)
          .bind(existing.subjectId, existing.revision, eventType).first();
        if (!event) return { ok: false, code: "READBACK_REQUIRED", subjectId: existing.subjectId, revision: Number(existing.revision), state: existing.state };
        return { ok: true, code: existing.state === "PROVISIONING_STARTED" ? "RESUME_PROVISIONING" : "ALREADY_COMPLETE",
          subjectId: existing.subjectId, revision: Number(existing.revision), state: existing.state };
      }
      return { ok: false, code: "SCREENING_STATE_CONFLICT", subjectId: existing.subjectId, revision: Number(existing.revision), state: existing.state };
    }
    const update = db.prepare(`UPDATE part1_subjects
      SET state = 'PROVISIONING_STARTED', revision = revision + 1, updated_at = ?1
      WHERE ${targetClause} AND state = 'SCREENING_CLEAR'
        AND NOT EXISTS (SELECT 1 FROM part1_holds h WHERE h.subject_id = part1_subjects.subject_id AND h.state IN ('ACTIVE','PROJECTION_PENDING'))
        AND NOT EXISTS (SELECT 1 FROM part1_decision_events WHERE command_id = ?${bySubject ? "3" : "4"})
      RETURNING revision`);
    const insert = bySubject
      ? db.prepare(`INSERT INTO part1_decision_events (decision_id, subject_id, revision, event_type, command_id, created_at)
          SELECT ?1, subject_id, revision, 'PROVISIONING_STARTED', ?2, ?3 FROM part1_subjects
           WHERE subject_id = ?4 AND state = 'PROVISIONING_STARTED'
             AND NOT EXISTS (SELECT 1 FROM part1_decision_events e WHERE e.subject_id = part1_subjects.subject_id AND e.revision = part1_subjects.revision)
          ON CONFLICT(command_id) DO NOTHING`).bind(crypto.randomUUID(), input.commandId, now, input.subjectId)
      : db.prepare(`INSERT INTO part1_decision_events (decision_id, subject_id, revision, event_type, command_id, created_at)
          SELECT ?1, subject_id, revision, 'PROVISIONING_STARTED', ?2, ?3 FROM part1_subjects
           WHERE submission_id_hmac = ?4 AND request_digest_hmac = ?5 AND state = 'PROVISIONING_STARTED'
             AND NOT EXISTS (SELECT 1 FROM part1_decision_events e WHERE e.subject_id = part1_subjects.subject_id AND e.revision = part1_subjects.revision)
          ON CONFLICT(command_id) DO NOTHING`).bind(crypto.randomUUID(), input.commandId, now, input.submissionIdHmac, input.requestDigestHmac);
    const results = await db.batch([
      update.bind(...targetBinds),
      insert,
      db.prepare(subjectLookup).bind(...subjectLookupBinds),
    ]);
    const row = results[2]?.results?.[0] as { subjectId: string; state: string; revision: number } | undefined;
    const subjectId = row?.subjectId;
    if (results[0]?.meta?.changes === 1 && row?.state === "PROVISIONING_STARTED" && subjectId) {
      const event = await db.prepare(`SELECT 1 AS confirmed FROM part1_decision_events
        WHERE command_id = ?1 AND subject_id = ?2 AND event_type = 'PROVISIONING_STARTED'`).bind(input.commandId, subjectId).first();
      if (!event) return { ok: false, code: "READBACK_REQUIRED" };
      return { ok: true, code: "PROVISIONING_AUTHORIZED", subjectId, revision: row.revision, state: row.state };
    }
    if (!row) {
      if (bySubmission) {
        const conflicting = await db.prepare("SELECT 1 AS found FROM part1_subjects WHERE submission_id_hmac = ?1 LIMIT 1")
          .bind(input.submissionIdHmac).first();
        if (conflicting) return { ok: false, code: "IDEMPOTENCY_CONFLICT" };
      }
      return { ok: false, code: "SUBJECT_NOT_FOUND" };
    }
    const hold = await db.prepare(`SELECT 1 AS active FROM part1_holds
      WHERE subject_id = ?1 AND state IN ('ACTIVE','PROJECTION_PENDING') LIMIT 1`).bind(subjectId).first();
    if (hold) return { ok: false, code: "HELD", subjectId, revision: Number(row.revision), state: row.state };
    if (row.state === "PROVISIONING_STARTED") {
      const event = await db.prepare(`SELECT 1 AS confirmed FROM part1_decision_events
        WHERE subject_id = ?1 AND event_type = 'PROVISIONING_STARTED' ORDER BY revision DESC LIMIT 1`).bind(subjectId).first();
      if (!event) return { ok: false, code: "READBACK_REQUIRED" };
      return { ok: true, code: "RESUME_PROVISIONING", subjectId, revision: row.revision, state: row.state };
    }
    if (row.state === "PROVISIONING_COMPLETE") return { ok: true, code: "ALREADY_COMPLETE", subjectId, revision: row.revision, state: row.state };
    return { ok: false, code: "SCREENING_STATE_CONFLICT", subjectId, revision: Number(row.revision), state: row.state };
  } catch {
    return { ok: false, code: "JOURNAL_UNAVAILABLE" };
  }
}

export async function completeProvisioning(db: D1Database, input: { subjectId: string; commandId: string; now?: number }): Promise<Part1JournalResult> {
  if (!ID.test(input.subjectId) || !ID.test(input.commandId)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  try {
    const results = await db.batch([
      db.prepare(`UPDATE part1_subjects SET state = 'PROVISIONING_COMPLETE', revision = revision + 1, updated_at = ?1
        WHERE subject_id = ?2 AND state = 'PROVISIONING_STARTED'
          AND NOT EXISTS (SELECT 1 FROM part1_holds WHERE subject_id = ?2 AND state IN ('ACTIVE','PROJECTION_PENDING'))
          AND NOT EXISTS (SELECT 1 FROM part1_decision_events WHERE command_id = ?3)`)
        .bind(now, input.subjectId, input.commandId),
      db.prepare(`INSERT INTO part1_decision_events
        (decision_id, subject_id, revision, event_type, command_id, created_at)
        SELECT ?1, subject_id, revision, 'PROVISIONING_COMPLETE', ?2, ?3 FROM part1_subjects
         WHERE subject_id = ?4 AND state = 'PROVISIONING_COMPLETE'
        ON CONFLICT(command_id) DO NOTHING`)
        .bind(crypto.randomUUID(), input.commandId, now, input.subjectId),
      db.prepare(`SELECT state, revision FROM part1_subjects WHERE subject_id = ?1`).bind(input.subjectId),
    ]);
    const row = results[2]?.results?.[0] as { state: string; revision: number } | undefined;
    if (row?.state !== "PROVISIONING_COMPLETE") return { ok: false, code: "SCREENING_STATE_CONFLICT" };
    const event = await db.prepare(`SELECT 1 AS confirmed FROM part1_decision_events WHERE command_id = ?1 AND event_type = 'PROVISIONING_COMPLETE'`).bind(input.commandId).first();
    if (!event) return { ok: false, code: "READBACK_REQUIRED" };
    return { ok: true, code: "PROVISIONING_COMPLETE", subjectId: input.subjectId, state: row.state, revision: Number(row.revision) };
  } catch { return { ok: false, code: "JOURNAL_UNAVAILABLE" }; }
}
