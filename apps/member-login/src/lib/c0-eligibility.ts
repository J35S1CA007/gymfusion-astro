import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  beginPortalAuthorizationAction,
  completePortalAuthorizationAction,
  markPortalAuthorizationActionForReconciliation,
  bootstrapExistingC0LifecycleProjection,
  readC0LifecycleAuthority,
  type C0LifecycleSnapshot,
} from "./c0-lifecycle-journal";

export const C0_ELIGIBILITY_PATH = "/_functions/member_login_provisioning_eligibility_read";
export const C0_ELIGIBILITY_URL = `https://www.gymfusion.com.au${C0_ELIGIBILITY_PATH}`;
export const C0_ELIGIBILITY_SECRET = "C0_PROVISIONING_ELIGIBILITY_READ_SECRET";
export const C0_ELIGIBILITY_REQUEST_DOMAIN = "GF-C0-ELIGIBILITY-REQUEST-V1";
export const C0_ELIGIBILITY_RESPONSE_DOMAIN = "GF-C0-ELIGIBILITY-RESPONSE-V1";
export const C0_LEGACY_BOOTSTRAP_MODE = "LEGACY_ACCOUNT_BOOTSTRAP_V1";
export const C0_LEGACY_BOOTSTRAP_REQUEST_DOMAIN = "GF-C0-LEGACY-BOOTSTRAP-REQUEST-V1";
export const C0_LEGACY_BOOTSTRAP_RESPONSE_DOMAIN = "GF-C0-LEGACY-BOOTSTRAP-RESPONSE-V1";
export const C0_ELIGIBILITY_MAX_AGE_MS = 30_000;
const text = (value: unknown) => value == null ? "" : String(value).trim();

function isApprovedEligibilityEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === "https://www.gymfusion.com.au"
      && url.pathname === C0_ELIGIBILITY_PATH && !url.username && !url.password
      && !url.search && !url.hash;
  } catch { return false; }
}

export type EligibilityBinding = {
  betterAuthUserId: string; fusionId: string; wixMemberId: string; contactId: string;
  provisioningIntentId: string; eventId: string; lifecycleRevision: string; generation: number;
  fusionIdHmac: string; wixMemberIdHmac: string; contactIdHmac: string;
  provisioningIntentIdHmac: string; eventIdHmac: string;
};

type D1Statement = {
  bind(...values: Array<string | number | null>): D1Statement;
  first<T>(): Promise<T | undefined>;
  all<T>(): Promise<{ results?: T[] }>;
};
type D1 = { prepare(sql: string): D1Statement; batch(statements: D1Statement[]): Promise<unknown[]> };
type EligibilityResponse = {
  FUSIONID: string; wixMemberID: string; contactID: string; provisioningIntentID: string; eventID: string;
  lifecycleRevision: string; generation: number; lifecycleState: string; eligibilityState: string;
  provisioningComplete: boolean; restrictionState: string; evaluatedAt: number; requestNonce: string;
  requestBodySha256: string; fusionIdHmac: string; portalEligible: boolean;
  testerRunRequired: boolean; testerRunActive: boolean;
  wixMemberIdHmac: string; contactIdHmac: string; provisioningIntentIdHmac: string; eventIdHmac: string;
};

const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");
const sha256 = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");
const canonical = (domain: string, method: string, path: string, timestamp: string, nonce: string, bodyHash: string, responseHash?: string) =>
  [domain, method.toUpperCase(), path, timestamp, nonce, bodyHash, ...(responseHash ? [responseHash] : [])].join("\n");
const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data, "utf8").digest("hex");

function isExactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key)));
}

