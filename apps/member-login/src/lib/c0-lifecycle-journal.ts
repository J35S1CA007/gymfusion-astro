export type C0LifecycleSnapshot = {
  fusionIdHmac: string;
  wixMemberIdHmac: string;
  contactIdHmac: string;
  provisioningIntentIdHmac: string;
  eventIdHmac: string;
  lifecycleRevision: string;
  generation: number;
  lifecycleState: "CURRENT" | "INACTIVE_LAPSED" | "FORMER_WITHDRAWN" | "REVIEW_HOLD" | "BLOCKED";
  eligibilityState: "ELIGIBLE" | "BLOCKED" | "REVIEW";
  restrictionState: "CLEAR" | "ACTIVE" | "UNKNOWN";
  provisioningComplete: boolean;
};

export type C0LifecycleChangeResult = { ok: boolean; code: string; lifecycleRevision?: string };

type D1Row = Record<string, unknown>;
type D1Statement = {
  bind(...values: Array<string | number | null>): D1Statement;
  first<T extends D1Row = D1Row>(): Promise<T | undefined>;
  run(): Promise<{ meta?: { changes?: number } }>;
};
export type C0LifecycleD1 = {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<Array<{ results?: D1Row[]; meta?: { changes?: number } }>>;
};

export type ExistingC0BootstrapProjection = C0LifecycleSnapshot & {
  betterAuthUserId: string;
  fusionId: string;
  wixMemberId: string;
  contactId: string;
  provisioningIntentId: string;
  eventId: string;
};

const DIGEST = /^[a-f0-9]{64}$/i;
const COMMAND = /^[A-Za-z0-9_-]{16,128}$/;
const REVISION = /^(0|[1-9][0-9]{0,127})$/;
const LIFECYCLE = new Set(["CURRENT", "INACTIVE_LAPSED", "FORMER_WITHDRAWN", "REVIEW_HOLD", "BLOCKED"]);
const ELIGIBILITY = new Set(["ELIGIBLE", "BLOCKED", "REVIEW"]);
const RESTRICTION = new Set(["CLEAR", "ACTIVE", "UNKNOWN"]);
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

function validBase(input: { fusionIdHmac: string; commandId: string; payloadSha256: string }) {
  return DIGEST.test(input.fusionIdHmac) && COMMAND.test(input.commandId) && DIGEST.test(input.payloadSha256);
}

function nextRevision(value: string) {
  return (BigInt(value) + 1n).toString(10);
}

function validSnapshot(snapshot: C0LifecycleSnapshot, expectedRevision: string) {
  return DIGEST.test(text(snapshot.fusionIdHmac))
    && text(snapshot.fusionIdHmac) === text(snapshot.fusionIdHmac).toLowerCase()
    && DIGEST.test(text(snapshot.wixMemberIdHmac))
    && DIGEST.test(text(snapshot.contactIdHmac))
    && DIGEST.test(text(snapshot.provisioningIntentIdHmac))
    && DIGEST.test(text(snapshot.eventIdHmac))
    && text(snapshot.lifecycleRevision) === expectedRevision
    && REVISION.test(text(snapshot.lifecycleRevision))
    && Number.isSafeInteger(snapshot.generation) && snapshot.generation > 0
    && LIFECYCLE.has(snapshot.lifecycleState)
    && ELIGIBILITY.has(snapshot.eligibilityState)
    && RESTRICTION.has(snapshot.restrictionState)
    && typeof snapshot.provisioningComplete === "boolean";
}

function hasPortalCapability(snapshot: C0LifecycleSnapshot) {
  return snapshot.lifecycleState === "CURRENT"
    && snapshot.eligibilityState === "ELIGIBLE"
    && snapshot.restrictionState === "CLEAR"
    && snapshot.provisioningComplete;
}

async function readChangeState(db: C0LifecycleD1, fusionIdHmac: string) {
  return db.prepare(`SELECT lifecycle_revision AS lifecycleRevision, state,
      pending_command_id AS pendingCommandId, pending_revision AS pendingRevision,
      pending_payload_sha256 AS pendingPayloadSha256
    FROM c0_lifecycle_authority WHERE fusion_id_hmac = ?1 LIMIT 1`)
    .bind(fusionIdHmac).first<{
      lifecycleRevision: string; state: string; pendingCommandId: string | null;
      pendingRevision: string | null; pendingPayloadSha256: string | null;
    }>();
}

