export const PUBLIC_EOI_ORIGIN = "https://eoi.gymfusion.com.au";
export const TESTER_ACTIVATE_PATH = "/api/tester/activate";
export const TESTER_SESSION_PATH = "/api/tester/session";
export const TESTER_PART1_PROXY_PATH = "/api/tester/part1-submit";
export const C0_ACTIVATION_PATH = "/_functions/member_login_pre_release_tester_activation_redeem";
export const C0_ACTIVATION_URL = `https://www.gymfusion.com.au${C0_ACTIVATION_PATH}`;
export const WIX_PART1_URL = "https://www.gymfusion.com.au/_functions/eoi_part1_submit";
export const ACTIVATION_REQUEST_DOMAIN = "GF-EOI-TESTER-ACTIVATION-REQUEST-V1";
export const ACTIVATION_RESPONSE_DOMAIN = "GF-EOI-TESTER-ACTIVATION-RESPONSE-V1";
export const ACTIVATION_SECRET_NAME = "EOI_C0_TESTER_ACTIVATION_HMAC_SECRET";
export const COOKIE_SEAL_SECRET_NAME = "EOI_TESTER_RUN_COOKIE_SEAL_SECRET";
export const TESTER_COOKIE_NAME = "__Host-GFPreReleaseTester";
export const MAX_TESTER_RUN_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 30_000;
const MAX_ACTIVATION_BODY = 1024;
const MAX_PART1_BODY = 256 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers: { "cache-control": "no-store", "pragma": "no-cache", ...headers } });
const b64urlEncode = (bytes) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};
const b64urlDecode = (value) => {
  const normalized = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};
const hex = (bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256 = async (cryptoImpl, value) => hex(await cryptoImpl.subtle.digest("SHA-256", encoder.encode(value)));
const importHmac = async (cryptoImpl, secret) => {
  const bytes = encoder.encode(String(secret));
  if (bytes.byteLength < 32) throw new Error("INVALID_KEY");
  return cryptoImpl.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
};
const hmac = async (cryptoImpl, secret, value) => hex(await cryptoImpl.subtle.sign("HMAC", await importHmac(cryptoImpl, secret), encoder.encode(value)));

async function signedC0Request({ cryptoImpl, secret, body, now, nonce }) {
  const timestamp = String(now);
  const bodyHash = await sha256(cryptoImpl, body);
  const canonical = [ACTIVATION_REQUEST_DOMAIN, "POST", C0_ACTIVATION_PATH, timestamp, nonce, bodyHash].join("\n");
  return {
    "content-type": "application/json",
    "cache-control": "no-store",
    "X-GF-Timestamp": timestamp,
    "X-GF-Nonce": nonce,
    "X-GF-Body-SHA256": bodyHash,
    "X-GF-Signature": await hmac(cryptoImpl, secret, canonical),
  };
}

async function verifyC0Response({ cryptoImpl, secret, response, rawBody, requestBody, requestNonce, now }) {
  const timestamp = response.headers.get("X-GF-Timestamp") || "";
  const nonce = response.headers.get("X-GF-Nonce") || "";
  const requestHash = response.headers.get("X-GF-Request-Body-SHA256") || "";
  const bodyHash = response.headers.get("X-GF-Body-SHA256") || "";
  const signature = response.headers.get("X-GF-Signature") || "";
  const time = Number(timestamp);
  if (!response.ok || !/^\d{13}$/.test(timestamp) || !Number.isSafeInteger(time) || Math.abs(now - time) > CLOCK_SKEW_MS
    || nonce !== requestNonce || requestHash !== await sha256(cryptoImpl, requestBody)
    || bodyHash !== await sha256(cryptoImpl, rawBody) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const canonical = [ACTIVATION_RESPONSE_DOMAIN, "POST", C0_ACTIVATION_PATH, timestamp, nonce, requestHash, bodyHash].join("\n");
  return signature === await hmac(cryptoImpl, secret, canonical);
}

async function sealSession({ cryptoImpl, secret, payload }) {
  const keyBytes = b64urlDecode(secret);
  if (keyBytes.byteLength !== 32) throw new Error("INVALID_KEY");
  const key = await cryptoImpl.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const iv = cryptoImpl.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(payload));
  const ciphertext = await cryptoImpl.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(TESTER_COOKIE_NAME) }, key, plaintext);
  return `v1.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ciphertext))}`;
}

