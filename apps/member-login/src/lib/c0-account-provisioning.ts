import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  beginPortalAuthorizationAction,
  completePortalAuthorizationAction,
  markPortalAuthorizationActionForReconciliation,
  readC0LifecycleAuthority,
} from "./c0-lifecycle-journal";
import { verifyCurrentC0Eligibility, type EligibilityBinding } from "./c0-eligibility";

export const C0_ACCOUNT_PROVISIONING_PATH = "/api/internal/c0/account-provisioning";
export const C0_ACCOUNT_PROVISIONING_SECRET = "C0_ACCOUNT_PROVISIONING_HMAC_SECRET";
export const C0_ACCOUNT_PROVISIONING_REQUEST_DOMAIN = "GF-C0-ACCOUNT-PROVISIONING-REQUEST-V1";
export const C0_ACCOUNT_PROVISIONING_RESPONSE_DOMAIN = "GF-C0-ACCOUNT-PROVISIONING-RESPONSE-V1";
export const PASSWORD_SETUP_LINK_LIFETIME_MS = 60 * 60 * 1000;
export const PASSWORD_SETUP_ATTEMPTS = 5;
export const PASSWORD_SETUP_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const CUTOVER_TESTER_EMAIL = "test-episode-01@gymfusion.com.au";
const MAX_CLOCK_SKEW_MS = 30_000;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");
const hmac = (secret: string, value: string) => createHmac("sha256", secret).update(value, "utf8").digest("hex");
const constantTimeEqual = (left: string, right: string) => {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};

type Prepared = {
  bind(...values: Array<string | number | null>): Prepared;
  first<T = Record<string, unknown>>(): Promise<T | undefined>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<unknown>;
};
type D1 = {
  prepare(sql: string): Prepared;
  batch(statements: Prepared[]): Promise<Array<{ results?: Array<Record<string, unknown>>; meta?: { changes?: number } }>>;
};

type AccountProvisioningRequest = {
  FUSIONID: string; wixMemberID: string; contactID: string; provisioningIntentID: string; eventID: string;
  lifecycleRevision: string; generation: number; fusionIdHmac: string; wixMemberIdHmac: string;
  contactIdHmac: string; provisioningIntentIdHmac: string; eventIdHmac: string;
  email: string; displayName: string;
};

type Dependencies = {
  db: D1; requestSecret: string; eligibilitySecret: string; eligibilityUrl: string;
  cutoverPaused?: boolean;
  sendSetupEmail: (input: { recipient: string; displayName: string; activationUrl: string }, options?: { allowTesterUat: boolean }) => Promise<"ACCEPTED" | "FAILED_CONFIRMED" | "INDETERMINATE">;
  baseURL: string; fetchImpl?: typeof fetch; now?: () => number;
};

function eligibilityAllowsOperation(response: { portalEligible?: boolean; testerRunRequired?: boolean; testerRunActive?: boolean }, cutoverPaused = false, email = "") {
  return response.portalEligible === true
    && (!cutoverPaused || (response.testerRunRequired === true && response.testerRunActive === true
      && email.trim().toLowerCase() === CUTOVER_TESTER_EMAIL));
}

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key)));
}

function canonical(domain: string, method: string, path: string, timestamp: string, nonce: string, bodyHash: string, responseHash?: string) {
  return [domain, method.toUpperCase(), path, timestamp, nonce, bodyHash, ...(responseHash ? [responseHash] : [])].join("\n");
}

async function reserveNonce(db: D1, nonce: string, now: number) {
  try {
    await db.prepare("DELETE FROM c0_command_nonces WHERE expires_at <= ?1").bind(now).run();
    const row = await db.prepare(`INSERT INTO c0_command_nonces(nonce, expires_at) VALUES (?1, ?2)
      ON CONFLICT(nonce) DO NOTHING RETURNING nonce`).bind(nonce, now + MAX_CLOCK_SKEW_MS).first<{ nonce: string }>();
    return row?.nonce === nonce;
  } catch { return false; }
}