export async function beginC0LifecycleChange(db: C0LifecycleD1, input: {
  fusionIdHmac: string; commandId: string; expectedRevision: string;
  payloadSha256: string; initialize?: boolean; now?: number;
}): Promise<C0LifecycleChangeResult> {
  if (!validBase(input) || !REVISION.test(input.expectedRevision)
      || (input.initialize === true && input.expectedRevision !== "0")) {
    return { ok: false, code: "INVALID_COMMAND" };
  }
  const now = Math.trunc(input.now ?? Date.now());
  const revision = nextRevision(input.expectedRevision);
  try {
    const result = await db.batch([
      db.prepare(`UPDATE c0_lifecycle_authority SET state = 'CHANGE_PENDING', pending_command_id = ?1,
          pending_revision = ?2, pending_payload_sha256 = ?3, updated_at = ?4
        WHERE fusion_id_hmac = ?5 AND state = 'READY' AND lifecycle_revision = ?6
          AND NOT EXISTS (SELECT 1 FROM portal_authorization_action_claims p
            WHERE p.fusion_id_hmac = ?5 AND p.state IN ('AUTHORIZED','RECONCILIATION_REQUIRED'))
        RETURNING lifecycle_revision AS currentRevision, pending_revision AS pendingRevision`)
        .bind(input.commandId, revision, input.payloadSha256, now, input.fusionIdHmac, input.expectedRevision),
      db.prepare(`INSERT INTO c0_lifecycle_authority
        (fusion_id_hmac, lifecycle_revision, state, pending_command_id, pending_revision, pending_payload_sha256, updated_at)
        SELECT ?1, '0', 'CHANGE_PENDING', ?2, ?3, ?4, ?5
        WHERE ?6 = 1 AND NOT EXISTS (SELECT 1 FROM c0_lifecycle_authority WHERE fusion_id_hmac = ?1)
          AND NOT EXISTS (SELECT 1 FROM better_auth_identity_mapping WHERE fusion_id_hmac = ?1)
        ON CONFLICT(fusion_id_hmac) DO NOTHING
        RETURNING lifecycle_revision AS currentRevision, pending_revision AS pendingRevision`)
        .bind(input.fusionIdHmac, input.commandId, revision, input.payloadSha256, now, input.initialize ? 1 : 0),
      db.prepare(`INSERT INTO c0_lifecycle_revision_events
        (event_id, command_id, fusion_id_hmac, lifecycle_revision, phase, payload_sha256, created_at)
        SELECT ?1, ?2, fusion_id_hmac, pending_revision, 'PENDING', pending_payload_sha256, ?3
          FROM c0_lifecycle_authority
         WHERE fusion_id_hmac = ?4 AND state = 'CHANGE_PENDING'
           AND pending_command_id = ?2 AND pending_revision = ?5 AND pending_payload_sha256 = ?6
        ON CONFLICT(command_id, phase) DO NOTHING`)
        .bind(`${input.commandId}:PENDING`, input.commandId, now, input.fusionIdHmac, revision, input.payloadSha256),
      db.prepare(`SELECT state FROM c0_lifecycle_authority WHERE fusion_id_hmac = ?1`)
        .bind(input.fusionIdHmac),
    ]);
    const changed = (result[0]?.results?.[0] || result[1]?.results?.[0]) as { currentRevision: string; pendingRevision: string } | undefined;
    const existing = await readChangeState(db, input.fusionIdHmac);
    if (existing?.state === "CHANGE_PENDING" && existing.pendingCommandId === input.commandId
        && existing.pendingRevision === revision && existing.pendingPayloadSha256 === input.payloadSha256) {
      return { ok: true, code: changed ? "CHANGE_PENDING" : "CHANGE_PENDING_REUSED", lifecycleRevision: revision };
    }
    if (existing?.state === "READY" && existing.lifecycleRevision === revision) {
      const committed = await db.prepare(`SELECT 1 AS found FROM c0_lifecycle_revision_events
        WHERE command_id = ?1 AND phase = 'COMMITTED' AND fusion_id_hmac = ?2 AND lifecycle_revision = ?3 AND payload_sha256 = ?4`)
        .bind(input.commandId, input.fusionIdHmac, revision, input.payloadSha256).first();
      if (committed) return { ok: true, code: "CHANGE_ALREADY_COMMITTED", lifecycleRevision: revision };
    }
    if (existing?.state === "READY" && existing.lifecycleRevision === input.expectedRevision) {
      const action = await db.prepare(`SELECT action_id FROM portal_authorization_action_claims
        WHERE fusion_id_hmac = ?1 AND state IN ('AUTHORIZED','RECONCILIATION_REQUIRED') LIMIT 1`)
        .bind(input.fusionIdHmac).first();
      if (action) return { ok: false, code: "AUTHORIZATION_ACTION_IN_PROGRESS" };
    }
    return { ok: false, code: existing?.state === "CHANGE_PENDING" || existing?.state === "RECONCILIATION_REQUIRED"
      ? "CHANGE_RECONCILIATION_REQUIRED" : "STALE_AUTHORITY_REVISION" };
  } catch {
    return { ok: false, code: "AUTHORITY_JOURNAL_UNAVAILABLE" };
  }
}

const ACTIONS = new Set(["ACCOUNT_PROVISION", "EOI_PART_2", "EOI_PART_3", "EOI_PART_4", "PASSWORD_SETUP_DISPATCH", "PASSWORD_SETUP_REDEEM", "PORTAL_READ", "SESSION_CREATE"]);

