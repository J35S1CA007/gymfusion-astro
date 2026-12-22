import { readC0LifecycleAuthority, type C0LifecycleD1 } from "./c0-lifecycle-journal";

export const C0_LIFECYCLE_READBACK_PATH = "/api/internal/c0/lifecycle-readback";
export const C0_LIFECYCLE_READBACK_SECRET = "C0_LIFECYCLE_READBACK_HMAC_SECRET";
const REQUEST_DOMAIN = "GF-C0-LIFECYCLE-READBACK-REQUEST-V1";
const RESPONSE_DOMAIN = "GF-C0-LIFECYCLE-READBACK-RESPONSE-V1";
const MAX_SKEW_MS = 30_000;
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
const digest = async (value: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));

async function mac(secret: string, value: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

function equal(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

async function verifyRequest(request: Request, body: string, secret: string, now: number) {
  const timestamp = request.headers.get("X-GF-Timestamp") || "";
  const nonce = request.headers.get("X-GF-Nonce") || "";
  const bodyHash = request.headers.get("X-GF-Body-SHA256") || "";
  const signature = request.headers.get("X-GF-Signature") || "";
  const parsed = Number(timestamp);
  if (!/^\d{13}$/.test(timestamp) || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(bodyHash)
      || !/^[a-f0-9]{64}$/.test(signature) || !Number.isSafeInteger(parsed) || Math.abs(now - parsed) > MAX_SKEW_MS
      || await digest(body) !== bodyHash) return null;
  const canonical = [REQUEST_DOMAIN, "POST", C0_LIFECYCLE_READBACK_PATH, timestamp, nonce, bodyHash].join("\n");
  return equal(await mac(secret, canonical), signature) ? { timestamp, nonce, bodyHash } : null;
}

export async function handleC0LifecycleReadback(request: Request, db: C0LifecycleD1, secret: string, now = Date.now()) {
  if (request.method !== "POST" || new URL(request.url).pathname !== C0_LIFECYCLE_READBACK_PATH) return Response.json({ ok: false }, { status: 404 });
  const body = await request.text();
  if (body.length > 512 || !secret) return Response.json({ ok: false }, { status: 401 });
  const verified = await verifyRequest(request, body, secret, now);
  if (!verified) return Response.json({ ok: false }, { status: 401 });
  const nonceClaim = await db.prepare(`INSERT INTO c0_command_nonces(nonce, expires_at) VALUES (?1, ?2)
    ON CONFLICT(nonce) DO NOTHING RETURNING nonce`).bind(verified.nonce, now + MAX_SKEW_MS).first<{ nonce: string }>();
  if (!nonceClaim) return Response.json({ ok: false }, { status: 401 });
  let input: unknown;
  try { input = JSON.parse(body); } catch { return Response.json({ ok: false }, { status: 400 }); }
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !["fusionIdHmac", "FUSIONID"].includes(key))
      || ![1, 2].includes(Object.keys(input).length)
      || !/^[a-f0-9]{64}$/.test(String((input as { fusionIdHmac?: unknown }).fusionIdHmac || ""))
      || ("FUSIONID" in input && (typeof (input as { FUSIONID?: unknown }).FUSIONID !== "string" || !(input as { FUSIONID: string }).FUSIONID.trim()))) return Response.json({ ok: false }, { status: 400 });
  const fusionIdHmac = String((input as { fusionIdHmac: string }).fusionIdHmac);
  const authority = await readC0LifecycleAuthority(db, fusionIdHmac);
  const fusionId = String((input as { FUSIONID?: string }).FUSIONID || "");
  const mapping = fusionId ? await db.prepare("SELECT 1 AS present FROM better_auth_identity_mapping WHERE fusion_id = ?1 LIMIT 1").bind(fusionId).first() : undefined;
  const responseBody = JSON.stringify({ ok: true, authority: authority || null, identityMappingPresent: Boolean(mapping), evaluatedAt: now, requestNonce: verified.nonce, requestBodySha256: verified.bodyHash });
  const responseTimestamp = String(now);
  const responseBodyHash = await digest(responseBody);
  const canonical = [RESPONSE_DOMAIN, "POST", C0_LIFECYCLE_READBACK_PATH, responseTimestamp, verified.nonce, verified.bodyHash, responseBodyHash].join("\n");
  const signature = await mac(secret, canonical);
  return new Response(responseBody, { status: 200, headers: {
    "content-type": "application/json",
    "X-GF-Timestamp": responseTimestamp,
    "X-GF-Request-Nonce": verified.nonce,
    "X-GF-Request-Body-SHA256": verified.bodyHash,
    "X-GF-Body-SHA256": responseBodyHash,
    "X-GF-Signature": signature,
    "cache-control": "no-store",
  } });
}
