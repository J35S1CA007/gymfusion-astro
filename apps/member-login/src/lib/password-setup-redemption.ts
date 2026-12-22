import { createHash, randomBytes } from "node:crypto";
import {
  beginPortalAuthorizationAction,
  completePortalAuthorizationAction,
  markPortalAuthorizationActionForReconciliation,
} from "./c0-lifecycle-journal";
import { getEligibilityBinding, verifyCurrentC0Eligibility } from "./c0-eligibility";
import { PASSWORD_SETUP_ATTEMPTS, PASSWORD_SETUP_ATTEMPT_WINDOW_MS } from "./c0-account-provisioning";

type Statement = {
  bind(...values: Array<string | number | null>): Statement;
  first<T = Record<string, unknown>>(): Promise<T | undefined>;
  run(): Promise<{ meta?: { changes?: number } }>;
};
type D1 = { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown[]> };
type HashPassword = (password: string) => Promise<string>;
type Dependencies = {
  db: D1; eligibilitySecret: string; eligibilityUrl: string; hashPassword: HashPassword; cutoverPaused?: boolean;
  fetchImpl?: typeof fetch; now?: () => number;
};

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const CUTOVER_TESTER_EMAIL = "test-episode-01@gymfusion.com.au";

function eligibilityAllowsRedemption(response: { portalEligible?: boolean; testerRunRequired?: boolean; testerRunActive?: boolean }, cutoverPaused = false, email = "") {
  return response.portalEligible === true
    && (!cutoverPaused || (response.testerRunRequired === true && response.testerRunActive === true
      && email.trim().toLowerCase() === CUTOVER_TESTER_EMAIL));
}

export type PasswordSetupRedemption = { ok: true; code: "PASSWORD_CREATED" | "ALREADY_COMPLETED" }
  | { ok: false; code: "INVALID_OR_EXPIRED" | "RATE_LIMITED" | "AUTHORITY_DENIED" | "RECONCILIATION_REQUIRED" };

async function exactRedeemed(db: D1, userId: string, intentId: string) {
  const [credentials, intent, active, user] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS count FROM account WHERE userId = ?1 AND providerId = 'credential'").bind(userId).first<{ count: number }>(),
    db.prepare("SELECT state FROM password_setup_intents WHERE setup_intent_id = ?1 AND better_auth_user_id = ?2 LIMIT 1").bind(intentId, userId).first<{ state: string }>(),
    db.prepare("SELECT 1 AS active FROM password_setup_active_intents WHERE better_auth_user_id = ?1 AND setup_intent_id = ?2 LIMIT 1").bind(userId, intentId).first<{ active: number }>(),
    db.prepare("SELECT emailVerified FROM user WHERE id = ?1 LIMIT 1").bind(userId).first<{ emailVerified: number }>(),
  ]);
  return Number(credentials?.count) === 1 && intent?.state === "CONSUMED" && !active && Number(user?.emailVerified) === 1;
}