export async function beginPortalAuthorizationAction(db: C0LifecycleD1, input: {
  actionId: string; fusionIdHmac: string; lifecycleRevision: string; generation: number;
  operation: string; payloadSha256: string; now?: number;
}): Promise<C0LifecycleChangeResult> {
  if (!COMMAND.test(text(input.actionId)) || !DIGEST.test(text(input.fusionIdHmac))
      || !REVISION.test(text(input.lifecycleRevision)) || !Number.isSafeInteger(input.generation) || input.generation < 1
      || !ACTIONS.has(text(input.operation)) || !DIGEST.test(text(input.payloadSha256))) {
    return { ok: false, code: "INVALID_COMMAND" };
  }
  const now = Math.trunc(input.now ?? Date.now());
  try {
    await db.batch([
      db.prepare(`INSERT INTO portal_authorization_action_claims
        (action_id, fusion_id_hmac, lifecycle_revision, generation, operation, payload_sha256, state, created_at, updated_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'AUTHORIZED', ?7, ?7
        WHERE EXISTS (SELECT 1 FROM c0_lifecycle_authority a
          JOIN portal_c0_lifecycle_heads h USING(fusion_id_hmac)
          WHERE a.fusion_id_hmac = ?2 AND a.state = 'READY' AND a.lifecycle_revision = ?3
            AND h.lifecycle_revision = ?3 AND h.generation = ?4
            AND h.lifecycle_state = 'CURRENT' AND h.eligibility_state = 'ELIGIBLE'
            AND h.restriction_state = 'CLEAR' AND h.provisioning_complete = 1
            AND ((?5 = 'ACCOUNT_PROVISION' AND NOT EXISTS (
                    SELECT 1 FROM better_auth_identity_mapping m WHERE m.fusion_id_hmac = h.fusion_id_hmac))
              OR (?5 IN ('PASSWORD_SETUP_DISPATCH','PASSWORD_SETUP_REDEEM') AND EXISTS (
                    SELECT 1 FROM better_auth_identity_mapping m
                    JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
                    WHERE m.fusion_id_hmac = h.fusion_id_hmac AND m.status = 'ACTIVE'
                      AND m.c0_revision = ?3 AND m.generation = ?4
                      AND s.status = 'ACTIVE' AND s.c0_revision = ?3 AND s.generation = ?4))
              OR (?5 NOT IN ('ACCOUNT_PROVISION','PASSWORD_SETUP_DISPATCH','PASSWORD_SETUP_REDEEM') AND EXISTS (
                    SELECT 1 FROM better_auth_identity_mapping m
                    JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
                    JOIN user u ON u.id = m.better_auth_user_id
                    WHERE m.fusion_id_hmac = h.fusion_id_hmac AND m.status = 'ACTIVE'
                      AND m.c0_revision = ?3 AND m.generation = ?4
                      AND s.status = 'ACTIVE' AND s.c0_revision = ?3 AND s.generation = ?4
                      AND u.emailVerified = 1))))
          AND NOT EXISTS (SELECT 1 FROM portal_authorization_action_claims p
            WHERE p.fusion_id_hmac = ?2 AND p.state IN ('AUTHORIZED','RECONCILIATION_REQUIRED'))
        ON CONFLICT(action_id) DO NOTHING`)
        .bind(input.actionId, input.fusionIdHmac, input.lifecycleRevision, input.generation,
          input.operation, input.payloadSha256, now),
    ]);
    const row = await db.prepare(`SELECT fusion_id_hmac AS fusionIdHmac, lifecycle_revision AS lifecycleRevision,
        generation, operation, payload_sha256 AS payloadSha256, state
      FROM portal_authorization_action_claims WHERE action_id = ?1 LIMIT 1`)
      .bind(input.actionId).first<Record<string, unknown>>();
    const exact = row?.fusionIdHmac === input.fusionIdHmac && row?.lifecycleRevision === input.lifecycleRevision
      && Number(row.generation) === input.generation && row.operation === input.operation && row.payloadSha256 === input.payloadSha256;
    if (!exact) return { ok: false, code: "AUTHORIZATION_ACTION_CONFLICT" };
    if (row.state === "COMPLETED") return { ok: true, code: "ACTION_ALREADY_COMPLETED" };
    if (row.state === "RECONCILIATION_REQUIRED") return { ok: false, code: "AUTHORIZATION_ACTION_RECONCILIATION_REQUIRED" };
    return { ok: true, code: "ACTION_AUTHORIZED" };
  } catch {
    return { ok: false, code: "AUTHORIZATION_JOURNAL_UNAVAILABLE" };
  }
}

export async function completePortalAuthorizationAction(db: C0LifecycleD1, input: { actionId: string; payloadSha256: string; now?: number }): Promise<C0LifecycleChangeResult> {
  if (!COMMAND.test(text(input.actionId)) || !DIGEST.test(text(input.payloadSha256))) return { ok: false, code: "INVALID_COMMAND" };
  try {
    const now = Math.trunc(input.now ?? Date.now());
    await db.prepare(`UPDATE portal_authorization_action_claims SET state = 'COMPLETED', updated_at = ?1
      WHERE action_id = ?2 AND payload_sha256 = ?3 AND state = 'AUTHORIZED'`).bind(now, input.actionId, input.payloadSha256).run();
    const row = await db.prepare(`SELECT state, payload_sha256 AS payloadSha256 FROM portal_authorization_action_claims WHERE action_id = ?1`)
      .bind(input.actionId).first<Record<string, unknown>>();
    return row?.payloadSha256 === input.payloadSha256 && row.state === "COMPLETED"
      ? { ok: true, code: "ACTION_COMPLETED" } : { ok: false, code: "AUTHORIZATION_ACTION_STATE_CONFLICT" };
  } catch { return { ok: false, code: "AUTHORIZATION_JOURNAL_UNAVAILABLE" }; }
}