async function openSession({ cryptoImpl, secret, value, now }) {
  try {
    const parts = String(value || "").split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return null;
    const keyBytes = b64urlDecode(secret);
    if (keyBytes.byteLength !== 32) return null;
    const key = await cryptoImpl.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
    const plaintext = await cryptoImpl.subtle.decrypt({ name: "AES-GCM", iv: b64urlDecode(parts[1]), additionalData: encoder.encode(TESTER_COOKIE_NAME) }, key, b64urlDecode(parts[2]));
    const payload = JSON.parse(decoder.decode(plaintext));
    const expiresAt = Date.parse(payload?.expiresAt);
    if (payload?.v !== 1 || !/^[A-Za-z0-9_-]{1,80}$/.test(String(payload.runID || ""))
      || !/^[a-f0-9]{64}$/.test(String(payload.token || "")) || !Number.isFinite(expiresAt) || expiresAt <= now) return null;
    return { runID: payload.runID, token: payload.token, expiresAt };
  } catch {
    return null;
  }
}

function getCookie(request, name = TESTER_COOKIE_NAME) {
  const header = request.headers.get("Cookie") || "";
  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0 || item.slice(0, separator).trim() !== name) continue;
    return item.slice(separator + 1).trim();
  }
  return "";
}

function cookieHeader(value, maxAge) {
  return `${TESTER_COOKIE_NAME}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAge))}; Secure; HttpOnly; SameSite=Strict`;
}

function sameOriginMutation(request, expectedOrigin) {
  const site = request.headers.get("Sec-Fetch-Site");
  return request.headers.get("Origin") === expectedOrigin
    && (!site || site === "same-origin")
    && /^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || "");
}

function wrongHost(request, expectedOrigin) {
  return new URL(request.url).origin !== expectedOrigin;
}

