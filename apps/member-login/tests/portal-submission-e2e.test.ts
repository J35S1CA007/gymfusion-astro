// @ts-nocheck

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

const secret = "local-synthetic-bridge-secret";
const c0SourceRoot = process.env.GYMFUSION_C0_SOURCE_ROOT?.trim();
if (!c0SourceRoot) throw new Error("Set GYMFUSION_C0_SOURCE_ROOT to the isolated Wix/C0 candidate before running this cross-repository test.");
const c0Module = (file: string) => pathToFileURL(resolvePath(c0SourceRoot, "src/backend", file)).href;
const digestFor = (value: string) => createHash("sha256").update(String(value)).digest("hex");
const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const collections = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string) => {
  let value = collections.get(name);
  if (!value) { value = new Map(); collections.set(name, value); }
  return value;
};
const data = {
  query(name: string) {
    const filters: Array<[string, string, unknown]> = [];
    const query = {
      eq(field: string, value: unknown) { filters.push(["eq", field, value]); return query; },
      gt(field: string, value: unknown) { filters.push(["gt", field, value]); return query; },
      lt(field: string, value: unknown) { filters.push(["lt", field, value]); return query; },
      limit(_value: number) { return query; },
      async find() {
        const items = [...table(name).values()].filter((item) => filters.every(([op, field, value]) => {
          if (op === "eq") return item[field] === value;
          return op === "gt" ? new Date(String(item[field])).getTime() > new Date(String(value)).getTime() : new Date(String(item[field])).getTime() < new Date(String(value)).getTime();
        }));
        return { items };
      },
    };
    return query;
  },
  async insert(name: string, item: Record<string, unknown>) {
    const target = table(name); const id = String(item._id);
    if (target.has(id)) throw new Error("DUPLICATE");
    target.set(id, { ...item }); return item;
  },
  async update(name: string, item: Record<string, unknown>) { table(name).set(String(item._id), { ...item }); return item; },
};

mock.module("cloudflare:workers", { namedExports: { env: { BETTER_AUTH_DB: {} , C0_BRIDGE_SIGNING_SECRET: secret } } });
mock.module("wix-secrets-backend", { namedExports: { getSecret: async () => secret } });
mock.module("wix-data", { defaultExport: data });
mock.module("wix-http-functions", { namedExports: {
  ok: ({ body, headers = {} }: any) => Response.json(body, { status: 200, headers }),
  badRequest: ({ body, headers = {} }: any) => Response.json(body, { status: 400, headers }),
  serverError: ({ body, headers = {} }: any) => Response.json(body, { status: 500, headers }),
  response: ({ body = null, status = 200, headers = {} }: any) => {
    const binary = body instanceof ArrayBuffer || ArrayBuffer.isView(body);
    const objectBody = body !== null && typeof body === "object" && !binary;
    const responseHeaders = { ...headers };
    if (objectBody && !Object.keys(responseHeaders).some((name) => name.toLowerCase() === "content-type")) {
      responseHeaders["Content-Type"] = "application/json";
    }
    const payload = body === null ? null : objectBody ? JSON.stringify(body) : body;
    return new Response(payload, { status, headers: responseHeaders });
  },
} });

const { POST: post2 } = await import("../src/pages/api/auth/eoi-part-2.ts");
const { POST: post3 } = await import("../src/pages/api/auth/rfm-part3.ts");
const { POST: post4 } = await import("../src/pages/api/auth/rfm-part4.ts");
const { setPortalSubmissionTestAdapters, clearPortalSubmissionTestAdapters } = await import("../src/lib/portal-submission.ts");
const { createC0PortalSubmissionBridgeHandler } = await import(c0Module("c0PortalSubmissionBridgeHandler.js"));
const { submitEoiParts234Submission } = await import(c0Module("eoiParts234SubmissionCore.js"));
const { createPendingDocumentStorageReference, transitionDocumentStorageReference } = await import(c0Module("documentStorageReferenceCore.js"));
const { GOAL_CODES, MINDSET_CODES, TRAINING_APPROACH_CODES } = await import(c0Module("eoiPart4V2ValidationCore.js"));
const { derivePart3SignatureOperationID } = await import(c0Module("eoiPart3ValidationCore.js"));