export async function markPortalAuthorizationActionForReconciliation(db: C0LifecycleD1, input: { actionId: string; payloadSha256: string; now?: number }): Promise<C0LifecycleChangeResult> {
  if (!COMMAND.test(text(input.actionId)) || !DIGEST.test(text(input.payloadSha256))) return { ok: false, code: "INVALID_COMMAND" };
  try {
    const now = Math.trunc(input.now ?? Date.now());
    await db.prepare(`UPDATE portal_authorization_action_claims SET state = 'RECONCILIATION_REQUIRED', updated_at = ?1
      WHERE action_id = ?2 AND payload_sha256 = ?3 AND state = 'AUTHORIZED'`).bind(now, input.actionId, input.payloadSha256).run();
    const row = await db.prepare(`SELECT state, payload_sha256 AS payloadSha256 FROM portal_authorization_action_claims WHERE action_id = ?1`)
      .bind(input.actionId).first<Record<string, unknown>>();
    return row?.payloadSha256 === input.payloadSha256 && row.state === "RECONCILIATION_REQUIRED"
      ? { ok: true, code: "RECONCILIATION_REQUIRED" } : { ok: false, code: "AUTHORIZATION_ACTION_STATE_CONFLICT" };
  } catch { return { ok: false, code: "AUTHORIZATION_JOURNAL_UNAVAILABLE" }; }
}