function validateRequest(value: unknown): value is AccountProvisioningRequest {
  const keys = ["FUSIONID", "wixMemberID", "contactID", "provisioningIntentID", "eventID", "lifecycleRevision", "generation",
    "fusionIdHmac", "wixMemberIdHmac", "contactIdHmac", "provisioningIntentIdHmac", "eventIdHmac", "email", "displayName"];
  if (!exactObject(value, keys)) return false;
  const row = value as unknown as AccountProvisioningRequest;
  return /^[A-Z]{2}(?:0[1-9]|1[0-2])\d{2}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(row.FUSIONID)
    && [row.wixMemberID, row.contactID, row.provisioningIntentID, row.eventID].every((item) => typeof item === "string" && item.length > 0 && item.length <= 200)
    && /^(0|[1-9]\d{0,127})$/.test(row.lifecycleRevision)
    && Number.isSafeInteger(row.generation) && row.generation > 0
    && [row.fusionIdHmac, row.wixMemberIdHmac, row.contactIdHmac, row.provisioningIntentIdHmac, row.eventIdHmac].every((item) => /^[a-f0-9]{64}$/.test(item))
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email) && row.email === row.email.trim().toLowerCase() && row.email.length <= 254
    && typeof row.displayName === "string" && row.displayName.length <= 160;
}

function bindingFromRequest(value: AccountProvisioningRequest): EligibilityBinding {
  return {
    betterAuthUserId: "", fusionId: value.FUSIONID, wixMemberId: value.wixMemberID, contactId: value.contactID,
    provisioningIntentId: value.provisioningIntentID, eventId: value.eventID, lifecycleRevision: value.lifecycleRevision,
    generation: value.generation, fusionIdHmac: value.fusionIdHmac, wixMemberIdHmac: value.wixMemberIdHmac,
    contactIdHmac: value.contactIdHmac, provisioningIntentIdHmac: value.provisioningIntentIdHmac, eventIdHmac: value.eventIdHmac,
  };
}

function exactAuthority(row: Record<string, unknown> | undefined, input: AccountProvisioningRequest) {
  return row?.state === "READY" && row.lifecycleRevision === input.lifecycleRevision
    && row.fusionIdHmac === input.fusionIdHmac && row.wixMemberIdHmac === input.wixMemberIdHmac
    && row.contactIdHmac === input.contactIdHmac && row.provisioningIntentIdHmac === input.provisioningIntentIdHmac
    && row.eventIdHmac === input.eventIdHmac && Number(row.generation) === input.generation
    && row.lifecycleState === "CURRENT" && row.eligibilityState === "ELIGIBLE"
    && row.restrictionState === "CLEAR" && Boolean(row.provisioningComplete);
}

async function readAccount(db: D1, input: AccountProvisioningRequest) {
  return db.prepare(`SELECT u.id AS userId, u.email, u.name, u.emailVerified,
      m.status AS mappingStatus, m.fusion_id AS fusionId, m.wix_member_id AS wixMemberId,
      m.contact_id AS contactId, m.provisioning_intent_id AS provisioningIntentId,
      m.c0_event_id AS eventId, m.c0_revision AS lifecycleRevision, m.generation,
      m.fusion_id_hmac AS fusionIdHmac, m.wix_member_id_hmac AS wixMemberIdHmac,
      m.contact_id_hmac AS contactIdHmac, m.provisioning_intent_id_hmac AS provisioningIntentIdHmac,
      m.c0_event_id_hmac AS eventIdHmac, s.status AS accountStatus,
      s.c0_revision AS statusRevision, s.generation AS statusGeneration
    FROM better_auth_identity_mapping m JOIN user u ON u.id = m.better_auth_user_id
    JOIN portal_account_status s ON s.better_auth_user_id = u.id
    WHERE m.fusion_id_hmac = ?1 LIMIT 2`).bind(input.fusionIdHmac).first<Record<string, unknown>>();
}