export async function redeemPasswordSetupToken(input: { token: unknown; newPassword: unknown }, deps: Dependencies): Promise<PasswordSetupRedemption> {
  const now = deps.now ?? Date.now;
  const token = typeof input.token === "string" ? input.token : "";
  const password = typeof input.newPassword === "string" ? input.newPassword : "";
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token) || password.length < 8 || password.length > 128) {
    return { ok: false, code: "INVALID_OR_EXPIRED" };
  }
  const tokenHash = sha256(token);
  const row = await deps.db.prepare(`SELECT p.setup_intent_id AS setupIntentId, p.better_auth_user_id AS userId, u.email AS accountEmail,
      p.generation, p.state, p.expires_at AS expiresAt, p.c0_revision AS lifecycleRevision,
      p.c0_generation AS c0Generation, x.setup_intent_id AS activeIntentId
    FROM password_setup_intents p JOIN password_setup_active_intents x
      ON x.better_auth_user_id = p.better_auth_user_id AND x.setup_intent_id = p.setup_intent_id
    JOIN user u ON u.id = p.better_auth_user_id
    WHERE p.token_hash = ?1 LIMIT 2`).bind(tokenHash).first<{
      setupIntentId: string; userId: string; generation: number; state: string; expiresAt: number;
      lifecycleRevision: string; c0Generation: number; activeIntentId: string;
      accountEmail: string;
    }>();
  if (!row || !row.userId || row.activeIntentId !== row.setupIntentId || Number(row.expiresAt) <= now()
      || !["DISPATCHING", "ACCEPTED", "INDETERMINATE"].includes(row.state)
      || !row.lifecycleRevision || Number(row.c0Generation) < 1) return { ok: false, code: "INVALID_OR_EXPIRED" };
  if (deps.cutoverPaused && row.accountEmail?.trim().toLowerCase() !== CUTOVER_TESTER_EMAIL) return { ok: false, code: "AUTHORITY_DENIED" };

  const attemptId = `psa_${Buffer.from(randomBytes(16)).toString("hex")}`;
  let attempt;
  try {
    attempt = await deps.db.prepare(`INSERT INTO password_setup_attempts(attempt_id, setup_intent_id, attempted_at)
      SELECT ?1, ?2, ?3
      WHERE (SELECT COUNT(*) FROM password_setup_attempts
        WHERE setup_intent_id = ?2 AND attempted_at > ?4) < ?5
        AND EXISTS (SELECT 1 FROM password_setup_active_intents x
          JOIN password_setup_intents p ON p.setup_intent_id = x.setup_intent_id
          WHERE x.setup_intent_id = ?2 AND p.token_hash = ?6 AND p.state IN ('DISPATCHING','ACCEPTED','INDETERMINATE')
            AND p.expires_at > ?3)
        AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?7 AND providerId = 'credential')
      RETURNING attempt_id`).bind(attemptId, row.setupIntentId, now(), now() - PASSWORD_SETUP_ATTEMPT_WINDOW_MS,
      PASSWORD_SETUP_ATTEMPTS, tokenHash, row.userId).first<{ attempt_id: string }>();
  } catch { return { ok: false, code: "RECONCILIATION_REQUIRED" }; }
  if (!attempt?.attempt_id) return { ok: false, code: "RATE_LIMITED" };

  const binding = await getEligibilityBinding(deps.db as never, row.userId);
  if (!binding || binding.lifecycleRevision !== row.lifecycleRevision || binding.generation !== Number(row.c0Generation)) {
    return { ok: false, code: "AUTHORITY_DENIED" };
  }
  const authority = await verifyCurrentC0Eligibility(deps.db as never, binding, deps.eligibilitySecret, { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now });
  if (!authority.ok || !eligibilityAllowsRedemption(authority.response, deps.cutoverPaused, row.accountEmail) || authority.response.lifecycleRevision !== row.lifecycleRevision
      || authority.response.generation !== Number(row.c0Generation)) return { ok: false, code: "AUTHORITY_DENIED" };

  const actionId = `psredeem_${tokenHash.slice(0, 40)}`;
  const payloadSha256 = sha256(JSON.stringify(["PASSWORD_SETUP_REDEEM_V1", row.setupIntentId, row.userId, tokenHash, row.lifecycleRevision, row.c0Generation]));
  const action = await beginPortalAuthorizationAction(deps.db as never, {
    actionId, fusionIdHmac: binding.fusionIdHmac, lifecycleRevision: row.lifecycleRevision,
    generation: Number(row.c0Generation), operation: "PASSWORD_SETUP_REDEEM", payloadSha256, now: now(),
  });
  if (!action.ok) return { ok: false, code: "AUTHORITY_DENIED" };
  if (action.code === "ACTION_ALREADY_COMPLETED") {
    return await exactRedeemed(deps.db, row.userId, row.setupIntentId)
      ? { ok: true, code: "ALREADY_COMPLETED" } : { ok: false, code: "RECONCILIATION_REQUIRED" };
  }
  if (action.code !== "ACTION_AUTHORIZED") return { ok: false, code: "RECONCILIATION_REQUIRED" };

  const currentAuthority = await verifyCurrentC0Eligibility(deps.db as never, binding, deps.eligibilitySecret, { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now });
  if (!currentAuthority.ok || !eligibilityAllowsRedemption(currentAuthority.response, deps.cutoverPaused, row.accountEmail)
      || currentAuthority.response.lifecycleRevision !== row.lifecycleRevision
      || currentAuthority.response.generation !== Number(row.c0Generation)) return { ok: false, code: "AUTHORITY_DENIED" };

  let passwordHash: string;
  try { passwordHash = await deps.hashPassword(password); }
  catch { await markPortalAuthorizationActionForReconciliation(deps.db as never, { actionId, payloadSha256, now: now() }); return { ok: false, code: "RECONCILIATION_REQUIRED" }; }
  const credentialId = `cred_${Buffer.from(randomBytes(16)).toString("hex")}`;
  try {
    await deps.db.batch([
      deps.db.prepare(`INSERT INTO password_setup_redemption_claims
        (action_id, setup_intent_id, better_auth_user_id, payload_sha256, state, created_at, updated_at)
        SELECT ?1, ?2, ?3, ?4, 'AUTHORIZED', ?5, ?5
        WHERE EXISTS (SELECT 1 FROM portal_authorization_action_claims
          WHERE action_id = ?1 AND operation = 'PASSWORD_SETUP_REDEEM' AND state = 'AUTHORIZED'
            AND payload_sha256 = ?4 AND lifecycle_revision = ?6 AND generation = ?7)
          AND EXISTS (SELECT 1 FROM password_setup_active_intents x
            JOIN password_setup_intents p ON p.setup_intent_id = x.setup_intent_id
            WHERE x.setup_intent_id = ?2 AND x.better_auth_user_id = ?3 AND p.token_hash = ?8
              AND p.state IN ('DISPATCHING','ACCEPTED','INDETERMINATE') AND p.expires_at > ?5)
          AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?3 AND providerId = 'credential')
        ON CONFLICT(action_id) DO NOTHING`)
        .bind(actionId, row.setupIntentId, row.userId, payloadSha256, now(), row.lifecycleRevision, row.c0Generation, tokenHash),
      deps.db.prepare(`INSERT INTO account(id, accountId, providerId, userId, password, createdAt, updatedAt)
        SELECT ?1, ?2, 'credential', ?2, ?3, ?4, ?4
        WHERE EXISTS (SELECT 1 FROM password_setup_redemption_claims
          WHERE action_id = ?5 AND setup_intent_id = ?6 AND better_auth_user_id = ?2
            AND state = 'AUTHORIZED' AND payload_sha256 = ?7)
          AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?2 AND providerId = 'credential')
        ON CONFLICT DO NOTHING`)
        .bind(credentialId, row.userId, passwordHash, now(), actionId, row.setupIntentId, payloadSha256),
      deps.db.prepare(`UPDATE user SET emailVerified = 1, updatedAt = ?1
        WHERE id = ?2 AND emailVerified = 0
          AND EXISTS (SELECT 1 FROM account WHERE id = ?3 AND userId = ?2 AND providerId = 'credential')
          AND EXISTS (SELECT 1 FROM password_setup_redemption_claims
            WHERE action_id = ?4 AND setup_intent_id = ?5 AND better_auth_user_id = ?2
              AND state = 'AUTHORIZED' AND payload_sha256 = ?6)`)
        .bind(now(), row.userId, credentialId, actionId, row.setupIntentId, payloadSha256),
    ]);
  } catch {
    const completed = await exactRedeemed(deps.db, row.userId, row.setupIntentId).catch(() => false);
    if (completed) {
      const actionComplete = await completePortalAuthorizationAction(deps.db as never, { actionId, payloadSha256, now: now() });
      return actionComplete.ok ? { ok: true, code: "ALREADY_COMPLETED" } : { ok: false, code: "RECONCILIATION_REQUIRED" };
    }
    await markPortalAuthorizationActionForReconciliation(deps.db as never, { actionId, payloadSha256, now: now() });
    return { ok: false, code: "RECONCILIATION_REQUIRED" };
  }
  const confirmed = await exactRedeemed(deps.db, row.userId, row.setupIntentId).catch(() => false);
  if (!confirmed) {
    await markPortalAuthorizationActionForReconciliation(deps.db as never, { actionId, payloadSha256, now: now() });
    return { ok: false, code: "RECONCILIATION_REQUIRED" };
  }
  const completion = await completePortalAuthorizationAction(deps.db as never, { actionId, payloadSha256, now: now() });
  return completion.ok ? { ok: true, code: "PASSWORD_CREATED" } : { ok: false, code: "RECONCILIATION_REQUIRED" };
}