export async function commitC0LifecycleChange(db: C0LifecycleD1, input: {
  commandId: string; payloadSha256: string; snapshot: C0LifecycleSnapshot; now?: number;
}): Promise<C0LifecycleChangeResult> {
  const revision = text(input.snapshot?.lifecycleRevision);
  if (!validBase({ fusionIdHmac: text(input.snapshot?.fusionIdHmac), commandId: input.commandId, payloadSha256: input.payloadSha256 })
      || !COMMAND.test(input.commandId) || !validSnapshot(input.snapshot, revision)) {
    return { ok: false, code: "INVALID_COMMAND" };
  }
  const snapshot = input.snapshot;
  const now = Math.trunc(input.now ?? Date.now());
  try {
    const results = await db.batch([
      db.prepare(`INSERT INTO portal_c0_lifecycle_heads
        (fusion_id_hmac, wix_member_id_hmac, contact_id_hmac, provisioning_intent_id_hmac, event_id_hmac,
         lifecycle_revision, generation, lifecycle_state, eligibility_state, restriction_state,
         provisioning_complete, updated_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
          FROM c0_lifecycle_authority
         WHERE fusion_id_hmac = ?1 AND state = 'CHANGE_PENDING'
           AND pending_command_id = ?13 AND pending_revision = ?6 AND pending_payload_sha256 = ?14
        ON CONFLICT(fusion_id_hmac) DO UPDATE SET
          wix_member_id_hmac = excluded.wix_member_id_hmac, contact_id_hmac = excluded.contact_id_hmac,
          provisioning_intent_id_hmac = excluded.provisioning_intent_id_hmac, event_id_hmac = excluded.event_id_hmac,
          lifecycle_revision = excluded.lifecycle_revision, generation = excluded.generation,
          lifecycle_state = excluded.lifecycle_state, eligibility_state = excluded.eligibility_state,
          restriction_state = excluded.restriction_state, provisioning_complete = excluded.provisioning_complete,
          updated_at = excluded.updated_at
        WHERE EXISTS (SELECT 1 FROM c0_lifecycle_authority a WHERE a.fusion_id_hmac = excluded.fusion_id_hmac
          AND a.state = 'CHANGE_PENDING' AND a.pending_command_id = ?13
          AND a.pending_revision = ?6 AND a.pending_payload_sha256 = ?14)`)
        .bind(snapshot.fusionIdHmac, snapshot.wixMemberIdHmac, snapshot.contactIdHmac, snapshot.provisioningIntentIdHmac,
          snapshot.eventIdHmac, revision, snapshot.generation, snapshot.lifecycleState, snapshot.eligibilityState,
          snapshot.restrictionState, snapshot.provisioningComplete ? 1 : 0, now, input.commandId, input.payloadSha256),
      db.prepare(`UPDATE better_auth_identity_mapping SET status = 'REVOKED', updated_at = ?1
        WHERE fusion_id_hmac = ?2 AND status = 'ACTIVE'
          AND (wix_member_id_hmac <> ?3 OR contact_id_hmac <> ?4
            OR provisioning_intent_id_hmac <> ?5 OR c0_event_id_hmac <> ?6)`)
        .bind(now, snapshot.fusionIdHmac, snapshot.wixMemberIdHmac, snapshot.contactIdHmac,
          snapshot.provisioningIntentIdHmac, snapshot.eventIdHmac),
      db.prepare(`UPDATE portal_account_status SET status = 'REVOKED', updated_at = ?1
        WHERE better_auth_user_id IN (SELECT better_auth_user_id FROM better_auth_identity_mapping
          WHERE fusion_id_hmac = ?2 AND status = 'REVOKED') AND status = 'ACTIVE'`)
        .bind(now, snapshot.fusionIdHmac),
      db.prepare(`UPDATE better_auth_identity_mapping SET c0_revision = ?1, generation = ?2,
          status = CASE WHEN ?3 = 'CURRENT' AND ?4 = 'ELIGIBLE' AND ?5 = 'CLEAR' AND ?6 = 1 THEN 'ACTIVE' ELSE 'REVOKED' END,
          updated_at = ?7
        WHERE fusion_id_hmac = ?8 AND wix_member_id_hmac = ?9 AND contact_id_hmac = ?10
          AND provisioning_intent_id_hmac = ?11 AND c0_event_id_hmac = ?12`)
        .bind(revision, snapshot.generation, snapshot.lifecycleState, snapshot.eligibilityState,
          snapshot.restrictionState, snapshot.provisioningComplete ? 1 : 0, now, snapshot.fusionIdHmac,
          snapshot.wixMemberIdHmac, snapshot.contactIdHmac, snapshot.provisioningIntentIdHmac, snapshot.eventIdHmac),
      db.prepare(`UPDATE portal_account_status SET c0_revision = ?1, generation = ?2,
          status = CASE WHEN ?3 = 'CURRENT' AND ?4 = 'ELIGIBLE' AND ?5 = 'CLEAR' AND ?6 = 1 THEN 'ACTIVE' ELSE 'REVOKED' END,
          updated_at = ?7
        WHERE better_auth_user_id IN (SELECT better_auth_user_id FROM better_auth_identity_mapping
          WHERE fusion_id_hmac = ?8 AND wix_member_id_hmac = ?9 AND contact_id_hmac = ?10
            AND provisioning_intent_id_hmac = ?11 AND c0_event_id_hmac = ?12)`)
        .bind(revision, snapshot.generation, snapshot.lifecycleState, snapshot.eligibilityState,
          snapshot.restrictionState, snapshot.provisioningComplete ? 1 : 0, now, snapshot.fusionIdHmac,
          snapshot.wixMemberIdHmac, snapshot.contactIdHmac, snapshot.provisioningIntentIdHmac, snapshot.eventIdHmac),
      db.prepare(`UPDATE c0_lifecycle_authority SET lifecycle_revision = ?1, state = 'READY',
          pending_command_id = NULL, pending_revision = NULL, pending_payload_sha256 = NULL, updated_at = ?2
        WHERE fusion_id_hmac = ?3 AND state = 'CHANGE_PENDING' AND pending_command_id = ?4
          AND pending_revision = ?1 AND pending_payload_sha256 = ?5
          AND EXISTS (SELECT 1 FROM portal_c0_lifecycle_heads h WHERE h.fusion_id_hmac = ?3
          AND h.lifecycle_revision = ?1 AND h.wix_member_id_hmac = ?6 AND h.contact_id_hmac = ?7
          AND h.provisioning_intent_id_hmac = ?8 AND h.event_id_hmac = ?9 AND h.generation = ?10
            AND h.lifecycle_state = ?11 AND h.eligibility_state = ?12 AND h.restriction_state = ?13
            AND h.provisioning_complete = ?14)`)
        .bind(revision, now, snapshot.fusionIdHmac, input.commandId, input.payloadSha256,
          snapshot.wixMemberIdHmac, snapshot.contactIdHmac, snapshot.provisioningIntentIdHmac, snapshot.eventIdHmac,
          snapshot.generation, snapshot.lifecycleState, snapshot.eligibilityState, snapshot.restrictionState,
          snapshot.provisioningComplete ? 1 : 0),
      db.prepare(`INSERT INTO c0_lifecycle_revision_events
        (event_id, command_id, fusion_id_hmac, lifecycle_revision, phase, payload_sha256, created_at)
        SELECT ?1, ?2, fusion_id_hmac, lifecycle_revision, 'COMMITTED', ?3, ?4
          FROM c0_lifecycle_authority WHERE fusion_id_hmac = ?5 AND state = 'READY'
            AND lifecycle_revision = ?6
        ON CONFLICT(command_id, phase) DO NOTHING`)
        .bind(`${input.commandId}:COMMITTED`, input.commandId, input.payloadSha256, now, snapshot.fusionIdHmac, revision),
      db.prepare(`SELECT h.lifecycle_revision AS lifecycleRevision, h.wix_member_id_hmac AS wixMemberIdHmac,
          h.contact_id_hmac AS contactIdHmac, h.provisioning_intent_id_hmac AS provisioningIntentIdHmac,
          h.event_id_hmac AS eventIdHmac, h.lifecycle_state AS lifecycleState,
          h.eligibility_state AS eligibilityState, h.restriction_state AS restrictionState,
          h.provisioning_complete AS provisioningComplete
        FROM portal_c0_lifecycle_heads h JOIN c0_lifecycle_authority a USING(fusion_id_hmac)
        WHERE h.fusion_id_hmac = ?1 AND a.state = 'READY' AND a.lifecycle_revision = ?2`)
        .bind(snapshot.fusionIdHmac, revision),
    ]);
    const proof = results[7]?.results?.[0] as Record<string, unknown> | undefined;
    const exact = proof
      && proof.lifecycleRevision === revision
      && proof.wixMemberIdHmac === snapshot.wixMemberIdHmac
      && proof.contactIdHmac === snapshot.contactIdHmac
      && proof.provisioningIntentIdHmac === snapshot.provisioningIntentIdHmac
      && proof.eventIdHmac === snapshot.eventIdHmac
      && proof.lifecycleState === snapshot.lifecycleState
      && proof.eligibilityState === snapshot.eligibilityState
      && proof.restrictionState === snapshot.restrictionState
      && Number(proof.provisioningComplete) === (snapshot.provisioningComplete ? 1 : 0);
    if (exact) return { ok: true, code: "CHANGE_COMMITTED", lifecycleRevision: revision };
    const existing = await db.prepare(`SELECT 1 AS found FROM c0_lifecycle_revision_events
      WHERE command_id = ?1 AND phase = 'COMMITTED' AND fusion_id_hmac = ?2
        AND lifecycle_revision = ?3 AND payload_sha256 = ?4`)
      .bind(input.commandId, snapshot.fusionIdHmac, revision, input.payloadSha256).first();
    return existing ? { ok: true, code: "CHANGE_COMMITTED", lifecycleRevision: revision }
      : { ok: false, code: "AUTHORITY_READBACK_REQUIRED" };
  } catch {
    return { ok: false, code: "AUTHORITY_JOURNAL_UNAVAILABLE" };
  }
}