function exactAccount(row: Record<string, unknown> | undefined, input: AccountProvisioningRequest) {
  return row?.email === input.email && row.mappingStatus === "ACTIVE" && row.accountStatus === "ACTIVE"
    && row.fusionId === input.FUSIONID && row.wixMemberId === input.wixMemberID && row.contactId === input.contactID
    && row.provisioningIntentId === input.provisioningIntentID && row.eventId === input.eventID
    && row.lifecycleRevision === input.lifecycleRevision && row.statusRevision === input.lifecycleRevision
    && row.lifecycleRevision === row.statusRevision && Number(row.generation) === input.generation
    && Number(row.statusGeneration) === input.generation && row.fusionIdHmac === input.fusionIdHmac
    && row.wixMemberIdHmac === input.wixMemberIdHmac && row.contactIdHmac === input.contactIdHmac
    && row.provisioningIntentIdHmac === input.provisioningIntentIdHmac && row.eventIdHmac === input.eventIdHmac;
}

async function findCredential(db: D1, userId: string) {
  return db.prepare("SELECT id FROM account WHERE userId = ?1 AND providerId = 'credential' LIMIT 1").bind(userId).first<{ id: string }>();
}

async function activeSetup(db: D1, userId: string) {
  return db.prepare(`SELECT p.setup_intent_id AS setupIntentId, p.state, p.generation, p.expires_at AS expiresAt
    FROM password_setup_active_intents x JOIN password_setup_intents p ON p.setup_intent_id = x.setup_intent_id
    WHERE x.better_auth_user_id = ?1 LIMIT 1`).bind(userId).first<{ setupIntentId: string; state: string; generation: number; expiresAt: number }>();
}

async function updateDispatchState(db: D1, setupIntentId: string, state: "ACCEPTED" | "FAILED_CONFIRMED" | "INDETERMINATE", now: number) {
  await db.prepare(`UPDATE password_setup_intents SET state = ?1, dispatch_completed_at = ?2
    WHERE setup_intent_id = ?3 AND state = 'DISPATCHING'`).bind(state, now, setupIntentId).run();
  const row = await db.prepare("SELECT state FROM password_setup_intents WHERE setup_intent_id = ?1").bind(setupIntentId).first<{ state: string }>();
  return row?.state === state;
}

