import {
  acknowledgeHoldProjection,
  claimPostScreenProgression,
  completeProvisioning,
  createSubjectAndClaimScreening,
  recordHoldBeforeProgression,
  recordScreeningClear,
  recordScreeningUnknown,
} from "./part1-journal";
import {
  beginC0LifecycleChange,
  beginPortalAuthorizationAction,
  commitC0LifecycleChange,
  completePortalAuthorizationAction,
  markC0LifecycleChangeForReconciliation,
  markPortalAuthorizationActionForReconciliation,
} from "./c0-lifecycle-journal";

export const C0_LIFECYCLE_COMMAND_PATH = "/api/internal/c0/lifecycle-command";
export const C0_LIFECYCLE_COMMAND_SECRET = "C0_LIFECYCLE_COMMAND_HMAC_SECRET";
const MAX_SKEW_MS = 5 * 60 * 1000;
const SIGNATURE_DOMAIN = "GF-C0-LIFECYCLE-COMMAND-V1";
const HEADER_NAMES = ["X-GF-Timestamp", "X-GF-Nonce", "X-GF-Body-SHA256", "X-GF-Signature"];
const OPERATIONS = new Set([
  "CLAIM_SCREENING", "SCREENING_CLEAR", "SCREENING_UNKNOWN", "RECORD_HOLD", "ACK_HOLD_PROJECTION",
  "CLAIM_PROGRESSION", "PROVISIONING_COMPLETE", "BEGIN_C0_LIFECYCLE_CHANGE", "COMMIT_C0_LIFECYCLE_CHANGE",
  "MARK_C0_LIFECYCLE_RECONCILIATION", "BEGIN_PORTAL_AUTHORIZATION_ACTION",
  "COMPLETE_PORTAL_AUTHORIZATION_ACTION", "MARK_PORTAL_AUTHORIZATION_ACTION_RECONCILIATION",
]);
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

async function sha256Hex(value: string) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function verifySignature(secret: string, request: Request, rawBody: string, now: number) {
  const headers = Object.fromEntries(HEADER_NAMES.map((name) => [name, request.headers.get(name) || ""]));
  const timestamp = headers["X-GF-Timestamp"];
  const nonce = headers["X-GF-Nonce"];
  const bodyHash = headers["X-GF-Body-SHA256"];
  const signature = headers["X-GF-Signature"];
  const parsed = Number(timestamp);
  if (!secret || !/^\d{13}$/.test(timestamp) || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(bodyHash) || !/^[a-f0-9]{64}$/.test(signature) || !Number.isSafeInteger(parsed) || Math.abs(now - parsed) > MAX_SKEW_MS) return false;
  if (await sha256Hex(rawBody) !== bodyHash) return false;
  const canonical = [SIGNATURE_DOMAIN, "POST", C0_LIFECYCLE_COMMAND_PATH, timestamp, nonce, bodyHash].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical)));
  let difference = expected.length ^ signature.length;
  for (let i = 0; i < Math.max(expected.length, signature.length); i += 1) difference |= (expected.charCodeAt(i) || 0) ^ (signature.charCodeAt(i) || 0);
  return difference === 0;
}

async function reserveNonce(db: D1Database, nonce: string, expiresAt: number, now: number) {
  try {
    await db.prepare("DELETE FROM c0_command_nonces WHERE expires_at <= ?1").bind(now).run();
    const inserted = await db.prepare(`INSERT INTO c0_command_nonces(nonce, expires_at) VALUES (?1, ?2)
      ON CONFLICT(nonce) DO NOTHING RETURNING nonce`).bind(nonce, expiresAt).first<{ nonce: string }>();
    return inserted?.nonce === nonce;
  } catch { return false; }
}