export async function markC0LifecycleChangeForReconciliation(db: C0LifecycleD1, input: {
  fusionIdHmac: string; commandId: string; payloadSha256: string; now?: number;
}): Promise<C0LifecycleChangeResult> {
  if (!validBase(input)) return { ok: false, code: "INVALID_COMMAND" };
  const now = Math.trunc(input.now ?? Date.now());
  try {
    const result = await db.batch([
      db.prepare(`UPDATE c0_lifecycle_authority SET state = 'RECONCILIATION_REQUIRED', updated_at = ?1
        WHERE fusion_id_hmac = ?2 AND state = 'CHANGE_PENDING'
          AND pending_command_id = ?3 AND pending_payload_sha256 = ?4`)
        .bind(now, input.fusionIdHmac, input.commandId, input.payloadSha256),
      db.prepare(`INSERT INTO c0_lifecycle_revision_events
        (event_id, command_id, fusion_id_hmac, lifecycle_revision, phase, payload_sha256, created_at)
        SELECT ?1, pending_command_id, fusion_id_hmac, pending_revision,
          'RECONCILIATION_REQUIRED', pending_payload_sha256, ?2
          FROM c0_lifecycle_authority WHERE fusion_id_hmac = ?3
            AND state = 'RECONCILIATION_REQUIRED' AND pending_command_id = ?4
        ON CONFLICT(command_id, phase) DO NOTHING`)
        .bind(`${input.commandId}:RECONCILIATION_REQUIRED`, now, input.fusionIdHmac, input.commandId),
      db.prepare(`SELECT state FROM c0_lifecycle_authority WHERE fusion_id_hmac = ?1 AND pending_command_id = ?2`)
        .bind(input.fusionIdHmac, input.commandId),
    ]);
    const state = text(result[2]?.results?.[0]?.state);
    return state === "RECONCILIATION_REQUIRED"
      ? { ok: true, code: "RECONCILIATION_REQUIRED" }
      : { ok: false, code: "AUTHORITY_STATE_CONFLICT" };
  } catch {
    return { ok: false, code: "AUTHORITY_JOURNAL_UNAVAILABLE" };
  }
}

export async function readC0LifecycleAuthority(db: C0LifecycleD1, fusionIdHmac: string) {
  if (!DIGEST.test(fusionIdHmac)) return null;
  return db.prepare(`SELECT a.fusion_id_hmac AS fusionIdHmac, a.lifecycle_revision AS lifecycleRevision, a.state,
      h.wix_member_id_hmac AS wixMemberIdHmac, h.contact_id_hmac AS contactIdHmac,
      h.provisioning_intent_id_hmac AS provisioningIntentIdHmac, h.event_id_hmac AS eventIdHmac,
      h.generation, h.lifecycle_state AS lifecycleState,
      h.eligibility_state AS eligibilityState, h.restriction_state AS restrictionState,
      h.provisioning_complete AS provisioningComplete
    FROM c0_lifecycle_authority a LEFT JOIN portal_c0_lifecycle_heads h USING(fusion_id_hmac)
    WHERE a.fusion_id_hmac = ?1 LIMIT 1`).bind(fusionIdHmac).first();
}

/**
 * Mirrors an already-authoritative C0 snapshot for one existing, already-active
 * Better Auth mapping. It never creates an account, credential, or session and
 * never invents a C0 event/revision. Only an empty D1 C0 journal may be seeded;
 * conflicting or partial state is left untouched for explicit reconciliation.
 */
