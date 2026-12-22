import { createHash, randomBytes } from "node:crypto";
import {
  beginPortalAuthorizationAction,
  completePortalAuthorizationAction,
  markPortalAuthorizationActionForReconciliation,
} from "./c0-lifecycle-journal";
import { getEligibilityBinding, verifyCurrentC0Eligibility } from "./c0-eligibility";
import { PASSWORD_SETUP_LINK_LIFETIME_MS } from "./c0-account-provisioning";

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const randomHex = (length: number) => Buffer.from(randomBytes(length)).toString("hex");
const RECOVERY_REQUEST_LIMIT = 100;
const RECOVERY_REQUEST_WINDOW_MS = 10_000;
const REDEMPTION_REQUEST_DOMAIN = "GF-PASSWORD-SETUP-REDEEM-IP-V1";

type Statement = {
  bind(...values: Array<string | number | null>): Statement;
  first<T = Record<string, unknown>>(): Promise<T | undefined>;
  run(): Promise<unknown>;
};
type D1 = { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown[]> };
type SendSetupEmail = (input: { recipient: string; displayName: string; activationUrl: string }) => Promise<"ACCEPTED" | "FAILED_CONFIRMED" | "INDETERMINATE">;

async function reservePathRequest(db: D1, keyDigest: string, now: number) {
  const attemptId = `psr_${randomHex(16)}`;
  try {
    await db.prepare("DELETE FROM password_setup_recovery_attempts WHERE attempted_at <= ?1")
      .bind(now - RECOVERY_REQUEST_WINDOW_MS).run();
    const row = await db.prepare(`INSERT INTO password_setup_recovery_attempts(attempt_id, key_digest, attempted_at)
      SELECT ?1, ?2, ?3
      WHERE (SELECT COUNT(*) FROM password_setup_recovery_attempts
        WHERE key_digest = ?2 AND attempted_at > ?4) < ?5
      RETURNING attempt_id`).bind(attemptId, keyDigest, now, now - RECOVERY_REQUEST_WINDOW_MS, RECOVERY_REQUEST_LIMIT)
      .first<{ attempt_id: string }>();
    return row?.attempt_id === attemptId;
  } catch { return false; }
}

function ipKey(ipAddress: string) {
  return typeof ipAddress === "string" && ipAddress.length <= 64 ? ipAddress : "unavailable";
}

export async function reservePasswordSetupRecoveryRequest(db: D1, ipAddress: string, now = Date.now()) {
  return reservePathRequest(db, sha256(`GF-PASSWORD-SETUP-RECOVERY-IP-V1\n${ipKey(ipAddress)}`), now);
}

export async function reservePasswordSetupRedemptionRequest(db: D1, ipAddress: string, now = Date.now()) {
  return reservePathRequest(db, sha256(`${REDEMPTION_REQUEST_DOMAIN}\n${ipKey(ipAddress)}`), now);
}

