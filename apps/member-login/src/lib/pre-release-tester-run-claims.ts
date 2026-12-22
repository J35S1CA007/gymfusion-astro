export type TesterRunClaimState = "ACQUIRED" | "ACTIVE_EXISTS" | "IN_PROGRESS" | "REPLAY_SAME" | "CONFLICT" | "UNAVAILABLE";

type D1 = Pick<D1Database, "prepare">;

export async function claimTesterApplicant(
  db: D1,
  input: { applicantEmailHmac: string; runID: string; issuedAt: number; expiresAt: number; now?: number },
): Promise<{ state: TesterRunClaimState }> {
  const applicant = String(input.applicantEmailHmac || "");
  const runID = String(input.runID || "");
  const issuedAt = Number(input.issuedAt);
  const expiresAt = Number(input.expiresAt);
  const now = Number.isSafeInteger(input.now) ? Number(input.now) : Date.now();
  if (!/^[a-f0-9]{64}$/.test(applicant) || !runID || !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    return { state: "UNAVAILABLE" };
  }
  try {
    const inserted = await db.prepare(`INSERT INTO pre_release_tester_run_active_applicants
      (applicant_email_hmac, run_id, state, issued_at, expires_at, updated_at)
      VALUES (?1, ?2, 'ACTIVE', ?3, ?4, ?5)
      ON CONFLICT(applicant_email_hmac) DO UPDATE SET
        run_id = excluded.run_id, state = 'ACTIVE', issued_at = excluded.issued_at,
        expires_at = excluded.expires_at, updated_at = excluded.updated_at
      WHERE pre_release_tester_run_active_applicants.state != 'ACTIVE'
        OR pre_release_tester_run_active_applicants.expires_at <= ?5
      RETURNING run_id`).bind(applicant, runID, issuedAt, expiresAt, now).first<{ run_id: string }>();
    return inserted?.run_id === runID ? { state: "ACQUIRED" } : { state: "ACTIVE_EXISTS" };
  } catch {
    return { state: "UNAVAILABLE" };
  }
}

export async function reserveTesterRunRequestNonce(db: D1, nonceDigest: string, expiresAt: number, now = Date.now()): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(String(nonceDigest || "")) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;
  try {
    const result = await db.prepare(`INSERT INTO pre_release_tester_run_request_nonces (nonce_digest, expires_at)
      VALUES (?1, ?2) ON CONFLICT(nonce_digest) DO NOTHING RETURNING nonce_digest`).bind(nonceDigest, expiresAt).first();
    return Boolean(result);
  } catch {
    return false;
  }
}

export async function markTesterApplicantRevoked(db: D1, input: { applicantEmailHmac: string; runID: string; now?: number }): Promise<boolean> {
  const applicant = String(input.applicantEmailHmac || "");
  const runID = String(input.runID || "");
  const now = Number.isSafeInteger(input.now) ? Number(input.now) : Date.now();
  if (!/^[a-f0-9]{64}$/.test(applicant) || !runID) return false;
  try {
    const result = await db.prepare(`UPDATE pre_release_tester_run_active_applicants
      SET state = 'REVOKED', updated_at = ?3 WHERE applicant_email_hmac = ?1 AND run_id = ?2 AND state = 'ACTIVE'`)
      .bind(applicant, runID, now).run();
    if (Number(result?.meta?.changes) === 1) return true;
    const row = await db.prepare(`SELECT state FROM pre_release_tester_run_active_applicants WHERE applicant_email_hmac = ?1 AND run_id = ?2`)
      .bind(applicant, runID).first<{ state: string }>();
    return row?.state === "REVOKED";
  } catch {
    return false;
  }
}

export async function claimTesterRunOperation(
  db: D1,
  input: { runID: string; operationKey: string; requestNonceDigest: string; payloadSha256: string; now: number; expiresAt: number },
): Promise<{ state: TesterRunClaimState }> {
  const { runID, operationKey, requestNonceDigest, payloadSha256, now, expiresAt } = input;
  if (!runID || !operationKey || !/^[a-f0-9]{64}$/.test(requestNonceDigest) || !/^[a-f0-9]{64}$/.test(payloadSha256)
    || !Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) return { state: "UNAVAILABLE" };
  try {
    const inserted = await db.prepare(`INSERT INTO pre_release_tester_run_claims
      (run_id, operation_key, request_nonce_digest, payload_sha256, state, created_at, expires_at)
      VALUES (?1, ?2, ?3, ?4, 'CLAIMED', ?5, ?6)
      ON CONFLICT DO NOTHING RETURNING run_id`).bind(runID, operationKey, requestNonceDigest, payloadSha256, now, expiresAt).first();
    if (inserted) return { state: "ACQUIRED" };
    const existing = await db.prepare(`SELECT payload_sha256 AS payloadSha256, state FROM pre_release_tester_run_claims
      WHERE run_id = ?1 AND operation_key = ?2`).bind(runID, operationKey).first<{ payloadSha256: string; state: string }>();
    if (existing?.payloadSha256 !== payloadSha256) return { state: "CONFLICT" };
    return existing.state === "COMPLETED" ? { state: "REPLAY_SAME" }
      : existing.state === "CLAIMED" ? { state: "IN_PROGRESS" } : { state: "CONFLICT" };
  } catch {
    return { state: "UNAVAILABLE" };
  }
}

export async function completeTesterRunOperation(db: D1, input: { runID: string; operationKey: string; payloadSha256: string; now: number }): Promise<boolean> {
  try {
    const result = await db.prepare(`UPDATE pre_release_tester_run_claims SET state = 'COMPLETED'
      WHERE run_id = ?1 AND operation_key = ?2 AND payload_sha256 = ?3 AND state = 'CLAIMED'`)
      .bind(input.runID, input.operationKey, input.payloadSha256).run();
    if (Number(result?.meta?.changes) === 1) return true;
    const row = await db.prepare(`SELECT state FROM pre_release_tester_run_claims
      WHERE run_id = ?1 AND operation_key = ?2 AND payload_sha256 = ?3`)
      .bind(input.runID, input.operationKey, input.payloadSha256).first<{ state: string }>();
    return row?.state === "COMPLETED";
  } catch {
    return false;
  }
}

export async function markTesterRunOperationReconciliation(db: D1, input: { runID: string; operationKey: string; payloadSha256: string; now: number }): Promise<boolean> {
  try {
    const result = await db.prepare(`UPDATE pre_release_tester_run_claims SET state = 'RECONCILIATION_REQUIRED'
      WHERE run_id = ?1 AND operation_key = ?2 AND payload_sha256 = ?3 AND state = 'CLAIMED'`)
      .bind(input.runID, input.operationKey, input.payloadSha256).run();
    return Number(result?.meta?.changes) === 1;
  } catch {
    return false;
  }
}