const mapping = new Map([
  ["synthetic-user-a", { fusionId: "synthetic-fusion-a", wixMemberId: "synthetic-wix-member-a", contactId: "synthetic-contact-a" }],
  ["synthetic-user-b", { fusionId: "synthetic-fusion-b", wixMemberId: "synthetic-wix-member-b", contactId: "synthetic-contact-b" }],
  ["synthetic-user-c", { fusionId: "synthetic-fusion-c", wixMemberId: "synthetic-wix-member-c", contactId: "synthetic-contact-c" }],
  ["synthetic-user-d", { fusionId: "synthetic-fusion-d", wixMemberId: "synthetic-wix-member-d", contactId: "synthetic-contact-d" }],
]);
const canonical = new Map([...mapping.values()].map((item) => [item.wixMemberId, { FUSIONID: item.fusionId, wixMemberID: item.wixMemberId, crmContactID: item.contactId }]));
for (const [suffix, identity] of [
  ["a", mapping.get("synthetic-user-a")!], ["b", mapping.get("synthetic-user-b")!],
  ["c", mapping.get("synthetic-user-c")!], ["d", mapping.get("synthetic-user-d")!],
] as const) {
  table("MembersCurrent").set(`synthetic-member-${suffix}`, { _id: `synthetic-member-${suffix}`, wixMemberID: identity.wixMemberId, crmContactID: identity.contactId, FUSIONID: identity.fusionId, dobNormalized: "1990-01-01", eoiParts234SummaryJson: "{}" });
  table("EOIEpisodes").set(`synthetic-episode-${suffix}`, { _id: `synthetic-episode-${suffix}`, episodeID: `synthetic-episode-${suffix}`, wixMemberID: identity.wixMemberId, episodeStatus: "open" });
  table("EOISubmissionsImmutable").set(`synthetic-part1-${suffix}`, { _id: `synthetic-part1-${suffix}`, submissionID: `synthetic-part1-${suffix}`, formPart: "1", episodeID: `synthetic-episode-${suffix}`, wixMemberID: identity.wixMemberId, FUSIONID: identity.fusionId });
  table("EOISubmissionAnswers").set(`synthetic-part1-age-${suffix}`, { _id: `synthetic-part1-age-${suffix}`, submissionID: `synthetic-part1-${suffix}`, crmFieldName: "age_eligibility_confirmation", valueScalar: "18_OR_OVER" });
}
const signatureReferences = new Map<string, any>();
const signatureStoreFn = async ({ episodeID, part2SubmissionID, fusionId, signatureDataUrl }: any) => {
  const sourceContentSha256 = signatureDataUrl === PNG_DATA_URL ? "a".repeat(64) : "b".repeat(64);
  const storageReferenceID = `synthetic-reference-${digestFor(`${fusionId}:${part2SubmissionID}:${sourceContentSha256}`).slice(0, 12)}`;
  const reference = signatureReferences.get(storageReferenceID) || {
    _id: storageReferenceID,
    operationID: `synthetic-operation-${sourceContentSha256[0]}`,
    storageProvider: "SHAREPOINT_GRAPH",
    storageDriveKey: "GYMFUSION_MEMBERS",
    documentClass: "EOI_PART_2_SIGNATURE",
    lifecycleStatus: "STORED",
    FUSIONID: fusionId,
    episodeID,
    part2SubmissionID,
    sourceContentSha256,
    originalFileName: `eoi-part2-signature-${part2SubmissionID}.png`,
    storedFileName: `eoi-part2-signature-${part2SubmissionID}.png`,
    contentType: "image/png",
    byteSize: 1,
    driveItemId: "synthetic-p2-drive-item",
    parentDriveItemId: "synthetic-p2-parent-item",
  };
  signatureReferences.set(storageReferenceID, reference);
  return { ok: true, storageStatus: reference.lifecycleStatus, storageReferenceID, episodeID, part2SubmissionID, reference };
};
const part3SignatureStoreFn = async ({ memberId, fusionId, episodeID, part3SubmissionID, signatureDataUrl, signatureMethod }: any) => {
  const sourceContentSha256 = signatureDataUrl === PNG_DATA_URL ? "a".repeat(64) : "b".repeat(64);
  const operationID = await derivePart3SignatureOperationID({ memberId, fusionId, episodeID, part3SubmissionID });
  const storageReferenceID = `synthetic-p3-reference-${digestFor(operationID).slice(0, 12)}`;
  const reference = signatureReferences.get(storageReferenceID) || {
    _id: storageReferenceID,
    operationID,
    storageProvider: "SHAREPOINT_GRAPH",
    storageDriveKey: "GYMFUSION_MEMBERS",
    documentClass: "EOI_PART_3_SIGNATURE",
    lifecycleStatus: "STORED",
    FUSIONID: fusionId,
    episodeID,
    part3SubmissionID,
    sourceContentSha256,
    signatureMethod,
    storedFileName: `eoi-part3-signature-${part3SubmissionID}.png`,
    contentType: "image/png",
    byteSize: 1,
    driveItemId: "synthetic-p3-drive-item",
    parentDriveItemId: "synthetic-p3-parent-item",
  };
  signatureReferences.set(storageReferenceID, reference);
  return { ok: true, storageReferenceID, episodeID, part3SubmissionID, sourceContentSha256, reference };
};
const linkStorageReferenceFn = async ({ storageReferenceID }: any) => {
  const reference = signatureReferences.get(storageReferenceID);
  if (!reference) return { ok: false, code: "STORAGE_REFERENCE_NOT_FOUND" };
  reference.lifecycleStatus = "LINKED";
  return { ok: true, record: reference };
};
const storageReferenceReadFn = async ({ storageReferenceID }: any) => {
  const record = signatureReferences.get(storageReferenceID);
  return record ? { ok: true, record } : { ok: false, code: "STORAGE_REFERENCE_NOT_FOUND" };
};
const part4SignatureStoreFn = async ({ operationID, fusionId, episodeID, part4SubmissionID, canonicalAnswersSha256, signatureMethod, signatureDataUrl, now }: any) => {
  const sourceContentSha256 = await digestFor(signatureDataUrl);
  const svgContentSha256 = await digestFor(`<svg>${signatureDataUrl}</svg>`);
  const storageReferenceID = `synthetic-p4-reference-${canonicalAnswersSha256.slice(0, 12)}`;
  const existing = table("DocumentStorageReferences").get(storageReferenceID);
  if (existing) return { ok: true, storageStatus: existing.lifecycleStatus, storageReferenceID, episodeID, part4SubmissionID, signatureSignedAt: existing.signatureSignedAt, sourceContentSha256: existing.sourceContentSha256, svgContentSha256: existing.svgContentSha256, pngFileName: existing.storedFileName, svgFileName: existing.svgStoredFileName, reference: existing };
  const signedAt = now instanceof Date ? now.toISOString() : String(now);
  const pending = createPendingDocumentStorageReference({ _id: storageReferenceID, operationID, storageProvider: "SHAREPOINT_GRAPH", storageDriveKey: "GYMFUSION_MEMBERS", documentClass: "EOI_PART_4_SIGNATURE", signatureMethod, FUSIONID: fusionId, episodeID, part4SubmissionID, signatureSignedAt: signedAt, canonicalAnswersSha256, sourceContentSha256, svgContentSha256, createdAt: signedAt }, { now: new Date(signedAt) });
  const reference = transitionDocumentStorageReference(pending, { toStatus: "STORED", now: new Date(signedAt), storageMetadata: {
    driveItemId: "synthetic-p4-png-item", parentDriveItemId: "synthetic-p4-parent-item", storedFileName: `eoi-part4-signature-${part4SubmissionID}.png`, contentType: "image/png", byteSize: 32,
    svgDriveItemId: "synthetic-p4-svg-item", svgStoredFileName: `eoi-part4-signature-${part4SubmissionID}.svg`, svgContentType: "image/svg+xml", svgByteSize: 64,
  } });
  table("DocumentStorageReferences").set(storageReferenceID, reference);
  return { ok: true, storageStatus: reference.lifecycleStatus, storageReferenceID, episodeID, part4SubmissionID, signatureSignedAt: reference.signatureSignedAt, sourceContentSha256, svgContentSha256, pngFileName: reference.storedFileName, svgFileName: reference.svgStoredFileName, reference };
};
const referenceCoordinatorClient = {
  startDocumentStorageReferenceMutation: async ({ context, mutation }: any) => {
    const current = table("DocumentStorageReferences").get(context?._id);
    if (!current || mutation?.kind !== "TRANSITION" || current.lifecycleStatus !== mutation.expectedLifecycleStatus) return { ok: false, code: "STATE_CONFLICT" };
    const record = transitionDocumentStorageReference(current, { toStatus: mutation.toStatus, storageMetadata: mutation.storageMetadata, linkageConfirmed: mutation.linkageConfirmed, lastErrorCode: mutation.lastErrorCode, now: new Date(mutation.now) });
    table("DocumentStorageReferences").set(record._id, record);
    return { ok: true, record, mutationPerformed: true };
  },
};
const usedNonces = new Set<string>();
const lifecycleRecords = new Map([...mapping.values()].map((item) => [item.fusionId, {
  lifecycleRevision: "1",
  authorizationGeneration: 1,
  wixMemberID: item.wixMemberId,
  crmContactID: item.contactId,
  provisioningIntentID: `synthetic-intent-${item.fusionId}`,
  eventID: `synthetic-event-${item.fusionId}`,
  lifecycleState: "CURRENT",
  eligibilityState: "ELIGIBLE",
  restrictionState: "CLEAR",
  provisioningComplete: true,
}]));
const authorizationActions = new Map<string, string>();
const lifecycleClient = {
  lifecycleIdentifierHmacs: async ({ FUSIONID }: any) => ({ fusionIdHmac: `hmac-${FUSIONID}` }),
  command: async (name: string, input: any) => {
    if (name === "BEGIN_PORTAL_AUTHORIZATION_ACTION") {
      if (authorizationActions.has(input.actionId)) return { ok: true, code: "ACTION_ALREADY_COMPLETED" };
      authorizationActions.set(input.actionId, "AUTHORIZED");
      return { ok: true, code: "ACTION_AUTHORIZED" };
    }
    if (name === "COMPLETE_PORTAL_AUTHORIZATION_ACTION") {
      authorizationActions.set(input.actionId, "COMPLETED");
      return { ok: true, code: "ACTION_COMPLETED" };
    }
    return { ok: false, code: "UNSUPPORTED_TEST_COMMAND" };
  },
};
const bridge = createC0PortalSubmissionBridgeHandler({
  getSecretFn: async () => secret,
  data,
  nonceStoreFactory: () => ({ has: async (nonce: string) => usedNonces.has(nonce), reserve: async (nonce: string) => { if (usedNonces.has(nonce)) return false; usedNonces.add(nonce); return true; } }),
  canonicalLookup: async (memberId: string) => ({ ok: canonical.has(memberId), canonicalRecord: canonical.get(memberId) }),
  lifecycleClient,
  lifecycleAdapter: { read: async (fusionId: string) => lifecycleRecords.has(fusionId) ? { ok: true, record: lifecycleRecords.get(fusionId) } : { ok: false, code: "NOT_FOUND" } },
  readers: {
    readPortalEligibility: async (fusionId: string) => ({ result: "ALLOW", portalEligible: true, lifecycleRevision: lifecycleRecords.get(fusionId)?.lifecycleRevision, eligibilityState: "ELIGIBLE", restrictionState: "CLEAR" }),
    readPortalProgression: async (fusionId: string, wixMemberId: string) => {
      const member = [...table("MembersCurrent").values()].find((row) => row.FUSIONID === fusionId && row.wixMemberID === wixMemberId);
      const summary = JSON.parse(String(member?.eoiParts234SummaryJson || "{}"));
      const part2Done = summary.part2?.completed === true;
      const part3Done = summary.part3?.completed === true;
      const hasActiveEpisode = [...table("EOIEpisodes").values()].some((episode) => episode.wixMemberID === wixMemberId && episode.episodeStatus === "open");
      return { hasActiveEpisode, part2Availability: "AVAILABLE", part3Availability: part2Done ? "AVAILABLE" : "BLOCKED", part4Availability: part2Done && part3Done ? "AVAILABLE" : "BLOCKED", wixMemberId };
    },
  },
  submitFn: (input: any) => submitEoiParts234Submission({ ...input, collections: { eoiParts234Submissions: "EOIParts234SubmissionsImmutable", eoiParts234Answers: "EOIParts234SubmissionAnswers", eoiParts234CalculatedFields: "EOIParts234CalculatedFields", eoiParts234ConditionalFollowups: "EOIParts234SubmissionConditionalFollowups", membersCurrent: "MembersCurrent", documentStorageReferences: "DocumentStorageReferences", submissions: "EOISubmissionsImmutable", answers: "EOISubmissionAnswers", episodes: "EOIEpisodes", eligibilityReviewQueue: "EOIEligibilityReviewQueue" }, data, signatureDigestResolver: async (value: string) => ({ ok: true, sourceContentSha256: value === PNG_DATA_URL ? "a".repeat(64) : "b".repeat(64) }), signatureStoreFn, linkStorageReferenceFn, storageReferenceReadFn, part3SignatureStoreFn, part4SignatureStoreFn, referenceCoordinatorClient }),
});