export async function getEligibilityBinding(db: D1, userId: string) {
  const row = await db.prepare(`SELECT m.better_auth_user_id AS betterAuthUserId,
      m.fusion_id AS fusionId, m.wix_member_id AS wixMemberId, m.contact_id AS contactId,
      m.provisioning_intent_id AS provisioningIntentId, m.c0_event_id AS eventId,
      m.c0_revision AS lifecycleRevision, m.generation,
      m.fusion_id_hmac AS fusionIdHmac, m.wix_member_id_hmac AS wixMemberIdHmac,
      m.contact_id_hmac AS contactIdHmac, m.provisioning_intent_id_hmac AS provisioningIntentIdHmac,
      m.c0_event_id_hmac AS eventIdHmac
    FROM better_auth_identity_mapping m
    JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
    WHERE m.better_auth_user_id = ?1 AND m.status = 'ACTIVE' AND s.status = 'ACTIVE' LIMIT 2`)
    .bind(userId).first<EligibilityBinding>();
  if (!row || [row.fusionId, row.wixMemberId, row.contactId, row.provisioningIntentId, row.eventId,
    row.lifecycleRevision, row.fusionIdHmac, row.wixMemberIdHmac, row.contactIdHmac,
    row.provisioningIntentIdHmac, row.eventIdHmac].some((value) => typeof value !== "string" || !value.trim())
      || !Number.isSafeInteger(Number(row.generation)) || Number(row.generation) < 1) return undefined;
  return { ...row, generation: Number(row.generation) };
}