export async function bootstrapExistingC0LifecycleProjection(db: C0LifecycleD1, input: ExistingC0BootstrapProjection, now = Date.now()) {
  const snapshot: C0LifecycleSnapshot = input;
  if (!text(input.betterAuthUserId) || !text(input.fusionId) || !text(input.wixMemberId)
      || !text(input.contactId) || !text(input.provisioningIntentId) || !text(input.eventId)
      || !validSnapshot(snapshot, text(snapshot.lifecycleRevision)) || !hasPortalCapability(snapshot)) {
    return { ok: false, code: "BOOTSTRAP_SNAPSHOT_INVALID" };
  }
  const at = Math.trunc(now);
  try {
    await db.batch([
      db.prepare(`INSERT INTO c0_lifecycle_authority
        (fusion_id_hmac, lifecycle_revision, state, pending_command_id, pending_revision, pending_payload_sha256, updated_at)
        SELECT ?1, ?2, 'READY', NULL, NULL, NULL, ?3
         WHERE EXISTS (SELECT 1 FROM user u
           JOIN better_auth_identity_mapping m ON m.better_auth_user_id = u.id
           JOIN portal_account_status s ON s.better_auth_user_id = u.id
           WHERE u.id = ?4 AND u.emailVerified = 1 AND m.status = 'ACTIVE' AND s.status = 'ACTIVE'
             AND m.fusion_id = ?5 AND m.wix_member_id = ?6
             AND (m.contact_id IS NULL OR m.contact_id = '' OR m.contact_id = ?7)
             AND (m.provisioning_intent_id IS NULL OR m.provisioning_intent_id = '' OR m.provisioning_intent_id = ?8)
             AND (m.c0_event_id IS NULL OR m.c0_event_id = '' OR m.c0_event_id = ?9)
             AND (m.c0_revision IS NULL OR m.c0_revision = ?2)
             AND (m.fusion_id_hmac IS NULL OR m.fusion_id_hmac = ?1)
             AND (m.wix_member_id_hmac IS NULL OR m.wix_member_id_hmac = ?10)
             AND (m.contact_id_hmac IS NULL OR m.contact_id_hmac = ?11)
             AND (m.provisioning_intent_id_hmac IS NULL OR m.provisioning_intent_id_hmac = ?12)
             AND (m.c0_event_id_hmac IS NULL OR m.c0_event_id_hmac = ?13)
             AND (SELECT COUNT(*) FROM better_auth_identity_mapping WHERE fusion_id = ?5) = 1
             AND (SELECT COUNT(*) FROM better_auth_identity_mapping WHERE wix_member_id = ?6) = 1)
           AND NOT EXISTS (SELECT 1 FROM c0_lifecycle_authority WHERE fusion_id_hmac = ?1)
           AND NOT EXISTS (SELECT 1 FROM portal_c0_lifecycle_heads WHERE fusion_id_hmac = ?1)
           AND NOT EXISTS (SELECT 1 FROM portal_authorization_action_claims
             WHERE fusion_id_hmac = ?1 AND state IN ('AUTHORIZED','RECONCILIATION_REQUIRED'))
        ON CONFLICT(fusion_id_hmac) DO NOTHING`)
        .bind(input.fusionIdHmac, input.lifecycleRevision, at, input.betterAuthUserId, input.fusionId,
          input.wixMemberId, input.contactId, input.provisioningIntentId, input.eventId,
          input.wixMemberIdHmac, input.contactIdHmac, input.provisioningIntentIdHmac, input.eventIdHmac),
      db.prepare(`INSERT INTO portal_c0_lifecycle_heads
        (fusion_id_hmac, wix_member_id_hmac, contact_id_hmac, provisioning_intent_id_hmac, event_id_hmac,
         lifecycle_revision, generation, lifecycle_state, eligibility_state, restriction_state,
         provisioning_complete, updated_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11
         WHERE EXISTS (SELECT 1 FROM c0_lifecycle_authority a
           WHERE a.fusion_id_hmac = ?1 AND a.state = 'READY' AND a.lifecycle_revision = ?6)
           AND EXISTS (SELECT 1 FROM user u
             JOIN better_auth_identity_mapping m ON m.better_auth_user_id = u.id
             JOIN portal_account_status s ON s.better_auth_user_id = u.id
             WHERE u.id = ?12 AND u.emailVerified = 1 AND m.status = 'ACTIVE' AND s.status = 'ACTIVE'
               AND m.fusion_id = ?13 AND m.wix_member_id = ?14
               AND (SELECT COUNT(*) FROM better_auth_identity_mapping WHERE fusion_id = ?13) = 1
               AND (SELECT COUNT(*) FROM better_auth_identity_mapping WHERE wix_member_id = ?14) = 1)
           AND NOT EXISTS (SELECT 1 FROM portal_authorization_action_claims
             WHERE fusion_id_hmac = ?1 AND state IN ('AUTHORIZED','RECONCILIATION_REQUIRED'))
        ON CONFLICT(fusion_id_hmac) DO NOTHING`)
        .bind(input.fusionIdHmac, input.wixMemberIdHmac, input.contactIdHmac, input.provisioningIntentIdHmac,
          input.eventIdHmac, input.lifecycleRevision, input.generation, input.lifecycleState,
          input.eligibilityState, input.restrictionState, at, input.betterAuthUserId, input.fusionId, input.wixMemberId),
      db.prepare(`UPDATE better_auth_identity_mapping SET
          contact_id = COALESCE(NULLIF(contact_id, ''), ?1),
          provisioning_intent_id = COALESCE(NULLIF(provisioning_intent_id, ''), ?2),
          c0_event_id = COALESCE(NULLIF(c0_event_id, ''), ?3),
          c0_revision = ?4, fusion_id_hmac = ?5, wix_member_id_hmac = ?6,
          contact_id_hmac = ?7, provisioning_intent_id_hmac = ?8, c0_event_id_hmac = ?9,
          generation = ?10, updated_at = ?11
        WHERE better_auth_user_id = ?12 AND fusion_id = ?13 AND wix_member_id = ?14 AND status = 'ACTIVE'
          AND (contact_id IS NULL OR contact_id = '' OR contact_id = ?1)
          AND (provisioning_intent_id IS NULL OR provisioning_intent_id = '' OR provisioning_intent_id = ?2)
          AND (c0_event_id IS NULL OR c0_event_id = '' OR c0_event_id = ?3)
          AND (c0_revision IS NULL OR c0_revision = ?4)
          AND (fusion_id_hmac IS NULL OR fusion_id_hmac = ?5)
          AND (wix_member_id_hmac IS NULL OR wix_member_id_hmac = ?6)
          AND (contact_id_hmac IS NULL OR contact_id_hmac = ?7)
          AND (provisioning_intent_id_hmac IS NULL OR provisioning_intent_id_hmac = ?8)
          AND (c0_event_id_hmac IS NULL OR c0_event_id_hmac = ?9)
          AND EXISTS (SELECT 1 FROM c0_lifecycle_authority a JOIN portal_c0_lifecycle_heads h USING(fusion_id_hmac)
            WHERE a.fusion_id_hmac = ?5 AND a.state = 'READY' AND a.lifecycle_revision = ?4
              AND h.lifecycle_revision = ?4 AND h.wix_member_id_hmac = ?6 AND h.contact_id_hmac = ?7
              AND h.provisioning_intent_id_hmac = ?8 AND h.event_id_hmac = ?9
              AND h.generation = ?10 AND h.lifecycle_state = 'CURRENT' AND h.eligibility_state = 'ELIGIBLE'
              AND h.restriction_state = 'CLEAR' AND h.provisioning_complete = 1)
          AND NOT EXISTS (SELECT 1 FROM portal_authorization_action_claims
            WHERE fusion_id_hmac = ?5 AND state IN ('AUTHORIZED','RECONCILIATION_REQUIRED'))`)
        .bind(input.contactId, input.provisioningIntentId, input.eventId, input.lifecycleRevision,
          input.fusionIdHmac, input.wixMemberIdHmac, input.contactIdHmac, input.provisioningIntentIdHmac,
          input.eventIdHmac, input.generation, at, input.betterAuthUserId, input.fusionId, input.wixMemberId),
      db.prepare(`UPDATE portal_account_status SET c0_revision = ?1, generation = ?2, updated_at = ?3
        WHERE better_auth_user_id = ?4 AND status = 'ACTIVE'
          AND (c0_revision IS NULL OR c0_revision = ?1)
          AND EXISTS (SELECT 1 FROM better_auth_identity_mapping m
            JOIN c0_lifecycle_authority a ON a.fusion_id_hmac = m.fusion_id_hmac
            JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = a.fusion_id_hmac
            WHERE m.better_auth_user_id = ?4 AND m.fusion_id_hmac = ?5 AND m.wix_member_id = ?6
              AND m.c0_revision = ?1 AND m.generation = ?2 AND a.state = 'READY'
              AND a.lifecycle_revision = ?1 AND h.lifecycle_revision = ?1 AND h.generation = ?2
              AND h.lifecycle_state = 'CURRENT' AND h.eligibility_state = 'ELIGIBLE'
              AND h.restriction_state = 'CLEAR' AND h.provisioning_complete = 1)`)
        .bind(input.lifecycleRevision, input.generation, at, input.betterAuthUserId,
          input.fusionIdHmac, input.wixMemberId),
    ]);
    const authority = await readC0LifecycleAuthority(db, input.fusionIdHmac) as D1Row | undefined;
    const mapping = await db.prepare(`SELECT better_auth_user_id AS betterAuthUserId,
        fusion_id AS fusionId, wix_member_id AS wixMemberId, contact_id AS contactId,
        provisioning_intent_id AS provisioningIntentId, c0_event_id AS eventId,
        c0_revision AS lifecycleRevision, generation, status
      FROM better_auth_identity_mapping WHERE better_auth_user_id = ?1 AND status = 'ACTIVE' LIMIT 2`)
      .bind(input.betterAuthUserId).first<Record<string, unknown>>();
    const status = await db.prepare(`SELECT status, c0_revision AS lifecycleRevision, generation
      FROM portal_account_status WHERE better_auth_user_id = ?1 LIMIT 2`).bind(input.betterAuthUserId).first<Record<string, unknown>>();
    const exact = authority?.state === "READY" && authority.lifecycleRevision === input.lifecycleRevision
      && authority.wixMemberIdHmac === input.wixMemberIdHmac && authority.contactIdHmac === input.contactIdHmac
      && authority.provisioningIntentIdHmac === input.provisioningIntentIdHmac && authority.eventIdHmac === input.eventIdHmac
      && authority.lifecycleState === input.lifecycleState && authority.eligibilityState === input.eligibilityState
      && authority.restrictionState === input.restrictionState && Boolean(authority.provisioningComplete)
      && Number(authority.generation) === input.generation
      && mapping?.betterAuthUserId === input.betterAuthUserId && mapping.fusionId === input.fusionId
      && mapping.wixMemberId === input.wixMemberId && mapping.contactId === input.contactId
      && mapping.provisioningIntentId === input.provisioningIntentId && mapping.eventId === input.eventId
      && mapping.lifecycleRevision === input.lifecycleRevision && Number(mapping.generation) === input.generation
      && status?.status === "ACTIVE" && status.lifecycleRevision === input.lifecycleRevision
      && Number(status.generation) === input.generation;
    return exact ? { ok: true, code: "C0_BOOTSTRAP_PROJECTION_CONFIRMED" }
      : { ok: false, code: "C0_BOOTSTRAP_PROJECTION_RECONCILIATION_REQUIRED" };
  } catch {
    return { ok: false, code: "C0_BOOTSTRAP_PROJECTION_UNAVAILABLE" };
  }
}

export function isPortalEligibleSnapshot(snapshot: Partial<C0LifecycleSnapshot>) {
  return hasPortalCapability(snapshot as C0LifecycleSnapshot);
}
