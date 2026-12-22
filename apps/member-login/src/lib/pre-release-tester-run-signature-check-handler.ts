import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const TESTER_RUN_SIGNATURE_CHECK_PATH = "/api/internal/c0/pre-release-tester-run-signature-check";
export const TESTER_RUN_SIGNATURE_CHECK_REQUEST_DOMAIN = "GF-C0-TESTER-RUN-DIAGNOSTIC-REQUEST-V1";
export const TESTER_RUN_SIGNATURE_CHECK_RESPONSE_DOMAIN = "GF-C0-TESTER-RUN-DIAGNOSTIC-RESPONSE-V1";
const EXPECTED_HOST = "portal.gymfusion.com.au";
const CLOCK_SKEW_MS = 30_000;
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const hmac = (secret: string, value: string) => createHmac("sha256", secret).update(value, "utf8").digest("hex");
const equalHex = (left: string, right: string) => {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
};

function signedResponse(secret: string, body: string, timestamp: string, nonce: string, requestBodyHash: string) {
  const bodyHash = sha256(body);
  const canonical = [TESTER_RUN_SIGNATURE_CHECK_RESPONSE_DOMAIN, "POST", TESTER_RUN_SIGNATURE_CHECK_PATH,
    timestamp, nonce, requestBodyHash, bodyHash].join("\n");
  return new Response(body, { status: 200, headers: {
    "content-type": "application/json", "cache-control": "no-store",
    "X-GF-Timestamp": timestamp, "X-GF-Request-Nonce": nonce,
    "X-GF-Request-Body-SHA256": requestBodyHash, "X-GF-Body-SHA256": bodyHash,
    "X-GF-Signature": hmac(secret, canonical),
  } });
}

export async function handleTesterRunSignatureCheck(request: Request, secret: string, now = Date.now()): Promise<Response> {
  let url: URL;
  try { url = new URL(request.url); } catch { return new Response("", { status: 404 }); }
  if (request.method !== "POST" || url.protocol !== "https:" || url.hostname !== EXPECTED_HOST
      || url.pathname !== TESTER_RUN_SIGNATURE_CHECK_PATH || url.search || url.hash) {
    return new Response("", { status: 404, headers: { "cache-control": "no-store" } });
  }
  if (typeof secret !== "string" || secret.trim().length < 32) {
    return Response.json({ ok: false, code: "UNAVAILABLE" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  const raw = await request.text();
  if (raw.length > 512) return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 413, headers: { "cache-control": "no-store" } });
  const timestamp = request.headers.get("X-GF-Timestamp") || "";
  const nonce = request.headers.get("X-GF-Nonce") || "";
  const bodyHash = request.headers.get("X-GF-Body-SHA256") || "";
  const signature = request.headers.get("X-GF-Signature") || "";
  const parsedTime = Number(timestamp);
  if (!/^\d{13}$/.test(timestamp) || !Number.isSafeInteger(parsedTime) || Math.abs(now - parsedTime) > CLOCK_SKEW_MS
      || !/^[a-f0-9]{32}$/.test(nonce) || !equalHex(bodyHash, sha256(raw))) {
    return Response.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401, headers: { "cache-control": "no-store" } });
  }
  const canonical = [TESTER_RUN_SIGNATURE_CHECK_REQUEST_DOMAIN, "POST", TESTER_RUN_SIGNATURE_CHECK_PATH,
    timestamp, nonce, bodyHash].join("\n");
  if (!equalHex(signature, hmac(secret, canonical))) {
    return Response.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401, headers: { "cache-control": "no-store" } });
  }
  let input: unknown;
  try { input = JSON.parse(raw); } catch { input = null; }
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).length !== 2 || !Object.keys(input).every((key) => ["operation", "challenge"].includes(key))
      || (input as Record<string, unknown>).operation !== "VERIFY_SIGNING_COMPATIBILITY"
      || typeof (input as Record<string, unknown>).challenge !== "string"
      || !/^[a-f0-9]{64}$/.test((input as Record<string, string>).challenge)) {
    return Response.json({ ok: false, code: "INVALID_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } });
  }
  const challengeDigest = sha256((input as Record<string, string>).challenge);
  return signedResponse(secret, JSON.stringify({ ok: true, result: { state: "VERIFIED", challengeDigest } }),
    String(now), nonce, bodyHash);
}