export async function requestCurrentC0Eligibility(input: {
  binding: EligibilityBinding; secret: string; endpointUrl: string; fetchImpl?: typeof fetch; now?: () => number;
}) {
  const { binding, secret } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const endpointUrl = input.endpointUrl;
  if (!secret || !binding || !isApprovedEligibilityEndpoint(endpointUrl)) return { ok: false as const, code: "C0_AUTHORITY_UNAVAILABLE" };
  const request = {
    FUSIONID: binding.fusionId,
    wixMemberID: binding.wixMemberId,
    contactID: binding.contactId,
    provisioningIntentID: binding.provisioningIntentId,
    eventID: binding.eventId,
    lifecycleRevision: binding.lifecycleRevision,
    generation: binding.generation,
    fusionIdHmac: binding.fusionIdHmac,
    wixMemberIdHmac: binding.wixMemberIdHmac,
    contactIdHmac: binding.contactIdHmac,
    provisioningIntentIdHmac: binding.provisioningIntentIdHmac,
    eventIdHmac: binding.eventIdHmac,
  };
  const body = JSON.stringify(request);
  const timestamp = String(now());
  const nonce = hex(randomBytes(16));
  const bodyHash = sha256(body);
  const signature = hmac(secret, canonical(C0_ELIGIBILITY_REQUEST_DOMAIN, "POST", C0_ELIGIBILITY_PATH, timestamp, nonce, bodyHash));
  let response: Response;
  try {
    response = await fetchImpl(endpointUrl, { method: "POST", body, headers: {
      "content-type": "application/json", "X-GF-Timestamp": timestamp, "X-GF-Nonce": nonce,
      "X-GF-Body-SHA256": bodyHash, "X-GF-Signature": signature,
    } });
  } catch { return { ok: false as const, code: "C0_AUTHORITY_UNAVAILABLE" }; }
  const responseBody = await response.text();
  const responseTimestamp = response.headers.get("X-GF-Timestamp") || "";
  const responseNonce = response.headers.get("X-GF-Request-Nonce") || "";
  const requestBodyHash = response.headers.get("X-GF-Request-Body-SHA256") || "";
  const responseBodyHash = response.headers.get("X-GF-Body-SHA256") || "";
  const responseSignature = response.headers.get("X-GF-Signature") || "";
  const evaluatedAt = Number(responseTimestamp);
  const clockNow = now();
  if (!response.ok || !/^\d{13}$/.test(responseTimestamp) || !Number.isSafeInteger(evaluatedAt)
      || evaluatedAt > clockNow || clockNow - evaluatedAt > C0_ELIGIBILITY_MAX_AGE_MS
      || responseNonce !== nonce || requestBodyHash !== bodyHash || sha256(responseBody) !== responseBodyHash
      || !/^[a-f0-9]{64}$/.test(responseSignature)) return { ok: false as const, code: "C0_AUTHORITY_UNVERIFIED" };
  const expected = Buffer.from(hmac(secret, canonical(C0_ELIGIBILITY_RESPONSE_DOMAIN, "POST", C0_ELIGIBILITY_PATH,
    responseTimestamp, nonce, bodyHash, responseBodyHash)), "hex");
  const actual = Buffer.from(responseSignature, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return { ok: false as const, code: "C0_AUTHORITY_UNVERIFIED" };
  let payload: unknown;
  try { payload = JSON.parse(responseBody); } catch { return { ok: false as const, code: "C0_AUTHORITY_UNVERIFIED" }; }
  const fields = ["FUSIONID", "wixMemberID", "contactID", "provisioningIntentID", "eventID", "lifecycleRevision", "generation",
    "lifecycleState", "eligibilityState", "provisioningComplete", "restrictionState", "evaluatedAt", "requestNonce",
    "requestBodySha256", "fusionIdHmac", "wixMemberIdHmac", "contactIdHmac", "provisioningIntentIdHmac", "eventIdHmac",
    "testerRunRequired", "testerRunActive", "portalEligible"];
  if (!isExactObject(payload, fields)) return { ok: false as const, code: "C0_AUTHORITY_UNVERIFIED" };
  const value = payload as EligibilityResponse;
  if (value.FUSIONID !== binding.fusionId || value.wixMemberID !== binding.wixMemberId || value.contactID !== binding.contactId
      || value.provisioningIntentID !== binding.provisioningIntentId || value.eventID !== binding.eventId
      || value.lifecycleRevision !== binding.lifecycleRevision || value.generation !== binding.generation
      || value.fusionIdHmac !== binding.fusionIdHmac || value.wixMemberIdHmac !== binding.wixMemberIdHmac
      || value.contactIdHmac !== binding.contactIdHmac || value.provisioningIntentIdHmac !== binding.provisioningIntentIdHmac
      || value.eventIdHmac !== binding.eventIdHmac || value.evaluatedAt !== evaluatedAt
      || value.requestNonce !== nonce || value.requestBodySha256 !== bodyHash
      || !["CURRENT", "INACTIVE_LAPSED", "FORMER_WITHDRAWN", "REVIEW_HOLD", "BLOCKED", "UNKNOWN"].includes(value.lifecycleState)
      || !["ELIGIBLE", "BLOCKED", "REVIEW", "UNKNOWN"].includes(value.eligibilityState)
      || !["CLEAR", "ACTIVE", "UNKNOWN"].includes(value.restrictionState)
      || typeof value.provisioningComplete !== "boolean" || typeof value.testerRunRequired !== "boolean"
      || typeof value.testerRunActive !== "boolean" || typeof value.portalEligible !== "boolean"
      || (value.testerRunRequired && !value.testerRunActive)) {
    return { ok: false as const, code: "C0_AUTHORITY_MISMATCH" };
  }
  return { ok: true as const, response: value, receivedAt: clockNow };
}

type LegacyMemberLocator = {
  betterAuthUserId: string; fusionId: string; wixMemberId: string;
  contactId: string | null; provisioningIntentId: string | null; eventId: string | null;
  lifecycleRevision: string | null; fusionIdHmac: string | null; wixMemberIdHmac: string | null;
  contactIdHmac: string | null; provisioningIntentIdHmac: string | null; eventIdHmac: string | null;
};

async function readLegacyMemberLocator(db: D1, userId: string): Promise<LegacyMemberLocator | undefined> {
  if (!text(userId)) return undefined;
  try {
    const result = await db.prepare(`SELECT m.better_auth_user_id AS betterAuthUserId,
        m.fusion_id AS fusionId, m.wix_member_id AS wixMemberId, m.contact_id AS contactId,
        m.provisioning_intent_id AS provisioningIntentId, m.c0_event_id AS eventId,
        m.c0_revision AS lifecycleRevision, m.fusion_id_hmac AS fusionIdHmac,
        m.wix_member_id_hmac AS wixMemberIdHmac, m.contact_id_hmac AS contactIdHmac,
        m.provisioning_intent_id_hmac AS provisioningIntentIdHmac, m.c0_event_id_hmac AS eventIdHmac
      FROM better_auth_identity_mapping m
      JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
      JOIN user u ON u.id = m.better_auth_user_id
      WHERE m.better_auth_user_id = ?1 AND m.status = 'ACTIVE' AND s.status = 'ACTIVE'
        AND u.emailVerified = 1 LIMIT 2`).bind(userId).all<LegacyMemberLocator>();
    const rows = result.results ?? [];
    return rows.length === 1 && text(rows[0].betterAuthUserId) === userId
      && text(rows[0].fusionId) && text(rows[0].wixMemberId) ? rows[0] : undefined;
  } catch { return undefined; }
}

export async function requestC0LegacyBootstrap(input: {
  wixMemberId: string; secret: string; endpointUrl: string; fetchImpl?: typeof fetch; now?: () => number;
}) {
  const { wixMemberId, secret } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  if (!text(wixMemberId) || !secret || !isApprovedEligibilityEndpoint(input.endpointUrl)) {
    return { ok: false as const, code: "C0_AUTHORITY_UNAVAILABLE" };
  }
  const body = JSON.stringify({ mode: C0_LEGACY_BOOTSTRAP_MODE, wixMemberID: wixMemberId });
  const timestamp = String(now());
  const nonce = hex(randomBytes(16));
  const bodyHash = sha256(body);
  const signature = hmac(secret, canonical(C0_LEGACY_BOOTSTRAP_REQUEST_DOMAIN, "POST", C0_ELIGIBILITY_PATH, timestamp, nonce, bodyHash));
  let response: Response;
  try {
    response = await fetchImpl(input.endpointUrl, { method: "POST", body, headers: {
      "content-type": "application/json", "X-GF-Timestamp": timestamp, "X-GF-Nonce": nonce,
      "X-GF-Body-SHA256": bodyHash, "X-GF-Signature": signature,
    } });
  } catch { return { ok: false as const, code: "C0_AUTHORITY_UNAVAILABLE" }; }
  const raw = await response.text();
  const responseTimestamp = response.headers.get("X-GF-Timestamp") || "";
  const responseNonce = response.headers.get("X-GF-Request-Nonce") || "";
  const requestBodyHash = response.headers.get("X-GF-Request-Body-SHA256") || "";
  const responseBodyHash = response.headers.get("X-GF-Body-SHA256") || "";
  const responseSignature = response.headers.get("X-GF-Signature") || "";
  const evaluatedAt = Number(responseTimestamp);
  const clockNow = now();
  if (!response.ok) return { ok: false as const, code: "C0_BOOTSTRAP_HTTP_REJECTED" };
  if (!/^\d{13}$/.test(responseTimestamp) || !Number.isSafeInteger(evaluatedAt)
      || evaluatedAt > clockNow || clockNow - evaluatedAt > C0_ELIGIBILITY_MAX_AGE_MS
      || responseNonce !== nonce || requestBodyHash !== bodyHash || sha256(raw) !== responseBodyHash
      || !/^[a-f0-9]{64}$/.test(responseSignature)) return { ok: false as const, code: "C0_BOOTSTRAP_ENVELOPE_UNVERIFIED" };
  const expected = Buffer.from(hmac(secret, canonical(C0_LEGACY_BOOTSTRAP_RESPONSE_DOMAIN, "POST", C0_ELIGIBILITY_PATH,
    responseTimestamp, nonce, bodyHash, responseBodyHash)), "hex");
  const actual = Buffer.from(responseSignature, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return { ok: false as const, code: "C0_BOOTSTRAP_SIGNATURE_UNVERIFIED" };
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return { ok: false as const, code: "C0_AUTHORITY_UNVERIFIED" }; }
  const fields = ["FUSIONID", "wixMemberID", "contactID", "provisioningIntentID", "eventID", "lifecycleRevision", "generation",
    "lifecycleState", "eligibilityState", "provisioningComplete", "restrictionState", "evaluatedAt", "requestNonce",
    "requestBodySha256", "fusionIdHmac", "wixMemberIdHmac", "contactIdHmac", "provisioningIntentIdHmac", "eventIdHmac",
    "testerRunRequired", "testerRunActive", "portalEligible"];
  if (!isExactObject(payload, fields)) return { ok: false as const, code: "C0_BOOTSTRAP_RESPONSE_SHAPE_INVALID" };
  const value = payload as EligibilityResponse;
  if (value.wixMemberID !== wixMemberId || value.evaluatedAt !== evaluatedAt || value.requestNonce !== nonce
      || value.requestBodySha256 !== bodyHash || !text(value.FUSIONID) || !text(value.contactID)
      || !text(value.provisioningIntentID) || !text(value.eventID) || !/^(0|[1-9]\d{0,127})$/.test(value.lifecycleRevision)
      || !Number.isSafeInteger(value.generation) || value.generation < 1
      || ![value.fusionIdHmac, value.wixMemberIdHmac, value.contactIdHmac, value.provisioningIntentIdHmac, value.eventIdHmac].every((v) => /^[a-f0-9]{64}$/.test(v))
      || value.lifecycleState !== "CURRENT" || value.eligibilityState !== "ELIGIBLE"
      || value.restrictionState !== "CLEAR" || value.provisioningComplete !== true
      || value.portalEligible !== true || (value.testerRunRequired && !value.testerRunActive)) {
    return { ok: false as const, code: "C0_BOOTSTRAP_AUTHORITY_DENIED" };
  }
  return { ok: true as const, response: value };
}

export async function bootstrapExistingMemberAuthority(input: {
  db: D1; userId: string; secret: string; endpointUrl: string; fetchImpl?: typeof fetch; now?: () => number;
}) {
  const locator = await readLegacyMemberLocator(input.db, input.userId);
  if (!locator) return { ok: false as const, code: "PORTAL_IDENTITY_UNAVAILABLE" };
  const result = await requestC0LegacyBootstrap({ wixMemberId: locator.wixMemberId, secret: input.secret,
    endpointUrl: input.endpointUrl, fetchImpl: input.fetchImpl, now: input.now });
  if (!result.ok) return result;
  const value = result.response;
  const sameOrEmpty = (current: string | null, authoritative: string) => !text(current) || text(current) === authoritative;
  if (value.FUSIONID !== locator.fusionId || value.wixMemberID !== locator.wixMemberId
      || !sameOrEmpty(locator.contactId, value.contactID)
      || !sameOrEmpty(locator.provisioningIntentId, value.provisioningIntentID)
      || !sameOrEmpty(locator.eventId, value.eventID)
      || !sameOrEmpty(locator.lifecycleRevision, value.lifecycleRevision)
      || !sameOrEmpty(locator.fusionIdHmac, value.fusionIdHmac)
      || !sameOrEmpty(locator.wixMemberIdHmac, value.wixMemberIdHmac)
      || !sameOrEmpty(locator.contactIdHmac, value.contactIdHmac)
      || !sameOrEmpty(locator.provisioningIntentIdHmac, value.provisioningIntentIdHmac)
      || !sameOrEmpty(locator.eventIdHmac, value.eventIdHmac)) {
    return { ok: false as const, code: "C0_D1_IDENTITY_CONFLICT" };
  }
  const projected = await bootstrapExistingC0LifecycleProjection(input.db as never, {
    betterAuthUserId: locator.betterAuthUserId, fusionId: value.FUSIONID, wixMemberId: value.wixMemberID,
    contactId: value.contactID, provisioningIntentId: value.provisioningIntentID, eventId: value.eventID,
    fusionIdHmac: value.fusionIdHmac, wixMemberIdHmac: value.wixMemberIdHmac, contactIdHmac: value.contactIdHmac,
    provisioningIntentIdHmac: value.provisioningIntentIdHmac, eventIdHmac: value.eventIdHmac,
    lifecycleRevision: value.lifecycleRevision, generation: value.generation,
    lifecycleState: value.lifecycleState as C0LifecycleSnapshot["lifecycleState"],
    eligibilityState: value.eligibilityState as C0LifecycleSnapshot["eligibilityState"],
    restrictionState: value.restrictionState as C0LifecycleSnapshot["restrictionState"],
    provisioningComplete: value.provisioningComplete,
  }, (input.now ?? Date.now)());
  return projected.ok ? { ok: true as const, code: projected.code }
    : { ok: false as const, code: projected.code };
}

export async function verifyCurrentC0Eligibility(db: D1, binding: EligibilityBinding, secret: string, options: { endpointUrl: string; fetchImpl?: typeof fetch; now?: () => number }) {
  const result = await requestCurrentC0Eligibility({ binding, secret, ...options });
  if (!result.ok) return result;
  const authority = await readC0LifecycleAuthority(db as never, binding.fusionIdHmac) as Record<string, unknown> | undefined;
  const value = result.response;
  const exactD1 = authority?.state === "READY" && authority.lifecycleRevision === binding.lifecycleRevision
    && authority.fusionIdHmac === binding.fusionIdHmac
    && authority.wixMemberIdHmac === binding.wixMemberIdHmac
    && authority.contactIdHmac === binding.contactIdHmac
    && authority.provisioningIntentIdHmac === binding.provisioningIntentIdHmac
    && authority.eventIdHmac === binding.eventIdHmac
    && authority.lifecycleState === value.lifecycleState && authority.eligibilityState === value.eligibilityState
    && authority.restrictionState === value.restrictionState
    && Boolean(authority.provisioningComplete) === value.provisioningComplete
    && Number(authority.generation) === binding.generation;
  if (!exactD1) return { ok: false as const, code: "C0_D1_AUTHORITY_MISMATCH" };
  return { ok: true as const, response: value, receivedAt: result.receivedAt };
}

export async function requireCurrentPortalAuthority(db: D1, userId: string, secret: string, options: { endpointUrl: string; fetchImpl?: typeof fetch; now?: () => number }) {
  let binding = await getEligibilityBinding(db, userId);
  if (!binding) {
    const bootstrap = await bootstrapExistingMemberAuthority({ db, userId, secret, ...options });
    if (!bootstrap.ok) return { ok: false as const, code: "PORTAL_IDENTITY_UNAVAILABLE" };
    binding = await getEligibilityBinding(db, userId);
  }
  if (!binding) return { ok: false as const, code: "PORTAL_IDENTITY_UNAVAILABLE" };
  const authority = await verifyCurrentC0Eligibility(db, binding, secret, options);
  if (!authority.ok || authority.response.portalEligible !== true) return { ok: false as const, code: "PORTAL_AUTHORITY_DENIED" };
  return { ok: true as const, binding, response: authority.response, authorizationCheckedAt: authority.receivedAt };
}

export type SessionAuthorizationTicket = {
  userId: string;
  actionId: string;
  fusionIdHmac: string;
  lifecycleRevision: string;
  generation: number;
  payloadSha256: string;
};

export type SessionAuthorityCoordinator = {
  authorize(userId: string): Promise<SessionAuthorizationTicket | undefined>;
  complete(ticket: SessionAuthorizationTicket, createdUserId: string): Promise<boolean>;
  reconcile(ticket: SessionAuthorizationTicket): Promise<void>;
};

export function createSessionAuthorityCheck(db: D1, secret: string, endpointUrl: string): SessionAuthorityCoordinator {
  const markReconciliation = async (ticket: SessionAuthorizationTicket) => {
    try {
      await markPortalAuthorizationActionForReconciliation(db as never, {
        actionId: ticket.actionId,
        payloadSha256: ticket.payloadSha256,
      });
    } catch { /* an unresolved D1 claim stays fail closed */ }
  };

  return {
    async authorize(userId) {
      const authority = await requireCurrentPortalAuthority(db, userId, secret, { endpointUrl });
      if (!authority.ok || Date.now() - authority.response.evaluatedAt > C0_ELIGIBILITY_MAX_AGE_MS) return undefined;
      const actionId = `session_${hex(randomBytes(16))}`;
      const payloadSha256 = sha256(JSON.stringify([
        "SESSION_CREATE_V1", authority.binding.fusionIdHmac,
        authority.response.lifecycleRevision, authority.response.generation,
      ]));
      const begun = await beginPortalAuthorizationAction(db as never, {
        actionId,
        fusionIdHmac: authority.binding.fusionIdHmac,
        lifecycleRevision: authority.response.lifecycleRevision,
        generation: authority.response.generation,
        operation: "SESSION_CREATE",
        payloadSha256,
      });
      if (!begun.ok || begun.code !== "ACTION_AUTHORIZED") return undefined;
      return {
        userId,
        actionId,
        fusionIdHmac: authority.binding.fusionIdHmac,
        lifecycleRevision: authority.response.lifecycleRevision,
        generation: authority.response.generation,
        payloadSha256,
      };
    },
    async complete(ticket, createdUserId) {
      if (!ticket?.actionId || ticket.userId !== createdUserId) {
        await markReconciliation(ticket);
        return false;
      }
      const completed = await completePortalAuthorizationAction(db as never, {
        actionId: ticket.actionId,
        payloadSha256: ticket.payloadSha256,
      });
      if (!completed.ok || completed.code !== "ACTION_COMPLETED") {
        await markReconciliation(ticket);
        return false;
      }
      return true;
    },
    reconcile: markReconciliation,
  };
}