let lastRequest: Request;
const sessionAdapter = async (request: Request) => ({ user: { id: request.headers.get("x-synthetic-user") || "synthetic-user-a" } });
const mappingAdapter = async (_db: D1Database, userId: string) => mapping.get(userId);
const authorityAdapter = async (_db: D1Database, userId: string) => {
  const identity = mapping.get(userId);
  const current = identity ? lifecycleRecords.get(identity.fusionId) : undefined;
  return current ? { ok: true, response: { lifecycleRevision: current.lifecycleRevision, generation: current.authorizationGeneration } } : { ok: false };
};
const bridgeFetch = async (_url: string, init?: RequestInit) => {
  lastRequest = new Request("http://local/_functions/member_portal_submission_bridge", init);
  return await bridge({ method: lastRequest.method, body: { text: async () => String(init?.body) }, headers: new Headers(init?.headers) } as any);
};
setPortalSubmissionTestAdapters({
  session: sessionAdapter,
  mapping: mappingAdapter,
  authority: authorityAdapter,
  fetch: bridgeFetch,
});

function payload(part: "2" | "3" | "4", id: string, answer: string) {
  if (part === "2") return {
    formPart: "2",
    formVersion: 1,
    signatureMethod: "Digital",
    signatureMode: "typed",
    submissionID: id,
    answers: {
      healthInformationFirstName: "Synthetic",
      healthInformationLastName: "Member",
      healthInformationDate: "2026-09-18",
      healthInformationConsent: ["yes"],
      healthInformationSignature: PNG_DATA_URL,
      heartConditionStroke: "No",
      chestPainDiscomfort: "No",
      dizzyBalanceEpisodes: "No",
      bloodSugarCondition: "No",
      breathingConditions: ["None"],
      unexpectedBreathingEmergency12m: "No",
      smokingVapingSkip: ["skip"],
      declaration: ["yes"],
    },
    normalizedAnswers: [{ fieldName: "syntheticAnswer", value: answer }],
    calculatedFields: {},
    conditionalFollowups: [],
  };
  if (part === "3") return {
    formPart: 3,
    formVersion: "4",
    submissionID: id,
    answers: {
      needs: ["health_condition"],
      needsDetails: `${answer} needs clear communication and suitable training adjustments.`,
      additionalSupportChoice: "no",
      additionalSupportDetails: "",
      accuracyDeclaration: ["yes"],
    },
    healthInformationAcknowledgement: {
      healthInformationFirstName: "Synthetic",
      healthInformationLastName: "Member",
      healthInformationDate: "2026-09-18",
      healthInformationConsent: "yes",
    },
    signatureDataUrl: PNG_DATA_URL,
    signatureMethod: "Digital",
    normalizedAnswers: [],
    calculatedFields: {},
    conditionalFollowups: [],
  };
  return {
    formPart: 4,
    formVersion: 2,
    signatureMethod: "Digital",
    answers: {
      usualDaytimeActivity: "MOSTLY_SEATED",
      weeklyActivity: { state: "NONE" },
      fitnessBackgroundPast: [],
      heightBasis: "KNOWN",
      heightCm: answer === "part4" ? 171 : 170,
      weightBasis: "KNOWN",
      weightKg: 70,
      lightMinutesPerWeek: 0,
      moderateMinutesPerWeek: 0,
      vigorousMinutesPerWeek: 0,
      goals: [GOAL_CODES[0]],
      mindset: [MINDSET_CODES[0]],
      trainingApproach: [TRAINING_APPROACH_CODES[0]],
      healthInformationConsent: "yes",
      healthInformationFirstName: "Synthetic",
      healthInformationLastName: "Member",
      healthInformationDate: "2026-09-18",
      accuracyDeclaration: ["yes"],
      healthInformationSignature: PNG_DATA_URL,
      signatureMode: "typed",
    },
  };
}
async function execute(route: any, part: "2" | "3" | "4", id: string, answer: string, user = "synthetic-user-a", injected: Record<string, unknown> = {}) {
  return route({ request: new Request("http://local/api", { method: "POST", headers: { "content-type": "application/json", "x-synthetic-user": user }, body: JSON.stringify({ ...payload(part, id, answer), ...injected }) }) });
}

test("imports real routes, client and Wix bridge in one runtime", () => assert.ok(post2 && post3 && post4));

test("malformed successful bridge responses never become canonical submission success", async () => {
  setPortalSubmissionTestAdapters({
    session: sessionAdapter,
    mapping: mappingAdapter,
    fetch: async () => Response.json({ ok: true }, { status: 200 }),
  });
  const result = await execute(post2, "2", "synthetic-malformed-success", "x");
  assert.equal(result.status, 502);
  assert.deepEqual(await result.json(), { ok: false, code: "SUBMISSION_UNAVAILABLE" });
  setPortalSubmissionTestAdapters({ session: sessionAdapter, mapping: mappingAdapter, authority: authorityAdapter, fetch: bridgeFetch });
});

test("Part 3 invalid contracts are rejected before downstream forwarding", async () => {
  let bridgeCalls = 0;
  setPortalSubmissionTestAdapters({
    session: sessionAdapter,
    mapping: mappingAdapter,
    fetch: async (...args) => {
      bridgeCalls += 1;
      return bridgeFetch(...args);
    },
  });
  const result = await execute(post3, "3", "synthetic-invalid-part3", "x", "synthetic-user-a", {
    answers: {
      injuries: ["no_issues", "current_injury"],
      needs: ["none"],
    },
  });
  assert.equal(result.status, 400);
  assert.deepEqual(await result.json(), { ok: false, code: "INVALID_PART3_CONTRACT" });
  assert.equal(bridgeCalls, 0);
  setPortalSubmissionTestAdapters({ session: sessionAdapter, mapping: mappingAdapter, authority: authorityAdapter, fetch: bridgeFetch });
});

test("Part 3 authentication takes precedence over contract validation", async () => {
  let bridgeCalls = 0;
  setPortalSubmissionTestAdapters({
    session: async () => null,
    mapping: mappingAdapter,
    fetch: async (...args) => {
      bridgeCalls += 1;
      return bridgeFetch(...args);
    },
  });
  const result = await execute(post3, "3", "synthetic-unauthenticated-invalid-part3", "x", "synthetic-user-a", {
    answers: {
      injuries: ["no_issues", "current_injury"],
      needs: ["none"],
    },
  });
  assert.equal(result.status, 401);
  assert.deepEqual(await result.json(), { ok: false, code: "UNAUTHENTICATED" });
  assert.equal(bridgeCalls, 0);
  setPortalSubmissionTestAdapters({ session: sessionAdapter, mapping: mappingAdapter, authority: authorityAdapter, fetch: bridgeFetch });
});