function validKeys(body: Record<string, unknown>, operation: string) {
  const allowed: Record<string, string[]> = {
    CLAIM_SCREENING: ["operation", "submissionIdHmac", "requestDigestHmac", "commandId"],
    SCREENING_CLEAR: ["operation", "subjectId", "screeningClaimId", "commandId"],
    SCREENING_UNKNOWN: ["operation", "subjectId", "screeningClaimId", "commandId"],
    RECORD_HOLD: ["operation", "subjectId", "commandId"],
    ACK_HOLD_PROJECTION: ["operation", "holdId", "revision", "wixProjectionId", "commandId"],
    CLAIM_PROGRESSION: ["operation", "subjectId", "submissionIdHmac", "requestDigestHmac", "commandId"],
    PROVISIONING_COMPLETE: ["operation", "subjectId", "commandId"],
    BEGIN_C0_LIFECYCLE_CHANGE: ["operation", "fusionIdHmac", "expectedRevision", "payloadSha256", "initialize", "commandId"],
    COMMIT_C0_LIFECYCLE_CHANGE: ["operation", "commandId", "payloadSha256", "snapshot"],
    MARK_C0_LIFECYCLE_RECONCILIATION: ["operation", "fusionIdHmac", "commandId", "payloadSha256"],
    BEGIN_PORTAL_AUTHORIZATION_ACTION: ["operation", "actionId", "fusionIdHmac", "lifecycleRevision", "generation", "actionType", "payloadSha256", "commandId"],
    COMPLETE_PORTAL_AUTHORIZATION_ACTION: ["operation", "actionId", "payloadSha256", "commandId"],
    MARK_PORTAL_AUTHORIZATION_ACTION_RECONCILIATION: ["operation", "actionId", "payloadSha256", "commandId"],
  };
  if (!OPERATIONS.has(operation) || !Object.keys(body).every((key) => allowed[operation]?.includes(key))) return false;
  if (operation === "CLAIM_PROGRESSION") {
    const bySubject = typeof body.subjectId === "string" && !("submissionIdHmac" in body) && !("requestDigestHmac" in body);
    const bySubmission = !("subjectId" in body) && typeof body.submissionIdHmac === "string" && typeof body.requestDigestHmac === "string";
    return bySubject !== bySubmission;
  }
  if (operation === "BEGIN_C0_LIFECYCLE_CHANGE" && "initialize" in body && typeof body.initialize !== "boolean") return false;
  if (operation === "COMMIT_C0_LIFECYCLE_CHANGE") {
    const snapshot = body.snapshot;
    const snapshotKeys = ["fusionIdHmac", "wixMemberIdHmac", "contactIdHmac", "provisioningIntentIdHmac", "eventIdHmac", "lifecycleRevision", "generation", "lifecycleState", "eligibilityState", "restrictionState", "provisioningComplete"];
    return object(snapshot) && Object.keys(snapshot).length === snapshotKeys.length
      && Object.keys(snapshot).every((key) => snapshotKeys.includes(key));
  }
  if (operation === "BEGIN_PORTAL_AUTHORIZATION_ACTION" && typeof body.actionType !== "string") return false;
  return true;
}

