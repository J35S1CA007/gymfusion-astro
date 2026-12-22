import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  ACTIVATION_RESPONSE_DOMAIN,
  C0_ACTIVATION_PATH,
  COOKIE_SEAL_SECRET_NAME,
  ACTIVATION_SECRET_NAME,
  MAX_TESTER_RUN_MS,
  TESTER_ACTIVATE_PATH,
  TESTER_PART1_PROXY_PATH,
  TESTER_SESSION_PATH,
  createPublicEoiTesterWorker,
} from "../src/lib/preReleaseTesterHandoff.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 22, 2, 0, 0);
const activationSecret = "synthetic-c0-activation-signing-secret";
const sealSecret = Buffer.alloc(32, 7).toString("base64url");
const env = { [ACTIVATION_SECRET_NAME]: activationSecret, [COOKIE_SEAL_SECRET_NAME]: sealSecret };
const digest = async (value) => Buffer.from(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString("hex");
const sign = async (value) => {
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(activationSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))).toString("hex");
};

function syntheticFetch({ runExpiresAt = NOW + DAY, part1Status = 403, part1Response = {}, onPart1 = () => {} } = {}) {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === C0_ACTIVATION_PATH) {
      const headers = new Headers(init.headers);
      const requestBody = String(init.body || "");
      const nonce = headers.get("X-GF-Nonce");
      const timestamp = String(NOW);
      const requestHash = await digest(requestBody);
      const body = JSON.stringify({ ok: true, runID: "synthetic-run-01", token: "a".repeat(64),
        expiresAt: new Date(runExpiresAt).toISOString() });
      const bodyHash = await digest(body);
      const canonical = [ACTIVATION_RESPONSE_DOMAIN, "POST", C0_ACTIVATION_PATH, timestamp, nonce, requestHash, bodyHash].join("\n");
      return new Response(body, { status: 200, headers: {
        "X-GF-Timestamp": timestamp,
        "X-GF-Nonce": nonce,
        "X-GF-Request-Body-SHA256": requestHash,
        "X-GF-Body-SHA256": bodyHash,
        "X-GF-Signature": await sign(canonical),
      } });
    }
    if (url.pathname === "/_functions/eoi_part1_submit") {
      onPart1(JSON.parse(String(init.body || "null")));
      return Response.json(part1Response, { status: part1Status });
    }
    throw new Error("Unexpected synthetic endpoint");
  };
}

async function activate(runExpiresAt = NOW + DAY, fetchOptions = {}) {
  let clock = NOW;
  const worker = createPublicEoiTesterWorker({ cryptoImpl: webcrypto, now: () => clock,
    fetchImpl: syntheticFetch({ runExpiresAt, ...fetchOptions }) });
  const request = new Request(`https://eoi.gymfusion.com.au${TESTER_ACTIVATE_PATH}`, {
    method: "POST", headers: { Origin: "https://eoi.gymfusion.com.au", "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
    body: JSON.stringify({ activationCode: "b".repeat(43) }),
  });
  const response = await worker(request, env);
  return { worker, response, setClock: (value) => { clock = value; } };
}

test("Public EOI accepts a C0-signed 24-hour run and limits its cookie to the run expiry", async () => {
  assert.equal(MAX_TESTER_RUN_MS, DAY);
  const { worker, response, setClock } = await activate();
  assert.equal(response.status, 204);
  const setCookie = response.headers.get("Set-Cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=86400/);
  const cookie = setCookie.split(";", 1)[0];

  setClock(NOW + 23 * HOUR);
  const active = await worker(new Request(`https://eoi.gymfusion.com.au${TESTER_SESSION_PATH}`, {
    headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
  }), env);
  assert.deepEqual(await active.json(), { active: true });

  setClock(NOW + DAY);
  const expired = await worker(new Request(`https://eoi.gymfusion.com.au${TESTER_SESSION_PATH}`, {
    headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
  }), env);
  assert.deepEqual(await expired.json(), { active: false });
});

test("Public EOI fails closed above 24 hours and clears the handoff cookie when C0 denies Part 1", async () => {
  const tooLong = await activate(NOW + DAY + 1);
  assert.equal(tooLong.response.status, 502);

  const { worker, response } = await activate();
  const cookie = response.headers.get("Set-Cookie").split(";", 1)[0];
  const denied = await worker(new Request(`https://eoi.gymfusion.com.au${TESTER_PART1_PROXY_PATH}`, {
    method: "POST", headers: { Origin: "https://eoi.gymfusion.com.au", "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ email: "test-episode-01@gymfusion.com.au" }),
  }), env);
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get("Set-Cookie"), /Max-Age=0/);
});

test("authenticated 24-hour handoff forwards one Part 1 request with the server-sealed tester claim", async () => {
  let forwardedBody;
  let forwardCount = 0;
  const { worker, response } = await activate(NOW + DAY, {
    part1Status: 200,
    part1Response: { ok: true, status: "SUBMITTED", submissionId: "synthetic-submission-01" },
    onPart1: (body) => { forwardedBody = body; forwardCount += 1; },
  });
  const cookie = response.headers.get("Set-Cookie").split(";", 1)[0];
  const result = await worker(new Request(`https://eoi.gymfusion.com.au${TESTER_PART1_PROXY_PATH}`, {
    method: "POST", headers: { Origin: "https://eoi.gymfusion.com.au", "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ applicant: { synthetic: true } }),
  }), env);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true, status: "SUBMITTED", idempotent: false, submissionId: "synthetic-submission-01" });
  assert.equal(forwardCount, 1);
  assert.deepEqual(forwardedBody.applicant, { synthetic: true });
  assert.equal(forwardedBody.testerRun.runID, "synthetic-run-01");
  assert.match(forwardedBody.testerRun.token, /^[a-f0-9]{64}$/);
  assert.match(result.headers.get("Set-Cookie"), /Max-Age=0/);
});