test("paused Parts 2–4 require current C0 tester authority through the 24-hour boundary and on revocation", async () => {
  let bridgeCalls = 0;
  const issuedAt = Date.UTC(2026, 11, 22, 0, 0, 0);
  const hour = 60 * 60 * 1000;
  let now = issuedAt + 23 * hour;
  let revoked = false;
  setPortalSubmissionTestAdapters({
    cutoverPaused: true,
    session: sessionAdapter,
    mapping: mappingAdapter,
    authority: async (_db: D1Database, userId: string) => {
      const identity = mapping.get(userId)!;
      const current = lifecycleRecords.get(identity.fusionId)!;
      return { ok: true, response: { lifecycleRevision: current.lifecycleRevision,
        generation: current.authorizationGeneration, testerRunRequired: true,
        testerRunActive: now < issuedAt + 24 * hour && !revoked } };
    },
    fetch: async () => { bridgeCalls += 1; return Response.json({ ok: false }, { status: 503 }); },
  });
  for (const [route, part] of [[post2, "2"], [post3, "3"], [post4, "4"]] as const) {
    const active = await execute(route, part, `synthetic-active-${part}`, "x", "synthetic-user-a");
    assert.notEqual(active.status, 401, `active 23-hour run must reach Part ${part} validation`);
    const callsAfterActive = bridgeCalls;

    now = issuedAt + 24 * hour;
    const expired = await execute(route, part, `synthetic-expired-${part}`, "x", "synthetic-user-a");
    assert.equal(expired.status, 401, `expired run must deny Part ${part} before validation`);
    assert.equal(bridgeCalls, callsAfterActive, "expiry must block before the isolated bridge fixture");
    now = issuedAt + 23 * hour;
    revoked = true;
    const denied = await execute(route, part, `synthetic-revoked-${part}`, "x", "synthetic-user-a");
    assert.equal(denied.status, 401, `revoked run must deny Part ${part} before validation`);
    assert.equal(bridgeCalls, callsAfterActive, "revocation must block before the isolated bridge fixture");
    revoked = false;
  }
  assert.equal(bridgeCalls <= 3, true, "only the active synthetic requests may reach the non-mutating fixture");
  setPortalSubmissionTestAdapters({ session: sessionAdapter, mapping: mappingAdapter, authority: authorityAdapter, fetch: bridgeFetch });
});

for (const [name, route, part] of [["Part 2", post2, "2"], ["Part 3", post3, "3"], ["Part 4", post4, "4"]] as const) {
  test(`${name} full chain, ownership and idempotency`, async () => {
    const user = part === "2" ? "synthetic-user-a" : part === "3" ? "synthetic-user-c" : "synthetic-user-d";
    const identity = mapping.get(user)!;
    if (part === "3" || part === "4") {
      const priorPart2 = await execute(post2, "2", `synthetic-${part}-prerequisite-part2`, "prerequisite-part2", user);
      assert.equal(priorPart2.status, 200, `valid Part 2 prerequisite failed: ${await priorPart2.clone().text()}`);
      const { COLLECTIONS } = await import(c0Module("eoiCollections.js"));
      const { verifyCanonicalPart2Completion } = await import(c0Module("eoiParts234SubmissionCore.js"));
      const episodeID = `synthetic-episode-${part === "3" ? "c" : "d"}`;
      const priorPart2Readback = await verifyCanonicalPart2Completion({
        data,
        collections: COLLECTIONS,
        memberId: identity.wixMemberId,
        fusionId: identity.fusionId,
        episodeID,
        storageReferenceReadFn,
      });
      assert.equal(priorPart2Readback.complete, true, `valid Part 2 prerequisite failed canonical readback: ${JSON.stringify(priorPart2Readback)}`);
    }
    if (part === "4") {
      const priorPart3 = await execute(post3, "3", `synthetic-${part}-prerequisite-part3`, "prerequisite-part3", user);
      assert.equal(priorPart3.status, 200, `valid Part 3 prerequisite failed: ${await priorPart3.clone().text()}`);
    }
    const id = `synthetic-${part}-a`;
    const preflight = await (await import(c0Module("eoiParts234SubmissionCore.js"))).preflightEoiParts234Eligibility({
      data,
      memberId: identity.wixMemberId,
      fusionId: identity.fusionId,
      now: new Date("2026-12-21T00:00:00Z"),
    });
    assert.equal(preflight.ok, true, `${name} fixture must satisfy Part 1 and eligibility prerequisites: ${JSON.stringify(preflight)}`);
    const first = await execute(route, part, id, `${name}-payload`, user);
    assert.equal(first.status, 200, `unexpected ${name} bridge response: ${await first.clone().text()}`);
    const body = await first.json() as any;
    assert.equal(body.ok, true);
    const duplicate = await execute(route, part, id, `${name}-payload`, user);
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json() as any).duplicate, true);
    const signed = JSON.parse(String((await lastRequest.clone().text())));
    assert.equal(signed.fusionId, identity.fusionId);
    assert.equal(signed.wixMemberId, identity.wixMemberId);
    const persisted = [...table("EOIParts234SubmissionsImmutable").values()].find((item) => item.wixMemberID === identity.wixMemberId && item.eoiPart === part);
    assert.equal(persisted?.wixMemberID, identity.wixMemberId);
  });
}

test("browser identity injection and cross-member attempt fail closed", async () => {
  const result = await execute(post2, "2", "synthetic-forged", "x", "synthetic-user-b", { fusionId: "synthetic-fusion-a", wixMemberId: "synthetic-wix-member-a" });
  assert.equal(result.status, 400);
  assert.equal(table("EOIParts234SubmissionsImmutable").has("synthetic-forged"), false);
  clearPortalSubmissionTestAdapters();
});

