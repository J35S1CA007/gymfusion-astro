import { env } from "cloudflare:workers";
import { createHmac } from "node:crypto";
import { createEmbeddedAuth } from "./better-auth";
import { getActiveIdentityMapping } from "./identity-mapping";
import { buildC0BridgeRequest } from "./c0-bridge-hmac";
import { createSessionAuthorityCheck, requireCurrentPortalAuthority } from "./c0-eligibility";
import { resolveCompatibleMemberSession } from "./legacy-session-compatibility";
import { isCutoverPaused, testerRunAuthorityAllowsCutover } from "./cutover-pause";
import type { AuthRuntimeBindings } from "./auth-store.ts";

const PATH = "/_functions/member_portal_submission_bridge";
const operationByPart = { "2": "EOI_PART_2", "3": "EOI_PART_3", "4": "EOI_PART_4" } as const;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function opaqueSubmissionCorrelation(secret: string, operation: string, source: string): string {
  return createHmac("sha256", secret).update(`GF-PORTAL-SUBMISSION-CORRELATION-V1\n${operation}\n${source}`, "utf8").digest("hex");
}

type SubmissionAdapters = {
  session?: (request: Request) => Promise<unknown>;
  mapping?: (db: D1Database, userId: string) => Promise<{ fusionId: string; wixMemberId: string } | undefined>;
  authority?: (db: D1Database, userId: string) => Promise<{ ok: boolean; response?: { lifecycleRevision: string; generation: number; testerRunRequired?: boolean; testerRunActive?: boolean } }>;
  fetch?: typeof fetch;
  cutoverPaused?: boolean;
};

type SubmissionValidation =
  | { ok: true; payload: unknown }
  | { ok: false; status: number; code: string };

type SubmissionOptions = {
  validate?: (payload: unknown) => SubmissionValidation;
};

let testAdapters: SubmissionAdapters = {};

export function setPortalSubmissionTestAdapters(adapters: SubmissionAdapters) {
  testAdapters = { cutoverPaused: false, ...adapters };
}

export function clearPortalSubmissionTestAdapters() {
  testAdapters = {};
}

export async function submitPortalPart(request: Request, part: "2" | "3" | "4", payload: unknown, options: SubmissionOptions = {}) {
  const baseURL = new URL(request.url).origin;
  const bindings = env as unknown as { BETTER_AUTH_DB: D1Database; C0_PROVISIONING_ELIGIBILITY_READ_SECRET?: string; C0_PROVISIONING_ELIGIBILITY_READ_URL?: string } & AuthRuntimeBindings;
  const db = bindings.BETTER_AUTH_DB;
  const authorityBindings = bindings;
  const authoritySecret = String(authorityBindings.C0_PROVISIONING_ELIGIBILITY_READ_SECRET ?? "");
  const authorityUrl = String(authorityBindings.C0_PROVISIONING_ELIGIBILITY_READ_URL ?? "");
  const cutoverPaused = testAdapters.cutoverPaused ?? isCutoverPaused((bindings as { CREDENTIAL_CUTOVER_STATE?: string }).CREDENTIAL_CUTOVER_STATE);
  const auth = testAdapters.session ? null : createEmbeddedAuth(db, baseURL, undefined, createSessionAuthorityCheck(db, authoritySecret, authorityUrl));
  const session = testAdapters.session ? await testAdapters.session(request) : await resolveCompatibleMemberSession(request, {
    db, bindings, getBetterAuthSession: (incoming) => auth!.api.getSession({ headers: incoming.headers }),
  });
  if (!session) return { ok: false as const, status: 401, code: "UNAUTHENTICATED" };
  const userId = (session as { user?: { id?: string } }).user?.id;
  let authority: Awaited<ReturnType<typeof requireCurrentPortalAuthority>> | { ok: boolean; response?: { lifecycleRevision: string; generation: number; testerRunRequired?: boolean; testerRunActive?: boolean } } | null = null;
  if (testAdapters.authority) authority = await testAdapters.authority(db, String(userId ?? ""));
  else if (!testAdapters.session) authority = await requireCurrentPortalAuthority(db, String(userId ?? ""), authoritySecret, { endpointUrl: authorityUrl });
  if (authority && (!authority.ok || !authority.response)) return { ok: false as const, status: 401, code: "UNAUTHENTICATED" };
  if (cutoverPaused && (!authority?.ok || !authority.response || !testerRunAuthorityAllowsCutover(authority.response, true))) {
    return { ok: false as const, status: 401, code: "UNAUTHENTICATED" };
  }
  const mapping = testAdapters.mapping ? await testAdapters.mapping(db, String(userId ?? "")) : await getActiveIdentityMapping(db, String(userId ?? ""));
  if (!mapping) return { ok: false as const, status: 401, code: "UNAUTHENTICATED" };
  const validation = options.validate ? options.validate(payload) : { ok: true as const, payload };
  if (!validation.ok) return { ok: false as const, status: validation.status, code: validation.code };
  const submissionID = validation.payload && typeof validation.payload === "object"
    ? String((validation.payload as { submissionID?: unknown; submissionId?: unknown }).submissionID
      || (validation.payload as { submissionId?: unknown }).submissionId || "").trim()
    : "";
  const bridgeSecret = String((env as { C0_BRIDGE_SIGNING_SECRET?: string }).C0_BRIDGE_SIGNING_SECRET ?? "");
  if (!bridgeSecret) return { ok: false as const, status: 502, code: "SUBMISSION_UNAVAILABLE" };
  const operation = operationByPart[part];
  const correlationId = opaqueSubmissionCorrelation(bridgeSecret, operation, submissionID || stableJson(validation.payload));
  const authorityResponse = authority?.ok && authority.response ? authority.response : null;
  const body = JSON.stringify({
    operation,
    correlationId,
    fusionId: mapping.fusionId,
    wixMemberId: mapping.wixMemberId,
    lifecycleRevision: authorityResponse?.lifecycleRevision ?? "test-revision",
    generation: authorityResponse?.generation ?? 1,
    payload: validation.payload,
  });
  const bridge = buildC0BridgeRequest({
    secret: bridgeSecret,
    path: PATH,
    body,
  });
  const response = await (testAdapters.fetch ?? fetch)(`https://www.gymfusion.com.au${PATH}`, { method: "POST", body, headers: { ...bridge.headers, "content-type": "application/json" } });
  const result = await response.json().catch(() => null) as { ok?: boolean; code?: string; submissionID?: string; duplicate?: boolean } | null;
  if (!response.ok || result?.ok !== true || typeof result.submissionID !== "string" || !result.submissionID.trim()) {
    const status = response.status === 400 ? 400 : response.status === 401 ? 401 : 502;
    return { ok: false as const, status, code: result?.code || "SUBMISSION_UNAVAILABLE" };
  }
  return { ok: true as const, status: 200, submissionID: result.submissionID, duplicate: result.duplicate };
}