async function issueInitialSetup(db: D1, input: AccountProvisioningRequest, userId: string, deps: Dependencies, now: number) {
  const clock = deps.now ?? Date.now;
  const credential = await findCredential(db, userId);
  if (credential) return { status: "EXISTING_CREDENTIAL" as const };
  const previous = await db.prepare(`SELECT setup_intent_id AS setupIntentId, state, expires_at AS expiresAt
    FROM password_setup_intents WHERE better_auth_user_id = ?1 ORDER BY generation DESC LIMIT 1`).bind(userId)
    .first<{ setupIntentId: string; state: string; expiresAt: number }>();
  if (previous) {
    const state = previous.expiresAt <= now ? "EXPIRED" : previous.state === "DISPATCHING" ? "INDETERMINATE" : previous.state;
    return { status: state as "ACCEPTED" | "INDETERMINATE" | "FAILED_CONFIRMED" | "CONSUMED" | "EXPIRED" };
  }
  const currentAuthority = await verifyCurrentC0Eligibility(db, bindingFromRequest(input), deps.eligibilitySecret, { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now: clock });
  if (!currentAuthority.ok || !eligibilityAllowsOperation(currentAuthority.response, deps.cutoverPaused, input.email)) return { status: "AUTHORITY_DENIED" as const };

  const actionId = `psdispatch_${sha256(`${userId}\n${input.lifecycleRevision}\ninitial`).slice(0, 32)}`;
  const payloadSha256 = sha256(JSON.stringify(["PASSWORD_SETUP_DISPATCH_V1", userId, input.lifecycleRevision, 1]));
  const action = await beginPortalAuthorizationAction(db as never, {
    actionId, fusionIdHmac: input.fusionIdHmac, lifecycleRevision: input.lifecycleRevision,
    generation: input.generation, operation: "PASSWORD_SETUP_DISPATCH", payloadSha256, now: clock(),
  });
  if (!action.ok || !["ACTION_AUTHORIZED", "ACTION_ALREADY_COMPLETED"].includes(action.code)) return { status: "RECONCILIATION_REQUIRED" as const };
  if (action.code === "ACTION_ALREADY_COMPLETED") return { status: "RECONCILIATION_REQUIRED" as const };

  const rawToken = Buffer.from(randomBytes(32)).toString("base64url");
  const tokenHash = sha256(rawToken);
  const setupIntentId = `ps_${hex(randomBytes(18))}`;
  const issuedAt = clock();
  const generationRow = await db.prepare(`SELECT COALESCE(MAX(generation), 0) AS generation
    FROM password_setup_intents WHERE better_auth_user_id = ?1`).bind(userId).first<{ generation: number }>();
  const generation = Number(generationRow?.generation || 0) + 1;
  if (generation !== 1) return { status: "RECONCILIATION_REQUIRED" as const };
  try {
    await db.batch([
      db.prepare(`INSERT INTO password_setup_intents
        (setup_intent_id, better_auth_user_id, token_hash, generation, state, created_at, expires_at, c0_revision, c0_generation)
        SELECT ?1, ?2, ?3, ?4, 'DISPATCHING', ?5, ?6, ?7, ?8
        WHERE EXISTS (SELECT 1 FROM c0_lifecycle_authority a
          JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = a.fusion_id_hmac
          JOIN better_auth_identity_mapping m ON m.fusion_id_hmac = h.fusion_id_hmac
          JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
          WHERE a.fusion_id_hmac = ?9 AND a.state = 'READY' AND a.lifecycle_revision = ?7
            AND h.lifecycle_revision = ?7 AND h.generation = ?8 AND h.lifecycle_state = 'CURRENT'
            AND h.eligibility_state = 'ELIGIBLE' AND h.restriction_state = 'CLEAR' AND h.provisioning_complete = 1
            AND m.better_auth_user_id = ?2 AND m.status = 'ACTIVE' AND m.c0_revision = ?7 AND m.generation = ?8
            AND s.status = 'ACTIVE' AND s.c0_revision = ?7 AND s.generation = ?8)
          AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?2 AND providerId = 'credential')
          AND NOT EXISTS (SELECT 1 FROM password_setup_intents WHERE better_auth_user_id = ?2)
        ON CONFLICT(setup_intent_id) DO NOTHING`)
        .bind(setupIntentId, userId, tokenHash, generation, issuedAt, issuedAt + PASSWORD_SETUP_LINK_LIFETIME_MS, input.lifecycleRevision, input.generation, input.fusionIdHmac),
      db.prepare(`INSERT INTO password_setup_active_intents (better_auth_user_id, setup_intent_id, generation, expires_at)
        SELECT ?1, p.setup_intent_id, p.generation, p.expires_at FROM password_setup_intents p
        WHERE p.setup_intent_id = ?2 AND p.token_hash = ?3 AND p.state = 'DISPATCHING'
        ON CONFLICT(better_auth_user_id) DO NOTHING`).bind(userId, setupIntentId, tokenHash),
    ]);
  } catch {
    await markPortalAuthorizationActionForReconciliation(db as never, { actionId, payloadSha256, now: clock() });
    return { status: "RECONCILIATION_REQUIRED" as const };
  }
  const owner = await activeSetup(db, userId);
  if (!owner || owner.setupIntentId !== setupIntentId || Number(owner.generation) !== generation || Number(owner.expiresAt) !== issuedAt + PASSWORD_SETUP_LINK_LIFETIME_MS) {
    const existing = await activeSetup(db, userId);
    if (existing && existing.expiresAt > clock()) return { status: existing.state === "DISPATCHING" ? "INDETERMINATE" as const : existing.state as "ACCEPTED" | "INDETERMINATE" | "FAILED_CONFIRMED" };
    return { status: "RECONCILIATION_REQUIRED" as const };
  }

  const beforeDispatch = await verifyCurrentC0Eligibility(db, bindingFromRequest(input), deps.eligibilitySecret, { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now: clock });
  if (!beforeDispatch.ok || !eligibilityAllowsOperation(beforeDispatch.response, deps.cutoverPaused, input.email)
      || beforeDispatch.response.lifecycleRevision !== input.lifecycleRevision || beforeDispatch.response.generation !== input.generation) {
    await markPortalAuthorizationActionForReconciliation(db as never, { actionId, payloadSha256, now: clock() });
    return { status: "RECONCILIATION_REQUIRED" as const };
  }
  let dispatch: "ACCEPTED" | "FAILED_CONFIRMED" | "INDETERMINATE";
  try {
    dispatch = await deps.sendSetupEmail({
      recipient: input.email,
      displayName: input.displayName,
      activationUrl: `${deps.baseURL.replace(/\/$/, "")}/activate?token=${encodeURIComponent(rawToken)}`,
    }, { allowTesterUat: deps.cutoverPaused === true
      && beforeDispatch.response.testerRunRequired === true && beforeDispatch.response.testerRunActive === true });
  } catch { dispatch = "INDETERMINATE"; }
  const recorded = await updateDispatchState(db, setupIntentId, dispatch, clock()).catch(() => false);
  const completed = recorded ? await completePortalAuthorizationAction(db as never, { actionId, payloadSha256, now: clock() }) : { ok: false, code: "ACTION_STATE_UNCONFIRMED" };
  if (!recorded || !completed.ok) return { status: "RECONCILIATION_REQUIRED" as const };
  return { status: dispatch, generation };
}

