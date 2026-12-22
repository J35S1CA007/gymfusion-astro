import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { buildC0BridgeRequest } from "../src/lib/c0-bridge-hmac.ts";
import { FORM_SIGNATURE_COORDINATOR_PATH } from "../src/lib/form-signature-coordinator.ts";

const forwarded: { url: string; init?: RequestInit }[] = [];
const stub = { fetch: async (url: string, init?: RequestInit) => {
  forwarded.push({ url, init });
  return Response.json({ ok: true, code: "CLAIM_GRANTED" });
} };
const binding = {
  idFromName: (name: string) => name,
  get: () => stub,
};

mock.module("cloudflare:workers", {
  namedExports: { env: { FORM_SIGNATURE_COORDINATOR: binding } },
});

const { POST } = await import("../src/pages/api/internal/form-signature-coordinator.ts");

const body = {
  operation: "CLAIM",
  contractVersion: 1,
  operationID: "operation-route-001",
  storageReferenceID: "reference-route-001",
  wixMemberID: "member-route-001",
  FUSIONID: "FUSION-ROUTE-001",
  episodeID: "episode-route-001",
  formPart: "4",
  formVersion: 2,
  part4SubmissionID: "submission-route-001",
  documentClass: "EOI_PART_4_SIGNATURE",
  signatureSignedAt: "2026-10-03T01:02:03.000Z",
  canonicalAnswersSha256: "a".repeat(64),
  sourceContentSha256: "b".repeat(64),
  svgContentSha256: "c".repeat(64),
};

test("internal route forwards the signed request to the form-signature Durable Object key", async () => {
  forwarded.length = 0;
  const raw = JSON.stringify(body);
  const signed = buildC0BridgeRequest({ secret: "route-secret", body: raw, path: FORM_SIGNATURE_COORDINATOR_PATH, nonce: "a".repeat(32) });
  const response = await POST({ request: new Request(`https://portal.example${FORM_SIGNATURE_COORDINATOR_PATH}`, { method: "POST", body: raw, headers: signed.headers }) } as never);
  assert.equal(response.status, 200);
  assert.equal(forwarded[0]?.url, "https://form-signature-coordinator/claim");
  assert.equal(forwarded[0]?.init?.method, "POST");
});

test("internal route rejects malformed and unsupported commands before dispatch", async () => {
  forwarded.length = 0;
  const malformed = await POST({ request: new Request(`https://portal.example${FORM_SIGNATURE_COORDINATOR_PATH}`, { method: "POST", body: "not-json" }) } as never);
  assert.equal(malformed.status, 400);
  const raw = JSON.stringify({ ...body, operation: "UNSUPPORTED" });
  const signed = buildC0BridgeRequest({ secret: "route-secret", body: raw, path: FORM_SIGNATURE_COORDINATOR_PATH, nonce: "b".repeat(32) });
  const unsupported = await POST({ request: new Request(`https://portal.example${FORM_SIGNATURE_COORDINATOR_PATH}`, { method: "POST", body: raw, headers: signed.headers }) } as never);
  assert.equal(unsupported.status, 400);
  assert.equal(forwarded.length, 0);
});