test("one synthetic identity completes Part 1, setup, login, and Parts 2–4 through candidate boundaries", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const migrationRoot = resolvePath(import.meta.dirname, "../migrations");
  for (const name of [
    "0001_better_auth.sql", "0002_identity_mapping.sql", "0003_part1_setup_journal.sql",
    "0004_c0_lifecycle_revision_coordination.sql", "0005_revision_and_password_setup_fences.sql",
    "0006_portal_authorization_action_fences.sql", "0007_session_creation_authorization_fence.sql",
    "0008_password_setup_redemption_claims.sql",
  ]) sqlite.exec(await readFile(resolvePath(migrationRoot, name), "utf8"));
  const db = {
    prepare(sql: string) {
      const make = (values: any[]) => ({
        sql, values,
        bind: (...next: any[]) => make(next),
        first: async () => sqlite.prepare(sql).get(...values),
        all: async () => {
          const results = sqlite.prepare(sql).all(...values);
          return { results, meta: {
            changes: Number(sqlite.prepare("SELECT changes() AS n").get()?.n ?? 0),
            last_row_id: Number(sqlite.prepare("SELECT last_insert_rowid() AS id").get()?.id ?? 0),
          } };
        },
        run: async () => {
          sqlite.prepare(sql).run(...values);
          return { meta: { changes: Number(sqlite.prepare("SELECT changes() AS n").get()?.n ?? 0) } };
        },
      });
      return make([]);
    },
    async batch(statements: any[]) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const result = statements.map((statement) => {
          const rows = sqlite.prepare(statement.sql).all(...statement.values);
          return { results: rows, meta: {
            changes: Number(sqlite.prepare("SELECT changes() AS n").get()?.n ?? 0),
            last_row_id: Number(sqlite.prepare("SELECT last_insert_rowid() AS id").get()?.id ?? 0),
          } };
        });
        sqlite.exec("COMMIT");
        return result;
      } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
    exec(sql: string) { sqlite.exec(sql); return { count: 0, duration: 0 }; },
  };

  const fixedSecrets: Record<string, string> = {
    C0_INTAKE_IDEMPOTENCY_HMAC_SECRET: "synthetic-intake-hmac-secret",
    C0_LIFECYCLE_REVISION_KEY_HMAC_SECRET: "synthetic-lifecycle-key-hmac-secret",
    C0_LIFECYCLE_COMMAND_SIGNING_SECRET: "synthetic-lifecycle-command-secret",
    C0_LIFECYCLE_READBACK_SIGNING_SECRET: "synthetic-lifecycle-readback-secret",
    C0_ACCOUNT_PROVISIONING_SIGNING_SECRET: "synthetic-account-provisioning-secret",
    MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET: "synthetic-eligibility-secret",
    C0_PRE_RELEASE_TEST_RUN_SIGNING_SECRET: "synthetic-pre-release-test-run-signing-secret-at-least-32-bytes",
  };
  const endpoint = "https://www.gymfusion.com.au/_functions/member_login_provisioning_eligibility_read";
  let identity: any;
  let restrictionState = "CLEAR";
  let screeningCount = 0;
  let allocations = 0;
  let failureStage = "Part 1 ingress";
  const setupEmails: string[] = [];
  const lifecycleTrace: string[] = [];
  const fetchTrace: string[] = [];
  const commandNow = () => Date.now();

  const { handlePart1LifecycleCommand } = await import("../src/lib/part1-command-handler.ts");
  const { handleC0LifecycleReadback } = await import("../src/lib/c0-lifecycle-readback.ts");
  const { handleC0AccountProvisioning } = await import("../src/lib/c0-account-provisioning.ts");
  const { redeemPasswordSetupToken } = await import("../src/lib/password-setup-redemption.ts");
  const { createEmbeddedAuth } = await import("../src/lib/better-auth.ts");
  const { createSessionAuthorityCheck, requireCurrentPortalAuthority } = await import("../src/lib/c0-eligibility.ts");
  const { getEligibilityBinding, verifyCurrentC0Eligibility } = await import("../src/lib/c0-eligibility.ts");
  const { getActiveIdentityMapping } = await import("../src/lib/identity-mapping.ts");
  const { hashPassword } = await import("better-auth/crypto");

  const c0Data = {
    query: data.query,
    insert: data.insert,
    update: data.update,
  };
  const c0LifecycleFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const route = new URL(request.url).pathname;
    try {
      let response: Response;
      if (route === "/api/internal/c0/lifecycle-command") {
        response = await handlePart1LifecycleCommand(request, db as never, fixedSecrets.C0_LIFECYCLE_COMMAND_SIGNING_SECRET, commandNow());
      }
      else if (route === "/api/internal/c0/lifecycle-readback") response = await handleC0LifecycleReadback(request, db as never, fixedSecrets.C0_LIFECYCLE_READBACK_SIGNING_SECRET, commandNow());
      else if (route === "/api/internal/c0/account-provisioning") response = await handleC0AccountProvisioning(request, {
        db: db as never,
        requestSecret: fixedSecrets.C0_ACCOUNT_PROVISIONING_SIGNING_SECRET,
        eligibilitySecret: fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET,
        eligibilityUrl: endpoint,
        baseURL: "http://localhost:4321",
        now: commandNow,
        fetchImpl: c0EligibilityFetch,
        sendSetupEmail: async ({ activationUrl }: { activationUrl: string }) => { setupEmails.push(activationUrl); return "ACCEPTED" as const; },
      });
      else if (route === "/_functions/member_login_provisioning_eligibility_read") response = await eligibilityHandler(request);
      else response = new Response("not found", { status: 404 });
      const code = await response.clone().json().then((body: any) => body?.code || "").catch(() => "");
      fetchTrace.push(`${route}:${response.status}${code ? `:${code}` : ""}`);
      return response;
    } catch (error) { fetchTrace.push(`${route}:THREW_${(error as Error)?.name || "Error"}`); throw error; }
  };
  let eligibilityHandler: (request: Request) => Promise<Response>;
  const c0EligibilityFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const response = await eligibilityHandler(request);
    const body = await response.clone().json().catch(() => null) as any;
    fetchTrace.push(`eligibility:${response.status}:eligible=${String(body?.portalEligible)}:life=${String(body?.lifecycleState)}:state=${String(body?.eligibilityState)}:restriction=${String(body?.restrictionState)}`);
    return response;
  };
  const { createMemberLoginLifecycleClient } = await import(c0Module("c0MemberLoginLifecycleClient.js"));
  const { createC0PortalLifecycleAdapter } = await import(c0Module("c0PortalLifecycleWixAdapter.js"));
  const { createC0ProvisioningEligibilityReadHandler } = await import(c0Module("c0ProvisioningEligibilityReadHandler.js"));
    const { preflightEoiParts234Eligibility } = await import(c0Module("eoiParts234SubmissionCore.js"));
  const { createPart1MemberLoginProvisioner } = await import(c0Module("c0Part1MemberLoginProvisioning.js"));
  const { submitPublicPart1Submission } = await import(c0Module("eoiPart1PublicService.js"));
  const { COLLECTIONS } = await import(c0Module("eoiCollections.js"));

  const lifecycleClient = createMemberLoginLifecycleClient({ getSecret: async (name: string) => fixedSecrets[name], fetchImpl: c0LifecycleFetch, now: commandNow });
  const lifecycleAdapter = createC0PortalLifecycleAdapter({ data: c0Data, lifecycleClient });
  const eligibleNonces = new Set<string>();
  const membersAdapter = { getMember: async (memberId: string) => table("WixMembers").get(memberId) || null };
  const contactsAdapter = { getContact: async (contactId: string) => table("Contacts").get(contactId) || null };
  const readers = {
    readMemberLinkage: async (fusionId: string, memberId: string) => {
      const rows = [...table(COLLECTIONS.canonicalIdentityRegistry).values()].filter((row) => row.FUSIONID === fusionId && row.wixMemberID === memberId);
      return { valid: rows.length === 1, approved: rows.length === 1 };
    },
    readProvisioning: async (fusionId: string) => {
      const events = [...table(COLLECTIONS.identityProvisioningLog).values()].filter((row) => row.FUSIONID === fusionId && row.milestone === "PROVISIONING_COMPLETE");
      return { complete: events.length === 1, eventID: events.length === 1 ? events[0].eventID : "" };
    },
    readRestrictionState: async () => ({ result: restrictionState, blocked: restrictionState !== "CLEAR", manualReview: false }),
    readTesterRunAuthority: async (fusionId: string, wixMemberId: string, contactId: string, now = commandNow()) => {
      const matches = [...testerRuns.values()].filter((run) => run.boundFUSIONID === fusionId);
      if (!matches.length) return { required: false, active: false };
      if (matches.length !== 1) return { required: true, active: false };
      const run = matches[0];
      const issuedAt = new Date(run.issuedAt).getTime();
      const expiresAt = new Date(run.expiresAt).getTime();
      const activatedAt = new Date(run.activatedAt).getTime();
      return {
        required: true,
        active: run.status === "ACTIVE" && run.scope === "EOI_PART1_TO_MEMBER_PORTAL_UAT"
          && run.boundWixMemberID === wixMemberId && run.boundContactID === contactId
          && Boolean(run.boundSubmissionID) && Boolean(run.boundEpisodeID)
          && Number.isFinite(issuedAt) && issuedAt <= now && Number.isFinite(activatedAt) && activatedAt <= now
          && Number.isFinite(expiresAt) && expiresAt > now && expiresAt - issuedAt <= 24 * 60 * 60 * 1000
          && !testerRevocations.has(`REVOKED:${run._id}`),
      };
    },
  };
  let eligibilityNonce = 0;
  eligibilityHandler = createC0ProvisioningEligibilityReadHandler({
    data: c0Data,
    getSecret: async () => fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET,
    nonceStore: { has: async (nonce: string) => eligibleNonces.has(nonce), reserve: async (nonce: string) => { if (eligibleNonces.has(nonce)) return false; eligibleNonces.add(nonce); return true; } },
    lifecycleClient, membersAdapter, contactsAdapter, readers, now: commandNow,
  });
  const c0RestrictionDependencies = { findActiveRestrictedMatchesBySignals: async () => { screeningCount += 1; return []; } };
  const provisioner = createPart1MemberLoginProvisioner({
    data: c0Data, getSecret: async (name: string) => fixedSecrets[name], lifecycleClient,
    contactsAdapter,
    fetchImpl: c0LifecycleFetch,
    now: commandNow,
    url: "https://portal.gymfusion.com.au/api/internal/c0/account-provisioning",
  });

  const {
    TESTER_RUN_ALLOWED_SYNTHETIC_EMAIL,
    TESTER_RUN_SIGNING_SECRET,
    issueTesterRun,
    redeemTesterRunActivation,
    authorizeTesterRunForPart1,
    bindTesterRunToTrustedProvisioning,
  } = await import(c0Module("c0PreReleaseTesterRunCore.js"));
  const testerRuns = new Map<string, any>();
  const testerRevocations = new Map<string, any>();
  const testerClaims = new Map<string, any>();
  const testerBindingClaims = new Map<string, any>();
  const activeSyntheticApplicants = new Map<string, any>();
  let testerAuditSequence = 0;
  const testerAdapters: any = {
    now: commandNow,
    newAuditID: () => `synthetic-tester-audit-${++testerAuditSequence}`,
    findStaffDirectoryByEmail: async (email: string) => [{ _id: "synthetic-staff", staffID: "synthetic-staff", email }],
    findRoleAssignmentsByStaffID: async (staffID: string) => [{ staffID, staffRoleID: "synthetic-studio-manager", active: true }],
    getStaffRole: async () => ({ roleKey: "STUDIO_MANAGER", active: true }),
    findPermissionRules: async ({ permissionKey, permissionScope }: any) => [{
      _id: `synthetic-rule-${permissionKey}`, staffRoleID: "synthetic-studio-manager", permissionKey, permissionScope,
      active: true, canView: true, canCreate: permissionKey.endsWith("ISSUE"), canEdit: permissionKey.endsWith("REVOKE"),
      canDelete: false, canOverride: false,
    }],
    appendPermissionAudit: async (row: any) => row,
    verifySyntheticIdentityAvailability: async (email: string) => ({ ok: true, available: email === TESTER_RUN_ALLOWED_SYNTHETIC_EMAIL }),
    claimActiveApplicant: async ({ applicantEmailHmac, runID, expiresAt }: any) => {
      const current = activeSyntheticApplicants.get(applicantEmailHmac);
      if (current && current.expiresAt > commandNow() && current.state === "ACTIVE") return { state: "ACTIVE_EXISTS" };
      activeSyntheticApplicants.set(applicantEmailHmac, { runID, expiresAt, state: "ACTIVE" });
      return { state: "ACQUIRED" };
    },
    markActiveApplicantRevoked: async ({ applicantEmailHmac, runID }: any) => {
      const current = activeSyntheticApplicants.get(applicantEmailHmac);
      if (!current || current.runID !== runID) return { ok: false };
      current.state = "REVOKED";
      return { ok: true };
    },
    insertRun: async (row: any) => { if (testerRuns.has(row._id)) throw new Error("duplicate"); testerRuns.set(row._id, row); return row; },
    getRun: async (runID: string) => testerRuns.get(runID) || null,
    findRunsByApplicantHmac: async (digest: string) => [...testerRuns.values()].filter((run) => run.applicantEmailHmac === digest),
    findRunsByActivationHmac: async (digest: string) => [...testerRuns.values()].filter((run) => run.activationCodeHmac === digest),
    updateRun: async (row: any) => { testerRuns.set(row._id, row); return row; },
    insertRevocation: async (row: any) => { if (testerRevocations.has(row._id)) throw new Error("duplicate"); testerRevocations.set(row._id, row); return row; },
    getRevocation: async (id: string) => testerRevocations.get(id) || null,
    claimActivation: async ({ runID, activationCodeHmac }: any) => {
      const key = `${runID}:${activationCodeHmac}`;
      if (testerClaims.has(key)) return { state: "CONFLICT" };
      testerClaims.set(key, "CLAIMED");
      return { state: "ACQUIRED" };
    },
    completeActivation: async ({ runID, activationCodeHmac }: any) => {
      const key = `${runID}:${activationCodeHmac}`;
      if (testerClaims.get(key) !== "CLAIMED") return false;
      testerClaims.set(key, "COMPLETED");
      return true;
    },
    claimPart1Use: async ({ runID, payloadDigest }: any) => {
      const prior = testerClaims.get(`PART1:${runID}`);
      if (!prior) { testerClaims.set(`PART1:${runID}`, { payloadDigest, state: "CLAIMED" }); return { state: "ACQUIRED" }; }
      if (prior.payloadDigest !== payloadDigest) return { state: "CONFLICT" };
      return { state: prior.state === "COMPLETED" ? "REPLAY_SAME" : "IN_PROGRESS" };
    },
    completePart1Use: async ({ runID, payloadDigest }: any) => {
      const prior = testerClaims.get(`PART1:${runID}`);
      if (!prior || prior.payloadDigest !== payloadDigest) return false;
      prior.state = "COMPLETED";
      return true;
    },
    claimBinding: async ({ runID, operationKey, ids }: any) => {
      const key = `${runID}:${operationKey}`;
      const payload = JSON.stringify(ids);
      const prior = testerBindingClaims.get(key);
      if (prior) return prior.payload === payload && prior.state === "COMPLETED" ? { state: "REPLAY_SAME" } : { state: "CONFLICT" };
      testerBindingClaims.set(key, { payload, state: "CLAIMED" });
      return { state: "ACQUIRED" };
    },
    completeBinding: async ({ runID, operationKey }: any) => {
      const prior = testerBindingClaims.get(`${runID}:${operationKey}`);
      if (!prior || prior.state !== "CLAIMED") return false;
      prior.state = "COMPLETED";
      return true;
    },
  };
  const issuedTesterRun = await issueTesterRun({
    member: { _id: "synthetic-staff-member", loginEmail: "manager@example.test", emailVerified: true },
    applicantEmail: TESTER_RUN_ALLOWED_SYNTHETIC_EMAIL,
    syntheticApplicantConfirmed: true,
    lifetimeMs: 24 * 60 * 60 * 1000,
    secret: fixedSecrets[TESTER_RUN_SIGNING_SECRET],
    adapters: testerAdapters,
  });
  assert.equal(issuedTesterRun.ok, true, "local fixture must issue authority through the real C0 core");
  const activatedTesterRun = await redeemTesterRunActivation({
    activationCode: issuedTesterRun.activationCode,
    secret: fixedSecrets[TESTER_RUN_SIGNING_SECRET],
    adapters: testerAdapters,
    now: commandNow(),
  });
  assert.equal(activatedTesterRun.ok, true, "local fixture must activate authority through the real C0 core");

  const submissionId = "e0d10530-43bd-4d40-b2ae-5b603c97a421";
  const publicPayload = { submissionId, formId: "eoi_part1", formPart: "PART_1", formVersion: 1,
    email: TESTER_RUN_ALLOWED_SYNTHETIC_EMAIL, fields: { email: TESTER_RUN_ALLOWED_SYNTHETIC_EMAIL, age_eligibility_confirmation: "18_OR_OVER" },
    testerRun: { runID: issuedTesterRun.runID, token: activatedTesterRun.token } };
  const capture = new Map<string, any>();
  const publicDeps = {
    ...c0RestrictionDependencies,
    now: commandNow,
    authorizeTesterRun: (rawPayload: any) => authorizeTesterRunForPart1({
      rawPayload, secret: fixedSecrets[TESTER_RUN_SIGNING_SECRET], adapters: testerAdapters, now: commandNow(),
    }),
    bindTesterRun: ({ testerRun, trustedReadback, normalChecks }: any) => bindTesterRunToTrustedProvisioning({
      runID: testerRun.runID, token: testerRun.token, applicantEmail: testerRun.applicantEmail,
      trustedReadback, normalChecks, claimBinding: testerAdapters.claimBinding,
      completeBinding: testerAdapters.completeBinding, adapters: testerAdapters,
      secret: fixedSecrets[TESTER_RUN_SIGNING_SECRET], now: commandNow(),
    }),
    completeTesterRun: async ({ testerRun }: any) => ({
      ok: await testerAdapters.completePart1Use({ runID: testerRun.runID, payloadDigest: testerRun.payloadDigest }),
    }),
    lifecycleCommand: async (operation: string, input: any) => {
      const result = await lifecycleClient.command(operation, input);
      lifecycleTrace.push(`${operation}:${result?.code || "NO_CODE"}`);
      return result;
    },
    createSubmissionCorrelationHmacs: lifecycleClient.correlationHmacs,
    lookupSubmission: async (id: string) => capture.get(id)?.submission || null,
    createUnverifiedPublicIntakeEpisode: async ({ submissionId: id }: any) => {
      const episodeId = `episode-${id}`;
      const episode = { _id: episodeId, episodeID: episodeId, episodeId, wixMemberID: null, FUSIONID: null, crmContactID: null, episodeStatus: "open" };
      table(COLLECTIONS.episodes).set(episodeId, episode);
      return { episodeId };
    },
    storeSubmissionImmutable: async (row: any) => {
      const saved = { ...row, _id: row.submissionId, submissionID: row.submissionId, submissionId: row.submissionId, episodeID: row.episodeId };
      table(COLLECTIONS.submissions).set(saved._id, saved);
      capture.set(row.submissionId, { ...(capture.get(row.submissionId) || {}), submission: saved });
    },
    storeSubmissionAnswers: async (row: any) => {
      for (const answer of row.answers || []) {
        const saved = { ...answer, _id: `answer-${row.submissionId}-${answer.crmFieldName}`,
          submissionID: row.submissionId, submissionId: row.submissionId, episodeID: row.episodeId };
        table(COLLECTIONS.answers).set(saved._id, saved);
      }
    },
    runTrustedIdentityProvisioning: async (id: string) => {
      failureStage = "trusted identity provisioning";
      if (!identity) {
        allocations += 1;
        identity = {
          FUSIONID: "JF1226-7VKM", wixMemberID: `wix-member-${id.slice(0, 8)}`,
          contactID: `wix-contact-${id.slice(0, 8)}`, provisioningIntentID: id,
          eventID: `event-${id}`, email: TESTER_RUN_ALLOWED_SYNTHETIC_EMAIL,
        };
        const canonical = { _id: identity.FUSIONID, ...identity, crmContactID: identity.contactID,
          canonicalSubjectReference: `submission:${id}`, lifecycleRevision: "" };
        table(COLLECTIONS.canonicalIdentityRegistry).set(canonical._id, canonical);
        table("WixMembers").set(identity.wixMemberID, { _id: identity.wixMemberID, status: "APPROVED", approved: true, loginEmail: identity.email });
        table("Contacts").set(identity.contactID, { _id: identity.contactID, primaryInfo: { email: identity.email }, info: { name: { first: "Synthetic", last: "Applicant" } } });
        table(COLLECTIONS.membersCurrent).set(`mc-${id}`, { _id: `mc-${id}`, FUSIONID: identity.FUSIONID,
          wixMemberID: identity.wixMemberID, crmContactID: identity.contactID, dobNormalized: "1990-06-15", eoiParts234SummaryJson: "{}" });
        const episode = table(COLLECTIONS.episodes).get(`episode-${id}`);
        Object.assign(episode, { FUSIONID: identity.FUSIONID, wixMemberID: identity.wixMemberID, crmContactID: identity.contactID });
        const submission = table(COLLECTIONS.submissions).get(id);
        Object.assign(submission, { FUSIONID: identity.FUSIONID, crmContactID: identity.contactID });
        table(COLLECTIONS.identityProvisioningLog).set(`complete-${id}`, { _id: `complete-${id}`, eventID: identity.eventID,
          provisioningIntentID: id, submissionId: id, episodeId: `episode-${id}`, subjectReference: `submission:${id}`,
          FUSIONID: identity.FUSIONID, wixMemberID: identity.wixMemberID, crmContactID: identity.contactID,
          milestone: "PROVISIONING_COMPLETE" });
      }
      return { ok: true, context: { ...identity, crmContactID: identity.contactID,
        canonical: { FUSIONID: identity.FUSIONID, canonicalSubjectReference: `submission:${id}` } } };
    },
    initializeC0LifecycleForPart1: async (_id: string, provisioning: any) => {
      failureStage = "C0 lifecycle initialization";
      const current = await lifecycleAdapter.read(identity.FUSIONID);
      if (current.ok) return { ok: true, lifecycleRevision: current.record.lifecycleRevision };
      const transition = await lifecycleAdapter.transition({
        FUSIONID: identity.FUSIONID, nextState: "CURRENT", actor: "C0_PROVISIONING",
        reason: "PART1_PROVISIONING_COMPLETE", correlationId: submissionId,
        identity: { FUSIONID: identity.FUSIONID, wixMemberID: identity.wixMemberID,
          crmContactID: identity.contactID, provisioningIntentID: submissionId, eventID: identity.eventID },
        initializeAuthorized: true,
        gates: { authoritativeC0Approval: provisioning?.ok === true, approvedWixMemberLinkage: true,
          eligibilityState: "ELIGIBLE", restrictionState: restrictionState, provisioningComplete: true },
      });
      if (!transition.ok) return { ok: false, code: transition.code };
      return { ok: true, lifecycleRevision: transition.lifecycleRevision };
    },
    linkSubmissionMember: async (id: string, provisioning: any) => {
      failureStage = "submission/member linkage";
      const row = table(COLLECTIONS.submissions).get(id);
      if (!row || row.wixMemberID && row.wixMemberID !== provisioning.context.wixMemberID) return { ok: false };
      row.wixMemberID = provisioning.context.wixMemberID;
      return { ok: true, submissionId: id, episodeId: row.episodeID, wixMemberId: row.wixMemberID };
    },
    verifyPart1ProvisioningReadback: async (id: string, provisioning: any) => {
      failureStage = "exact provisioning readback";
      const submission = table(COLLECTIONS.submissions).get(id);
      const episode = submission && table(COLLECTIONS.episodes).get(submission.episodeID);
      const canonical = table(COLLECTIONS.canonicalIdentityRegistry).get(identity.FUSIONID);
      const member = table(COLLECTIONS.membersCurrent).get(`mc-${id}`);
      const lifecycle = await lifecycleAdapter.read(identity.FUSIONID);
      const exact = submission?.wixMemberID === identity.wixMemberID && episode?.FUSIONID === identity.FUSIONID
        && episode?.wixMemberID === identity.wixMemberID && episode?.crmContactID === identity.contactID
        && canonical?.wixMemberID === identity.wixMemberID && canonical?.crmContactID === identity.contactID
        && member?.FUSIONID === identity.FUSIONID && member?.wixMemberID === identity.wixMemberID
        && lifecycle.ok && lifecycle.record.lifecycleRevision;
      return exact ? { ok: true, submissionId: id, episodeId: episode.episodeID,
        fusionId: identity.FUSIONID, wixMemberId: identity.wixMemberID, contactId: identity.contactID } : { ok: false };
    },
    provisionPortalAccount: async ({ submissionId: id, emailNormalized, provisioningResult }: any) => {
      const current = await lifecycleAdapter.read(identity.FUSIONID);
      const record = current?.record || {};
      const authorityHmacs = await lifecycleClient.lifecycleIdentifierHmacs({
        FUSIONID: record.FUSIONID || record.fusionId,
        wixMemberID: record.wixMemberID || record.wixMemberId,
        contactId: record.crmContactID || record.contactId,
        provisioningIntentId: record.provisioningIntentID || record.provisioningIntentId,
        eventId: record.eventID || record.eventId,
      });
      const authority = await lifecycleClient.readLifecycleAuthority(authorityHmacs.fusionIdHmac, identity.FUSIONID);
      const matches = authority?.authority && {
        state: authority.authority.state === "READY",
        revision: authority.authority.lifecycleRevision === String(record.lifecycleRevision),
        fusion: authority.authority.fusionIdHmac === authorityHmacs.fusionIdHmac,
        member: authority.authority.wixMemberIdHmac === authorityHmacs.wixMemberIdHmac,
        contact: authority.authority.contactIdHmac === authorityHmacs.contactIdHmac,
        intent: authority.authority.provisioningIntentIdHmac === authorityHmacs.provisioningIntentIdHmac,
        event: authority.authority.eventIdHmac === authorityHmacs.eventIdHmac,
        generation: Number(authority.authority.generation) === Number(record.authorizationGeneration || 1),
        lifecycle: authority.authority.lifecycleState === record.lifecycleState,
        eligibility: authority.authority.eligibilityState === record.eligibilityState,
        restriction: authority.authority.restrictionState === record.restrictionState,
        provisioning: Boolean(authority.authority.provisioningComplete) === Boolean(record.provisioningComplete),
      };
      fetchTrace.push(`authority-match:${JSON.stringify(matches)}`);
      const result = await provisioner({ submissionId: id, emailNormalized, provisioningResult });
      failureStage = `account provisioning: ${result?.setupDispatchState || result?.code || result?.ok}`;
      return result;
    },
  };

  const previousFetch = globalThis.fetch;
  try {
    const { submitPublicPart1Submission } = await import(c0Module("eoiPart1PublicService.js"));
    const first = await submitPublicPart1Submission(publicPayload, publicDeps);
    assert.equal(first.ok, true, `${JSON.stringify(first)} stage=${failureStage} trace=${lifecycleTrace.join(",")} fetch=${fetchTrace.join(",")}`);
    assert.equal(first.status, "SUBMITTED");
    assert.equal(screeningCount, 1);
    assert.equal(allocations, 1);
    const provisionedUser = await db.prepare("SELECT id FROM user WHERE email = ?1").bind(identity.email).first();
    const currentBinding = provisionedUser ? await getEligibilityBinding(db as never, String(provisionedUser.id)) : undefined;
    const authorityAfterProvisioning = currentBinding ? await verifyCurrentC0Eligibility(db as never, currentBinding,
      fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET, { endpointUrl: endpoint, fetchImpl: c0EligibilityFetch }) : { ok: false, code: "NO_ACCOUNT_BINDING" };
    fetchTrace.push(`post-account-authority:${authorityAfterProvisioning.ok ? "PASS" : authorityAfterProvisioning.code}`);
    assert.equal(setupEmails.length, 1, `setup dispatch missing; ${failureStage}; ${fetchTrace.join(",")}`);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM user").first())?.n, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM password_setup_intents").first())?.n, 1);

    const retry = await submitPublicPart1Submission(publicPayload, publicDeps);
    assert.equal(retry.ok, true);
    assert.equal(retry.status, "ALREADY_RECEIVED");
    assert.equal(screeningCount, 1, "retry must not screen twice");
    assert.equal(allocations, 1, "retry must not allocate a second identity");
    assert.equal(setupEmails.length, 1, "retry must not dispatch a duplicate email");
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM user").first())?.n, 1);

    const activationToken = new URL(setupEmails[0]).searchParams.get("token");
    assert.ok(activationToken);
    const redemption = await redeemPasswordSetupToken({ token: activationToken, newPassword: "Synthetic-Password-123" }, {
      db: db as never, eligibilitySecret: fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET,
      eligibilityUrl: endpoint, fetchImpl: c0LifecycleFetch, hashPassword,
    });
    assert.deepEqual(redemption, { ok: true, code: "PASSWORD_CREATED" });

    const workerModule = await import("cloudflare:workers");
    Object.assign(workerModule.env, {
      BETTER_AUTH_DB: db,
      C0_PROVISIONING_ELIGIBILITY_READ_SECRET: fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET,
      C0_PROVISIONING_ELIGIBILITY_READ_URL: endpoint,
      TURNSTILE_SECRET_KEY: "synthetic-turnstile-secret",
      MEMBERS_PORTAL_URL: "http://localhost:4321/dashboard",
    });
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) return Response.json({ success: true, action: "member_login", hostname: "portal.gymfusion.com.au" });
      if (new URL(url).pathname === "/_functions/member_login_provisioning_eligibility_read") {
        const request = input instanceof Request ? new Request(input, init) : new Request(url, init);
        return eligibilityHandler(request);
      }
      return c0LifecycleFetch(input, init);
    };
    const { requireCurrentPortalAuthority } = await import("../src/lib/c0-eligibility.ts");
    const authorityProbe = await requireCurrentPortalAuthority(db as never, String(provisionedUser?.id || ""),
      fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET, {
        endpointUrl: endpoint, fetchImpl: async (input, init) => {
          const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
          return eligibilityHandler(request);
        },
      });
    assert.equal(authorityProbe.ok, true, `pre-login C0 authority failed: ${authorityProbe.ok ? "ok" : authorityProbe.code}; ${fetchTrace.join(",")}`);
    const { POST: login } = await import("../src/pages/api/auth/login.ts");
    const loginResponse = await login({ request: new Request("http://localhost:4321/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: identity.email, password: "Synthetic-Password-123", turnstileToken: "synthetic-turnstile-token" }),
    }) } as any);
    assert.equal(loginResponse.status, 200, await loginResponse.clone().text());
    const cookie = String(loginResponse.headers.get("set-cookie") || "").split(";")[0];
    assert.match(cookie, /session/);

    const userRow = await db.prepare("SELECT id FROM user WHERE email = ?1").bind(identity.email).first();
    const userId = String(userRow.id);
    mapping.set(userId, { fusionId: identity.FUSIONID, wixMemberId: identity.wixMemberID, contactId: identity.contactID });
    canonical.set(identity.wixMemberID, { FUSIONID: identity.FUSIONID, wixMemberID: identity.wixMemberID, crmContactID: identity.contactID });
    lifecycleRecords.set(identity.FUSIONID, { lifecycleRevision: "1", authorizationGeneration: 1,
      wixMemberID: identity.wixMemberID, crmContactID: identity.contactID,
      provisioningIntentID: identity.provisioningIntentID, eventID: identity.eventID,
      lifecycleState: "CURRENT", eligibilityState: "ELIGIBLE", restrictionState: "CLEAR", provisioningComplete: true });
    const member = table(COLLECTIONS.membersCurrent).get(`mc-${submissionId}`);
    const episode = table(COLLECTIONS.episodes).get(`episode-${submissionId}`);
    table(COLLECTIONS.episodes).set(episode.episodeID, episode);
    const portalPreflight = await preflightEoiParts234Eligibility({ data: c0Data, collections: COLLECTIONS,
      memberId: identity.wixMemberID, fusionId: identity.FUSIONID });
    assert.equal(portalPreflight.ok, true, `C0 Part 2 preflight denied the completed Part 1: ${JSON.stringify(portalPreflight)}`);

    const integratedAuth = createEmbeddedAuth(db as never, "http://localhost:4321", undefined,
      createSessionAuthorityCheck(db as never, fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET, endpoint));
    const cookieSession = await integratedAuth.api.getSession({ headers: new Headers({ cookie }) });
    assert.ok(cookieSession?.user?.id, "issued session cookie must resolve to the synthetic account");
    setPortalSubmissionTestAdapters({
      cutoverPaused: true,
      session: async (request: Request) => integratedAuth.api.getSession({ headers: request.headers }),
      mapping: async (_db: unknown, id: string) => getActiveIdentityMapping(db as never, id),
      authority: async (_db: unknown, id: string) => requireCurrentPortalAuthority(db as never, id,
        fixedSecrets.MEMBER_LOGIN_C0_PROVISIONING_ELIGIBILITY_READ_SECRET, { endpointUrl: endpoint, fetchImpl: c0LifecycleFetch }),
      fetch: bridgeFetch,
    });
    const postCookie = async (route: any, part: "2" | "3" | "4", id: string, answer: string) => route({ request: new Request("http://localhost:4321/api/eoi", {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(payload(part, id, answer)),
    }) });
    restrictionState = "ACTIVE";
    const heldProgression = await postCookie(post3, "3", `held-${submissionId}`, "held");
    assert.equal(heldProgression.status, 401, "a current C0 hold must deny later progression");
    restrictionState = "CLEAR";
    const part2Response = await postCookie(post2, "2", `part2-${submissionId}`, "part2");
    assert.equal(part2Response.status, 200, `Part 2 submission should succeed: ${await part2Response.clone().text()}`);
    const part2Stored = [...table("EOIParts234SubmissionsImmutable").values()].some((row) => row.wixMemberID === identity.wixMemberID && row.eoiPart === "2");
    assert.equal(part2Stored, true);
    const p3 = await postCookie(post3, "3", `part3-${submissionId}`, "part3");
    assert.equal(p3.status, 200, await p3.clone().text());
    const p4 = await postCookie(post4, "4", `part4-${submissionId}`, "part4");
    assert.equal(p4.status, 200, await p4.clone().text());
    const storedParts = ["2", "3", "4"].map((part) => [...table("EOIParts234SubmissionsImmutable").values()].find((row) => row.wixMemberID === identity.wixMemberID && row.eoiPart === part));
    assert.ok(storedParts.every(Boolean), "all three part submissions must persist for the Part 1 identity");
    assert.ok(storedParts.every((row) => row.episodeID === `episode-${submissionId}`));

    const revocationID = `REVOKED:${issuedTesterRun.runID}`;
    testerRevocations.set(revocationID, { _id: revocationID, runID: issuedTesterRun.runID });
    const writesBeforeRevokedAttempt = table("EOIParts234SubmissionsImmutable").size;
    const revokedAttempt = await postCookie(post3, "3", `revoked-${submissionId}`, "must-not-write");
    assert.equal(revokedAttempt.status, 401, "revocation during the maintenance pause must deny portal authorization");
    assert.equal(table("EOIParts234SubmissionsImmutable").size, writesBeforeRevokedAttempt,
      "revoked tester authority must be rejected before a Parts 2–4 write");
    testerRevocations.delete(revocationID);

    const userIdForStaleCheck = String(userRow.id);
    await db.prepare("UPDATE better_auth_identity_mapping SET c0_revision = '2' WHERE better_auth_user_id = ?1").bind(userIdForStaleCheck).run();
    await db.prepare("UPDATE portal_account_status SET c0_revision = '2' WHERE better_auth_user_id = ?1").bind(userIdForStaleCheck).run();
    const staleRevision = await postCookie(post2, "2", `stale-${submissionId}`, "stale");
    assert.equal(staleRevision.status, 401, "a D1 identity snapshot that disagrees with C0 must deny progression");
    await db.prepare("UPDATE better_auth_identity_mapping SET c0_revision = '1' WHERE better_auth_user_id = ?1").bind(userIdForStaleCheck).run();
    await db.prepare("UPDATE portal_account_status SET c0_revision = '1' WHERE better_auth_user_id = ?1").bind(userIdForStaleCheck).run();

    const unauthenticated = await post2({ request: new Request("http://localhost:4321/api/eoi", { method: "POST", body: JSON.stringify(payload("2", `no-cookie-${submissionId}`, "denied")) }) } as any, "2", `no-cookie-${submissionId}`, "denied");
    assert.notEqual(unauthenticated.status, 200);
  } finally {
    globalThis.fetch = previousFetch;
    clearPortalSubmissionTestAdapters();
    sqlite.close();
  }
});