export async function requestPasswordSetupReplacement(input: {
  userId: string; email: string; now?: number;
}, deps: {
  db: D1; eligibilitySecret: string; eligibilityUrl: string; baseURL: string; fetchImpl?: typeof fetch;
  sendSetupEmail: SendSetupEmail; schedule: (work: Promise<unknown>) => void;
}): Promise<"NO_ACTION" | "QUEUED" | "RECONCILIATION_REQUIRED"> {
  const now = Math.trunc(input.now ?? Date.now());
  const user = await deps.db.prepare(`SELECT id, email, name, emailVerified FROM user WHERE id = ?1 LIMIT 1`)
    .bind(input.userId).first<{ id: string; email: string; name: string; emailVerified: number }>().catch(() => undefined);
  if (!user || user.email !== input.email || Number(user.emailVerified) === 1) return "NO_ACTION";
  if (await deps.db.prepare("SELECT 1 AS found FROM account WHERE userId = ?1 AND providerId = 'credential' LIMIT 1")
    .bind(user.id).first()) return "NO_ACTION";

  const latest = await deps.db.prepare(`SELECT p.setup_intent_id AS setupIntentId, p.generation, p.state,
      p.expires_at AS expiresAt, p.c0_revision AS lifecycleRevision, p.c0_generation AS c0Generation,
      x.setup_intent_id AS activeIntentId
    FROM password_setup_intents p LEFT JOIN password_setup_active_intents x
      ON x.better_auth_user_id = p.better_auth_user_id
    WHERE p.better_auth_user_id = ?1 ORDER BY p.generation DESC LIMIT 1`)
    .bind(user.id).first<{ setupIntentId: string; generation: number; state: string; expiresAt: number; lifecycleRevision: string; c0Generation: number; activeIntentId?: string }>().catch(() => undefined);
  if (!latest) return "NO_ACTION";
  if (latest.state === "CONSUMED") return "NO_ACTION";
  if (Number(latest.expiresAt) > now && latest.activeIntentId === latest.setupIntentId) return "NO_ACTION";
  if (Number(latest.expiresAt) > now) return "RECONCILIATION_REQUIRED";
  if (!Number.isSafeInteger(Number(latest.generation)) || Number(latest.generation) < 1 || Number(latest.generation) >= Number.MAX_SAFE_INTEGER) {
    return "RECONCILIATION_REQUIRED";
  }

  const binding = await getEligibilityBinding(deps.db as never, user.id).catch(() => undefined);
  if (!binding) return "NO_ACTION";
  const authority = await verifyCurrentC0Eligibility(deps.db as never, binding, deps.eligibilitySecret,
    { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now: () => now }).catch(() => ({ ok: false as const, code: "C0_AUTHORITY_UNAVAILABLE" }));
  if (!authority.ok || authority.response.portalEligible !== true
      || authority.response.lifecycleRevision !== binding.lifecycleRevision
      || authority.response.generation !== binding.generation) return "NO_ACTION";

  const generation = Number(latest.generation) + 1;
  const actionId = `psdispatch_${sha256(`${user.id}\n${binding.lifecycleRevision}\n${generation}`).slice(0, 32)}`;
  const payloadSha256 = sha256(JSON.stringify(["PASSWORD_SETUP_DISPATCH_V1", user.id, binding.lifecycleRevision, generation]));
  const action = await beginPortalAuthorizationAction(deps.db as never, {
    actionId, fusionIdHmac: binding.fusionIdHmac, lifecycleRevision: binding.lifecycleRevision,
    generation: binding.generation, operation: "PASSWORD_SETUP_DISPATCH", payloadSha256, now,
  });
  if (!action.ok || action.code !== "ACTION_AUTHORIZED") return "RECONCILIATION_REQUIRED";

  const token = randomHex(32).replace(/[+/=]/g, "x");
  const tokenHash = sha256(token);
  const setupIntentId = `ps_${randomHex(18)}`;
  try {
    await deps.db.batch([
      deps.db.prepare(`UPDATE password_setup_intents SET state = 'EXPIRED'
        WHERE better_auth_user_id = ?1 AND expires_at <= ?2
          AND state IN ('DISPATCHING','ACCEPTED','INDETERMINATE','FAILED_CONFIRMED','EXPIRED')`)
        .bind(user.id, now),
      deps.db.prepare(`DELETE FROM password_setup_active_intents
        WHERE better_auth_user_id = ?1 AND expires_at <= ?2`).bind(user.id, now),
      deps.db.prepare(`INSERT INTO password_setup_intents
        (setup_intent_id, better_auth_user_id, token_hash, generation, state, created_at, expires_at, c0_revision, c0_generation)
        SELECT ?1, ?2, ?3, ?4, 'DISPATCHING', ?5, ?6, ?7, ?8
        WHERE ?4 = (SELECT COALESCE(MAX(generation), 0) + 1 FROM password_setup_intents WHERE better_auth_user_id = ?2)
          AND EXISTS (SELECT 1 FROM c0_lifecycle_authority a
            JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = a.fusion_id_hmac
            JOIN better_auth_identity_mapping m ON m.fusion_id_hmac = h.fusion_id_hmac
            JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
            WHERE a.fusion_id_hmac = ?9 AND a.state = 'READY' AND a.lifecycle_revision = ?7
              AND h.lifecycle_revision = ?7 AND h.generation = ?8 AND h.lifecycle_state = 'CURRENT'
              AND h.eligibility_state = 'ELIGIBLE' AND h.restriction_state = 'CLEAR' AND h.provisioning_complete = 1
              AND m.better_auth_user_id = ?2 AND m.status = 'ACTIVE' AND m.c0_revision = ?7 AND m.generation = ?8
              AND s.status = 'ACTIVE' AND s.c0_revision = ?7 AND s.generation = ?8)
          AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?2 AND providerId = 'credential')
          AND NOT EXISTS (SELECT 1 FROM password_setup_active_intents WHERE better_auth_user_id = ?2)
        ON CONFLICT DO NOTHING`)
        .bind(setupIntentId, user.id, tokenHash, generation, now, now + PASSWORD_SETUP_LINK_LIFETIME_MS,
          binding.lifecycleRevision, binding.generation, binding.fusionIdHmac),
      deps.db.prepare(`INSERT INTO password_setup_active_intents (better_auth_user_id, setup_intent_id, generation, expires_at)
        SELECT ?1, ?2, ?3, ?4 FROM password_setup_intents p
        WHERE p.setup_intent_id = ?2 AND p.token_hash = ?5 AND p.state = 'DISPATCHING'
        ON CONFLICT(better_auth_user_id) DO NOTHING`)
        .bind(user.id, setupIntentId, generation, now + PASSWORD_SETUP_LINK_LIFETIME_MS, tokenHash),
    ]);
  } catch {
    await markPortalAuthorizationActionForReconciliation(deps.db as never, { actionId, payloadSha256, now });
    return "RECONCILIATION_REQUIRED";
  }

  const owner = await deps.db.prepare(`SELECT x.setup_intent_id AS setupIntentId, x.generation, x.expires_at AS expiresAt,
      p.token_hash AS tokenHash FROM password_setup_active_intents x
    JOIN password_setup_intents p ON p.setup_intent_id = x.setup_intent_id
    WHERE x.better_auth_user_id = ?1 LIMIT 1`).bind(user.id)
    .first<{ setupIntentId: string; generation: number; expiresAt: number; tokenHash: string }>().catch(() => undefined);
  if (!owner || owner.setupIntentId !== setupIntentId || Number(owner.generation) !== generation
      || Number(owner.expiresAt) !== now + PASSWORD_SETUP_LINK_LIFETIME_MS || owner.tokenHash !== tokenHash) {
    return owner && Number(owner.expiresAt) > now ? "NO_ACTION" : "RECONCILIATION_REQUIRED";
  }
  const latestAuthority = await verifyCurrentC0Eligibility(deps.db as never, binding, deps.eligibilitySecret,
    { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now: () => now }).catch(() => ({ ok: false as const, code: "C0_AUTHORITY_UNAVAILABLE" }));
  if (!latestAuthority.ok || latestAuthority.response.portalEligible !== true
      || latestAuthority.response.lifecycleRevision !== binding.lifecycleRevision
      || latestAuthority.response.generation !== binding.generation) {
    await markPortalAuthorizationActionForReconciliation(deps.db as never, { actionId, payloadSha256, now });
    return "RECONCILIATION_REQUIRED";
  }
  const actionCompleted = await completePortalAuthorizationAction(deps.db as never, { actionId, payloadSha256, now });
  if (!actionCompleted.ok) return "RECONCILIATION_REQUIRED";

  const dispatchWork = (async () => {
    const finalAuthority = await verifyCurrentC0Eligibility(deps.db as never, binding, deps.eligibilitySecret,
    { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now: () => Date.now() }).catch(() => ({ ok: false as const, code: "C0_AUTHORITY_UNAVAILABLE" }));
    let dispatch: "ACCEPTED" | "FAILED_CONFIRMED" | "INDETERMINATE";
    if (!finalAuthority.ok || finalAuthority.response.portalEligible !== true
        || finalAuthority.response.lifecycleRevision !== binding.lifecycleRevision
        || finalAuthority.response.generation !== binding.generation) dispatch = "FAILED_CONFIRMED";
    else {
      try {
        dispatch = await deps.sendSetupEmail({ recipient: user.email, displayName: user.name || "", activationUrl:
          `${deps.baseURL.replace(/\/$/, "")}/activate?token=${encodeURIComponent(token)}` });
      } catch { dispatch = "INDETERMINATE"; }
    }
    await deps.db.prepare(`UPDATE password_setup_intents SET state = ?1, dispatch_completed_at = ?2
      WHERE setup_intent_id = ?3 AND token_hash = ?4 AND state = 'DISPATCHING'`)
      .bind(dispatch, Date.now(), setupIntentId, tokenHash).run().catch(() => undefined);
  })();
  try { deps.schedule(dispatchWork); }
  catch {
    await markPortalAuthorizationActionForReconciliation(deps.db as never, { actionId, payloadSha256, now });
    return "RECONCILIATION_REQUIRED";
  }
  return "QUEUED";
}