export async function handlePart1LifecycleCommand(request: Request, db: D1Database, secret: string, now = Date.now()) {
  if (request.method !== "POST" || new URL(request.url).pathname !== C0_LIFECYCLE_COMMAND_PATH) return Response.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
  const rawBody = await request.text();
  if (rawBody.length > 4096) return Response.json({ ok: false, code: "INVALID_COMMAND" }, { status: 400 });
  const nonce = request.headers.get("X-GF-Nonce") || "";
  if (!(await verifySignature(secret, request, rawBody, now)) || !(await reserveNonce(db, nonce, now + MAX_SKEW_MS, now))) return Response.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  let body: Record<string, unknown>;
  try { const parsed: unknown = JSON.parse(rawBody); if (!object(parsed)) throw new Error(); body = parsed; }
  catch { return Response.json({ ok: false, code: "INVALID_COMMAND" }, { status: 400 }); }
  const operation = text(body.operation);
  if (!validKeys(body, operation) || !/^[A-Za-z0-9_-]{16,128}$/.test(text(body.commandId))) return Response.json({ ok: false, code: "INVALID_COMMAND" }, { status: 400 });
  const commandId = text(body.commandId);
  let result;
  switch (operation) {
    case "CLAIM_SCREENING":
      if (!/^[a-f0-9]{64}$/i.test(text(body.submissionIdHmac)) || !/^[a-f0-9]{64}$/i.test(text(body.requestDigestHmac))) return Response.json({ ok: false, code: "INVALID_COMMAND" }, { status: 400 });
      result = await createSubjectAndClaimScreening(db, { submissionIdHmac: text(body.submissionIdHmac), requestDigestHmac: text(body.requestDigestHmac), commandId, now });
      break;
    case "SCREENING_CLEAR": result = await recordScreeningClear(db, { subjectId: text(body.subjectId), screeningClaimId: text(body.screeningClaimId), commandId, now }); break;
    case "SCREENING_UNKNOWN": result = await recordScreeningUnknown(db, { subjectId: text(body.subjectId), screeningClaimId: text(body.screeningClaimId), commandId, now }); break;
    case "RECORD_HOLD": result = await recordHoldBeforeProgression(db, { subjectId: text(body.subjectId), commandId, now }); break;
    case "ACK_HOLD_PROJECTION": result = await acknowledgeHoldProjection(db, { holdId: text(body.holdId), revision: Number(body.revision), wixProjectionId: text(body.wixProjectionId), commandId, now }); break;
    case "CLAIM_PROGRESSION": result = await claimPostScreenProgression(db, {
      ...(typeof body.subjectId === "string" ? { subjectId: text(body.subjectId) } : {}),
      ...(typeof body.submissionIdHmac === "string" ? { submissionIdHmac: text(body.submissionIdHmac) } : {}),
      ...(typeof body.requestDigestHmac === "string" ? { requestDigestHmac: text(body.requestDigestHmac) } : {}),
      commandId, now,
    }); break;
    case "PROVISIONING_COMPLETE": result = await completeProvisioning(db, { subjectId: text(body.subjectId), commandId, now }); break;
    case "BEGIN_C0_LIFECYCLE_CHANGE": result = await beginC0LifecycleChange(db, {
      fusionIdHmac: text(body.fusionIdHmac), expectedRevision: text(body.expectedRevision),
      payloadSha256: text(body.payloadSha256), commandId,
      ...(typeof body.initialize === "boolean" ? { initialize: body.initialize } : {}), now,
    }); break;
    case "COMMIT_C0_LIFECYCLE_CHANGE": result = await commitC0LifecycleChange(db, {
      commandId, payloadSha256: text(body.payloadSha256), snapshot: body.snapshot as never, now,
    }); break;
    case "MARK_C0_LIFECYCLE_RECONCILIATION": result = await markC0LifecycleChangeForReconciliation(db, {
      fusionIdHmac: text(body.fusionIdHmac), commandId, payloadSha256: text(body.payloadSha256), now,
    }); break;
    case "BEGIN_PORTAL_AUTHORIZATION_ACTION": result = await beginPortalAuthorizationAction(db, {
      actionId: text(body.actionId), fusionIdHmac: text(body.fusionIdHmac),
      lifecycleRevision: text(body.lifecycleRevision), generation: Number(body.generation),
      operation: text(body.actionType), payloadSha256: text(body.payloadSha256), now,
    }); break;
    case "COMPLETE_PORTAL_AUTHORIZATION_ACTION": result = await completePortalAuthorizationAction(db, {
      actionId: text(body.actionId), payloadSha256: text(body.payloadSha256), now,
    }); break;
    case "MARK_PORTAL_AUTHORIZATION_ACTION_RECONCILIATION": result = await markPortalAuthorizationActionForReconciliation(db, {
      actionId: text(body.actionId), payloadSha256: text(body.payloadSha256), now,
    }); break;
    default: return Response.json({ ok: false, code: "INVALID_COMMAND" }, { status: 400 });
  }
  return Response.json(result, { status: result.ok ? 200 : result.code === "INVALID_COMMAND" ? 400 : 409 });
}