export function createPublicEoiTesterWorker({
  fetchImpl = fetch,
  cryptoImpl = crypto,
  now = () => Date.now(),
  expectedOrigin = PUBLIC_EOI_ORIGIN,
  activationUrl = C0_ACTIVATION_URL,
  part1Url = WIX_PART1_URL,
} = {}) {
  return async function fetchRequest(request, env) {
    const url = new URL(request.url);
    if (url.pathname === TESTER_ACTIVATE_PATH) {
      if (request.method !== "POST") return json({ ok: false }, 405, { allow: "POST" });
      if (wrongHost(request, expectedOrigin) || !sameOriginMutation(request, expectedOrigin)) return json({ ok: false }, 403);
      const raw = await request.text();
      if (raw.length > MAX_ACTIVATION_BODY) return json({ ok: false }, 413);
      let input;
      try { input = JSON.parse(raw); } catch { return json({ ok: false }, 400); }
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1
        || Object.keys(input)[0] !== "activationCode" || !/^[A-Za-z0-9_-]{43}$/.test(String(input.activationCode || ""))) return json({ ok: false }, 400);
      const activationSecret = String(env?.[ACTIVATION_SECRET_NAME] || "");
      const sealSecret = String(env?.[COOKIE_SEAL_SECRET_NAME] || "");
      if (!activationSecret || !sealSecret) return json({ ok: false }, 503);
      const nowValue = now();
      const nonce = hex(cryptoImpl.getRandomValues(new Uint8Array(16)));
      const requestHeaders = await signedC0Request({ cryptoImpl, secret: activationSecret, body: raw, now: nowValue, nonce });
      let upstream;
      try {
        upstream = await fetchImpl(activationUrl, { method: "POST", headers: requestHeaders, body: raw, redirect: "manual", cache: "no-store", signal: request.signal });
      } catch {
        return json({ ok: false }, 502);
      }
      const upstreamBody = await upstream.text().catch(() => "");
      if (!(await verifyC0Response({ cryptoImpl, secret: activationSecret, response: upstream, rawBody: upstreamBody, requestBody: raw, requestNonce: nonce, now: now() }))) return json({ ok: false }, 502);
      let result;
      try { result = JSON.parse(upstreamBody); } catch { return json({ ok: false }, 502); }
      const expiresAt = Date.parse(result?.expiresAt);
      if (!result?.ok || !/^[A-Za-z0-9_-]{1,80}$/.test(String(result.runID || "")) || !/^[a-f0-9]{64}$/.test(String(result.token || ""))
        || !Number.isFinite(expiresAt) || expiresAt <= now() || expiresAt - now() > MAX_TESTER_RUN_MS) return json({ ok: false }, 502);
      let sealed;
      try { sealed = await sealSession({ cryptoImpl, secret: sealSecret, payload: { v: 1, runID: result.runID, token: result.token, expiresAt: result.expiresAt } }); }
      catch { return json({ ok: false }, 503); }
      const response = new Response(null, { status: 204, headers: { "cache-control": "no-store", "pragma": "no-cache", "referrer-policy": "no-referrer" } });
      response.headers.set("Set-Cookie", cookieHeader(sealed, (expiresAt - now()) / 1000));
      return response;
    }

    if (url.pathname === TESTER_SESSION_PATH) {
      if (request.method !== "GET") return json({ active: false }, 405, { allow: "GET" });
      if (wrongHost(request, expectedOrigin) || (request.headers.get("Sec-Fetch-Site") && request.headers.get("Sec-Fetch-Site") !== "same-origin")) return json({ active: false }, 403);
      const session = await openSession({ cryptoImpl, secret: String(env?.[COOKIE_SEAL_SECRET_NAME] || ""), value: getCookie(request), now: now() });
      return json({ active: Boolean(session) });
    }

    if (url.pathname === TESTER_PART1_PROXY_PATH) {
      if (request.method !== "POST") return json({ ok: false }, 405, { allow: "POST" });
      if (wrongHost(request, expectedOrigin) || !sameOriginMutation(request, expectedOrigin)) return json({ ok: false }, 403);
      const session = await openSession({ cryptoImpl, secret: String(env?.[COOKIE_SEAL_SECRET_NAME] || ""), value: getCookie(request), now: now() });
      if (!session) return json({ ok: false }, 401, { "set-cookie": cookieHeader("", 0) });
      const raw = await request.text();
      if (raw.length > MAX_PART1_BODY) return json({ ok: false }, 413);
      let payload;
      try { payload = JSON.parse(raw); } catch { return json({ ok: false }, 400); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.hasOwn(payload, "testerRun")) return json({ ok: false }, 400);
      let upstream;
      try {
        upstream = await fetchImpl(part1Url, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...payload, testerRun: { runID: session.runID, token: session.token } }), redirect: "manual", cache: "no-store", signal: request.signal });
      } catch {
        return json({ ok: false }, 502);
      }
      if (!upstream.ok || upstream.status >= 300) {
        return json({ ok: false }, upstream.status === 401 || upstream.status === 403 ? 403 : 502,
          upstream.status === 401 || upstream.status === 403 ? { "set-cookie": cookieHeader("", 0) } : {});
      }
      let result;
      try { result = await upstream.json(); } catch { return json({ ok: false }, 502); }
      if (result?.ok !== true || !["SUBMITTED", "ALREADY_RECEIVED", "RECEIVED"].includes(result.status)) return json({ ok: false }, 502);
      const safe = { ok: true, status: result.status, idempotent: result.idempotent === true };
      if (typeof result.submissionId === "string") safe.submissionId = result.submissionId;
      if (result.nextAction === "AWAIT_REVIEW_OR_CHECK_EMAIL") safe.nextAction = result.nextAction;
      return json(safe, 200, { "set-cookie": cookieHeader("", 0) });
    }

    return env?.ASSETS?.fetch ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
  };
}

export const __testHooks = { openSession, sealSession, getCookie, cookieHeader, sameOriginMutation, verifyC0Response };