async function provisionAccount(db: D1, input: AccountProvisioningRequest, now: number) {
  const actionId = `accprov_${sha256(`${input.fusionIdHmac}\n${input.lifecycleRevision}\n${input.eventIdHmac}`).slice(0, 32)}`;
  const payloadSha256 = sha256(JSON.stringify(["ACCOUNT_PROVISION_V1", input.fusionIdHmac, input.wixMemberIdHmac,
    input.contactIdHmac, input.provisioningIntentIdHmac, input.eventIdHmac, input.lifecycleRevision, input.generation]));
  const existing = await readAccount(db, input);
  if (existing) {
    if (!exactAccount(existing, input)) return { ok: false as const, code: "IDENTITY_COLLISION" };
    const action = await beginPortalAuthorizationAction(db as never, {
      actionId, fusionIdHmac: input.fusionIdHmac, lifecycleRevision: input.lifecycleRevision,
      generation: input.generation, operation: "ACCOUNT_PROVISION", payloadSha256, now,
    });
    if (!action.ok || !["ACTION_AUTHORIZED", "ACTION_ALREADY_COMPLETED"].includes(action.code)) {
      return { ok: false as const, code: action.code };
    }
    if (action.code === "ACTION_AUTHORIZED") {
      const completed = await completePortalAuthorizationAction(db as never, { actionId, payloadSha256, now });
      if (!completed.ok) return { ok: false as const, code: "PROVISIONING_RECONCILIATION_REQUIRED" };
    }
    return { ok: true as const, userId: text(existing.userId), reused: true };
  }
  const action = await beginPortalAuthorizationAction(db as never, {
    actionId, fusionIdHmac: input.fusionIdHmac, lifecycleRevision: input.lifecycleRevision,
    generation: input.generation, operation: "ACCOUNT_PROVISION", payloadSha256, now,
  });
  if (!action.ok || !["ACTION_AUTHORIZED", "ACTION_ALREADY_COMPLETED"].includes(action.code)) return { ok: false as const, code: action.code };
  const userId = `gf_${input.fusionIdHmac.slice(0, 32)}`;
  try {
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO user(id, name, email, emailVerified, createdAt, updatedAt)
        SELECT ?1, ?2, ?3, 0, ?4, ?4
        WHERE EXISTS (SELECT 1 FROM c0_lifecycle_authority a
          JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = a.fusion_id_hmac
          WHERE a.fusion_id_hmac = ?5 AND a.state = 'READY' AND a.lifecycle_revision = ?6
            AND h.wix_member_id_hmac = ?7 AND h.contact_id_hmac = ?8
            AND h.provisioning_intent_id_hmac = ?9 AND h.event_id_hmac = ?10
            AND h.lifecycle_revision = ?6 AND h.generation = ?11 AND h.lifecycle_state = 'CURRENT'
            AND h.eligibility_state = 'ELIGIBLE' AND h.restriction_state = 'CLEAR' AND h.provisioning_complete = 1)
          AND NOT EXISTS (SELECT 1 FROM better_auth_identity_mapping WHERE fusion_id_hmac = ?5)`)
        .bind(userId, input.displayName || "GYMFUSION Member", input.email, now, input.fusionIdHmac, input.lifecycleRevision,
          input.wixMemberIdHmac, input.contactIdHmac, input.provisioningIntentIdHmac, input.eventIdHmac, input.generation),
      db.prepare(`INSERT OR IGNORE INTO better_auth_identity_mapping
        (better_auth_user_id, fusion_id, wix_member_id, status, created_at, updated_at,
         provisioning_intent_id, c0_event_id, contact_id, c0_revision, fusion_id_hmac, wix_member_id_hmac,
         contact_id_hmac, provisioning_intent_id_hmac, c0_event_id_hmac, generation)
        SELECT ?1, ?2, ?3, 'ACTIVE', ?4, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14
        WHERE EXISTS (SELECT 1 FROM user u WHERE u.id = ?1 AND u.email = ?15 AND u.emailVerified = 0)
          AND NOT EXISTS (SELECT 1 FROM better_auth_identity_mapping WHERE fusion_id_hmac = ?9 OR wix_member_id_hmac = ?10 OR better_auth_user_id = ?1)`)
        .bind(userId, input.FUSIONID, input.wixMemberID, now, input.provisioningIntentID, input.eventID, input.contactID,
          input.lifecycleRevision, input.fusionIdHmac, input.wixMemberIdHmac, input.contactIdHmac,
          input.provisioningIntentIdHmac, input.eventIdHmac, input.generation, input.email),
      db.prepare(`INSERT OR IGNORE INTO portal_account_status (better_auth_user_id, status, updated_at, c0_revision, generation)
        SELECT ?1, 'ACTIVE', ?2, ?3, ?4 WHERE EXISTS (
          SELECT 1 FROM better_auth_identity_mapping WHERE better_auth_user_id = ?1 AND fusion_id_hmac = ?5
            AND wix_member_id_hmac = ?6 AND contact_id_hmac = ?7 AND c0_revision = ?3 AND generation = ?4
        )`).bind(userId, now, input.lifecycleRevision, input.generation, input.fusionIdHmac, input.wixMemberIdHmac, input.contactIdHmac),
    ]);
  } catch {
    await markPortalAuthorizationActionForReconciliation(db as never, { actionId, payloadSha256, now });
    return { ok: false as const, code: "PROVISIONING_OUTCOME_UNCERTAIN" };
  }
  const readback = await readAccount(db, input).catch(() => undefined);
  if (!exactAccount(readback, input) || readback?.userId !== userId) {
    await markPortalAuthorizationActionForReconciliation(db as never, { actionId, payloadSha256, now });
    return { ok: false as const, code: "PROVISIONING_READBACK_FAILED" };
  }
  const completed = await completePortalAuthorizationAction(db as never, { actionId, payloadSha256, now });
  if (!completed.ok) return { ok: false as const, code: "PROVISIONING_RECONCILIATION_REQUIRED" };
  return { ok: true as const, userId, reused: false };
}

export async function handleC0AccountProvisioning(request: Request, deps: Dependencies): Promise<Response> {
  const now = deps.now ?? Date.now;
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || path !== C0_ACCOUNT_PROVISIONING_PATH) return Response.json({ ok: false, code: "NOT_FOUND" }, { status: 404, headers: { "cache-control": "no-store" } });
  const raw = await request.text();
  if (raw.length > 8192) return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } });
  const timestamp = request.headers.get("X-GF-Timestamp") || "";
  const nonce = request.headers.get("X-GF-Nonce") || "";
  const bodyHash = request.headers.get("X-GF-Body-SHA256") || "";
  const signature = request.headers.get("X-GF-Signature") || "";
  const parsedTimestamp = Number(timestamp);
  const validHeaders = /^\d{13}$/.test(timestamp) && Number.isSafeInteger(parsedTimestamp)
    && Math.abs(now() - parsedTimestamp) <= MAX_CLOCK_SKEW_MS && /^[a-f0-9]{32}$/.test(nonce)
    && /^[a-f0-9]{64}$/.test(bodyHash) && /^[a-f0-9]{64}$/.test(signature) && sha256(raw) === bodyHash;
  const expected = hmac(deps.requestSecret, canonical(C0_ACCOUNT_PROVISIONING_REQUEST_DOMAIN, "POST", path, timestamp, nonce, bodyHash));
  if (!validHeaders || !deps.requestSecret || !constantTimeEqual(signature, expected)
      || !(await reserveNonce(deps.db, nonce, now()))) {
    return Response.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401, headers: { "cache-control": "no-store" } });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (!validateRequest(parsed)) return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } });
  const input = parsed;
  const journal = await readC0LifecycleAuthority(deps.db as never, input.fusionIdHmac).catch(() => undefined);
  if (!exactAuthority(journal as Record<string, unknown> | undefined, input)) return Response.json({ ok: false, code: "C0_AUTHORITY_DENIED" }, { status: 409, headers: { "cache-control": "no-store" } });
  const current = await verifyCurrentC0Eligibility(deps.db, bindingFromRequest(input), deps.eligibilitySecret, { endpointUrl: deps.eligibilityUrl, fetchImpl: deps.fetchImpl, now });
  if (!current.ok || !eligibilityAllowsOperation(current.response, deps.cutoverPaused, input.email) || current.response.lifecycleRevision !== input.lifecycleRevision
      || current.response.generation !== input.generation) return Response.json({ ok: false, code: "C0_AUTHORITY_DENIED" }, { status: 409, headers: { "cache-control": "no-store" } });
  const account = await provisionAccount(deps.db, input, now()).catch(() => ({ ok: false as const, code: "PROVISIONING_UNAVAILABLE" }));
  if (!account.ok) return Response.json({ ok: false, code: "PROVISIONING_UNAVAILABLE" }, { status: 409, headers: { "cache-control": "no-store" } });
  const setup = await issueInitialSetup(deps.db, input, account.userId, deps, now()).catch(() => ({ status: "RECONCILIATION_REQUIRED" as const }));
  const payload = {
    ok: true, accountProvisioned: true, betterAuthUserId: account.userId,
    identityMappingStatus: "ACTIVE", lifecycleRevision: input.lifecycleRevision, generation: input.generation,
    setupDispatchState: setup.status,
  };
  const responseBody = JSON.stringify(payload);
  const responseHash = sha256(responseBody);
  const responseTimestamp = String(now());
  const responseSignature = hmac(deps.requestSecret, canonical(C0_ACCOUNT_PROVISIONING_RESPONSE_DOMAIN, "POST", path,
    responseTimestamp, nonce, bodyHash, responseHash));
  return new Response(responseBody, { status: 200, headers: {
    "content-type": "application/json", "cache-control": "no-store",
    "X-GF-Timestamp": responseTimestamp, "X-GF-Request-Nonce": nonce,
    "X-GF-Request-Body-SHA256": bodyHash, "X-GF-Body-SHA256": responseHash,
    "X-GF-Signature": responseSignature,
  } });
}
