import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  claimTesterApplicant,
  claimTesterRunOperation,
  completeTesterRunOperation,
  markTesterApplicantRevoked,
  markTesterRunOperationReconciliation,
  reserveTesterRunRequestNonce,
} from "./pre-release-tester-run-claims.ts";

export const TESTER_RUN_CLAIMS_PATH = "/api/internal/c0/pre-release-tester-run-claims";
export const TESTER_RUN_CLAIMS_REQUEST_DOMAIN = "GF-C0-TESTER-RUN-CLAIMS-REQUEST-V1";
export const TESTER_RUN_CLAIMS_RESPONSE_DOMAIN = "GF-C0-TESTER-RUN-CLAIMS-RESPONSE-V1";
export const TESTER_RUN_DIAGNOSTIC_REQUEST_DOMAIN = "GF-C0-TESTER-RUN-DIAGNOSTIC-REQUEST-V1";
export const TESTER_RUN_DIAGNOSTIC_RESPONSE_DOMAIN = "GF-C0-TESTER-RUN-DIAGNOSTIC-RESPONSE-V1";
const CLOCK_SKEW_MS = 30_000;
const text = (value: unknown) => value == null ? "" : String(value).trim();
const sha256 = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");
const sign = (secret: string, value: string) => createHmac("sha256", secret).update(value, "utf8").digest("hex");

function signedSuccess(secret: string, body: string, timestamp: string, nonce: string, requestBodyHash: string, responseDomain = TESTER_RUN_CLAIMS_RESPONSE_DOMAIN): Response {
  const bodyHash = sha256(body);
  const canonical = [responseDomain, "POST", TESTER_RUN_CLAIMS_PATH, timestamp, nonce, requestBodyHash, bodyHash].join("\n");
  return new Response(body, { status: 200, headers: {
    "content-type": "application/json", "cache-control": "no-store",
    "X-GF-Timestamp": timestamp, "X-GF-Request-Nonce": nonce,
    "X-GF-Request-Body-SHA256": requestBodyHash, "X-GF-Body-SHA256": bodyHash,
    "X-GF-Signature": sign(secret, canonical),
  } });
}

function safeEqual(left: string, right: string) {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

export async function handleTesterRunClaims(request: Request, db: D1Database, secret: string, now = Date.now()): Promise<Response> {
  if (request.method !== "POST" || new URL(request.url).pathname !== TESTER_RUN_CLAIMS_PATH) return new Response("", { status: 404 });
  if (!text(secret) || !db) return Response.json({ ok: false, code: "UNAVAILABLE" }, { status: 503, headers: { "cache-control": "no-store" } });
  const raw = await request.text();
  if (raw.length > 4096) return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 413, headers: { "cache-control": "no-store" } });
  const timestamp = request.headers.get("X-GF-Timestamp") || "";
  const nonce = request.headers.get("X-GF-Nonce") || "";
  const bodyHash = request.headers.get("X-GF-Body-SHA256") || "";
  const signature = request.headers.get("X-GF-Signature") || "";
  const time = Number(timestamp);
  if (!/^\d{13}$/.test(timestamp) || !Number.isSafeInteger(time) || Math.abs(now - time) > CLOCK_SKEW_MS
    || !/^[a-f0-9]{32}$/.test(nonce) || !safeEqual(bodyHash, sha256(raw))) {
    return Response.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401, headers: { "cache-control": "no-store" } });
  }
  let input: Record<string, unknown>;
  try { input = JSON.parse(raw); } catch { return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } }); }
  if (!input || typeof input !== "object" || Array.isArray(input)) return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } });
  const operation = text(input.operation);
  const diagnostic = operation === "VERIFY_SIGNING_COMPATIBILITY";
  const requestDomain = diagnostic ? TESTER_RUN_DIAGNOSTIC_REQUEST_DOMAIN : TESTER_RUN_CLAIMS_REQUEST_DOMAIN;
  const responseDomain = diagnostic ? TESTER_RUN_DIAGNOSTIC_RESPONSE_DOMAIN : TESTER_RUN_CLAIMS_RESPONSE_DOMAIN;
  const canonical = [requestDomain, "POST", TESTER_RUN_CLAIMS_PATH, timestamp, nonce, bodyHash].join("\n");
  if (!safeEqual(signature, sign(secret, canonical))) return Response.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401, headers: { "cache-control": "no-store" } });
  const nonceDigest = sha256(nonce);
  // This signed challenge is deliberately read-only and is handled before
  // replay-nonce reservation. It validates paired credentials without writing
  // D1 state, so repeated diagnostics cannot consume a claim or nonce.
  if (operation === "VERIFY_SIGNING_COMPATIBILITY") {
    if (Object.keys(input).length !== 2 || Object.keys(input).some((key) => !["operation", "challenge"].includes(key))
      || typeof input.challenge !== "string" || !/^[a-f0-9]{64}$/.test(input.challenge)) {
      return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    return signedSuccess(secret, JSON.stringify({ ok: true, result: { state: "VERIFIED", challengeDigest: sha256(input.challenge) } }), String(now), nonce, bodyHash, responseDomain);
  }
  if (!(await reserveTesterRunRequestNonce(db, nonceDigest, time + CLOCK_SKEW_MS, now))) return Response.json({ ok: false, code: "REPLAYED_REQUEST" }, { status: 409, headers: { "cache-control": "no-store" } });
  let result: unknown;
  switch (operation) {
    case "CLAIM_ACTIVE_APPLICANT": {
      const allowed = ["operation", "applicantEmailHmac", "runID", "issuedAt", "expiresAt"];
      if (Object.keys(input).some((key) => !allowed.includes(key)) || Object.keys(input).length !== allowed.length) break;
      result = await claimTesterApplicant(db, { applicantEmailHmac: text(input.applicantEmailHmac), runID: text(input.runID), issuedAt: Number(input.issuedAt), expiresAt: Number(input.expiresAt), now });
      break;
    }
    case "MARK_APPLICANT_REVOKED": {
      const allowed = ["operation", "applicantEmailHmac", "runID"];
      if (Object.keys(input).some((key) => !allowed.includes(key)) || Object.keys(input).length !== allowed.length) break;
      result = { ok: await markTesterApplicantRevoked(db, { applicantEmailHmac: text(input.applicantEmailHmac), runID: text(input.runID), now }) };
      break;
    }
    case "CLAIM_OPERATION": {
      const allowed = ["operation", "runID", "operationKey", "payloadSha256", "expiresAt"];
      if (Object.keys(input).some((key) => !allowed.includes(key)) || Object.keys(input).length !== allowed.length) break;
      result = await claimTesterRunOperation(db, { runID: text(input.runID), operationKey: text(input.operationKey), requestNonceDigest: nonceDigest,
        payloadSha256: text(input.payloadSha256), now, expiresAt: Number(input.expiresAt) });
      break;
    }
    case "COMPLETE_OPERATION":
    case "RECONCILIATION_REQUIRED": {
      const allowed = ["operation", "runID", "operationKey", "payloadSha256"];
      if (Object.keys(input).some((key) => !allowed.includes(key)) || Object.keys(input).length !== allowed.length) break;
      const common = { runID: text(input.runID), operationKey: text(input.operationKey), payloadSha256: text(input.payloadSha256), now };
      result = { ok: operation === "COMPLETE_OPERATION" ? await completeTesterRunOperation(db, common) : await markTesterRunOperationReconciliation(db, common) };
      break;
    }
    default: break;
  }
  if (result === undefined) return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } });
  return signedSuccess(secret, JSON.stringify({ ok: true, result }), String(now), nonce, bodyHash);
}
