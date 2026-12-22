import { verifyC0BridgeRequest } from "./c0-bridge-hmac.ts";

export const FORM_SIGNATURE_COORDINATOR_PATH = "/api/internal/form-signature-coordinator";
const MAX_BODY_BYTES = 64 * 1024;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const DOCUMENT_CLASS = "EOI_PART_4_SIGNATURE";
const RESOLUTIONS = new Set(["STORED_CONFIRMED", "NO_STORAGE_CONFIRMED", "UNCERTAIN"]);
const NO_STORAGE_PROOFS = new Set(["PROVEN_ABSENT", "EXACT_OBJECT_ABSENT", "DEFINITIVE_NO_STORAGE"]);

type CoordinatorEnv = {
  FORM_SIGNATURE_COORDINATOR_SIGNING_SECRET?: string;
};
type SignatureContext = {
  contractVersion: 1;
  operationID: string;
  storageReferenceID: string;
  wixMemberID: string;
  FUSIONID: string;
  episodeID: string;
  formPart: "4";
  formVersion: 2;
  part4SubmissionID: string;
  documentClass: typeof DOCUMENT_CLASS;
  signatureSignedAt: string;
  canonicalAnswersSha256: string;
  sourceContentSha256: string;
  svgContentSha256: string;
};
type ClaimBody = SignatureContext & {
  operation: "CLAIM";
  generation?: number;
};
type ResolveBody = SignatureContext & {
  operation: "RESOLVE_ATTEMPT";
  generation: number;
  claimID: string;
  resolutionID: string;
  resolution: "STORED_CONFIRMED" | "NO_STORAGE_CONFIRMED" | "UNCERTAIN";
  proofType: string;
};
type EnterWriteBody = SignatureContext & {
  operation: "ENTER_WRITE";
  generation: number;
  claimID: string;
};

const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const text = (value: unknown) => value == null ? "" : String(value);

function validIdentifier(value: unknown) { return typeof value === "string" && IDENTIFIER.test(value); }
function validDigest(value: unknown) { return typeof value === "string" && DIGEST.test(value); }
function validPositiveInteger(value: unknown) { return Number.isSafeInteger(value) && Number(value) > 0; }
function canonical(value: Record<string, unknown>) { return JSON.stringify(value); }
function canonicalTimestamp(value: unknown) {
  if (typeof value !== "string" || !value) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && value === parsed.toISOString();
}
function exactKeys(value: object, required: string[], optional: string[] = []) {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => allowed.has(key));
}

const commonKeys = ["contractVersion", "operationID", "storageReferenceID", "wixMemberID", "FUSIONID", "episodeID", "formPart", "formVersion", "part4SubmissionID", "documentClass", "signatureSignedAt", "canonicalAnswersSha256", "sourceContentSha256", "svgContentSha256"];

function validContext(value: unknown): value is SignatureContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Partial<SignatureContext>;
  return body.contractVersion === 1
    && validIdentifier(body.operationID)
    && validIdentifier(body.storageReferenceID)
    && validIdentifier(body.wixMemberID)
    && validIdentifier(body.FUSIONID)
    && validIdentifier(body.episodeID)
    && body.formPart === "4"
    && body.formVersion === 2
    && validIdentifier(body.part4SubmissionID)
    && body.documentClass === DOCUMENT_CLASS
    && canonicalTimestamp(body.signatureSignedAt)
    && validDigest(body.canonicalAnswersSha256)
    && validDigest(body.sourceContentSha256)
    && validDigest(body.svgContentSha256);
}

function validRequest(value: unknown, operation: string, requiredExtra: string[] = [], optionalExtra: string[] = []): value is SignatureContext & Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return exactKeys(value, [...commonKeys, "operation", ...requiredExtra], optionalExtra) && (value as Record<string, unknown>).operation === operation && validContext(value);
}

function validClaim(value: unknown): value is ClaimBody {
  return validRequest(value, "CLAIM", [], ["generation"]) && ((value as ClaimBody).generation === undefined || validPositiveInteger((value as ClaimBody).generation));
}

function validResolve(value: unknown): value is ResolveBody {
  return validRequest(value, "RESOLVE_ATTEMPT", ["generation", "claimID", "resolutionID", "resolution", "proofType"])
    && validPositiveInteger((value as ResolveBody).generation)
    && validIdentifier((value as ResolveBody).claimID)
    && validIdentifier((value as ResolveBody).resolutionID)
    && RESOLUTIONS.has((value as ResolveBody).resolution)
    && validIdentifier((value as ResolveBody).proofType);
}

function validEnterWrite(value: unknown): value is EnterWriteBody {
  return validRequest(value, "ENTER_WRITE", ["generation", "claimID"])
    && validPositiveInteger((value as EnterWriteBody).generation)
    && validIdentifier((value as EnterWriteBody).claimID);
}

function rows(cursor: { toArray?: () => unknown[] }) {
  return typeof cursor?.toArray === "function" ? cursor.toArray() as Record<string, unknown>[] : [];
}

export class FormSignatureCoordinator {
  private readonly state: DurableObjectState;
  private readonly env: CoordinatorEnv;

  constructor(state: DurableObjectState, env: CoordinatorEnv) {
    this.state = state;
    this.env = env;
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS operation_binding (
        operation_id TEXT PRIMARY KEY,
        storage_reference_id TEXT NOT NULL,
        wix_member_id TEXT NOT NULL,
        fusion_id TEXT NOT NULL,
        part4_submission_id TEXT NOT NULL,
        episode_id TEXT NOT NULL,
        form_part TEXT NOT NULL,
        form_version INTEGER NOT NULL,
        document_class TEXT NOT NULL,
        signature_signed_at TEXT NOT NULL,
        canonical_answers_sha256 TEXT NOT NULL,
        source_content_sha256 TEXT NOT NULL,
        svg_content_sha256 TEXT NOT NULL,
        active_generation INTEGER NOT NULL
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS generation_history (
        generation INTEGER PRIMARY KEY,
        state TEXT NOT NULL,
        claim_id TEXT,
        claim_fingerprint TEXT,
        resolution_id TEXT,
        resolution_fingerprint TEXT,
        resolution TEXT,
        proof_type TEXT,
        next_generation INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  async fetch(request: Request) {
    if (request.method !== "POST") return response({ ok: false, code: "METHOD_NOT_ALLOWED" }, 405);
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) return response({ ok: false, code: "REQUEST_TOO_LARGE" }, 413);
    let body: unknown;
    try { body = JSON.parse(rawBody); } catch { return response({ ok: false, code: "INVALID_REQUEST" }, 400); }
    const path = new URL(request.url).pathname;
    if (path !== "/claim" && path !== "/resolve" && path !== "/enter-write") return response({ ok: false, code: "NOT_FOUND" }, 404);
    const verification = await this.verify(rawBody, request);
    if (!verification.ok) return response({ ok: false, code: "UNAUTHORIZED" }, 401);
    if (path === "/claim") {
      if (!validClaim(body)) return response({ ok: false, code: "INVALID_REQUEST" }, 400);
      return this.claim(body);
    }
    if (path === "/enter-write") {
      if (!validEnterWrite(body)) return response({ ok: false, code: "INVALID_REQUEST" }, 400);
      return this.enterWrite(body);
    }
    if (!validResolve(body)) return response({ ok: false, code: "INVALID_REQUEST" }, 400);
    return this.resolve(body);
  }

  private async verify(rawBody: string, request: Request) {
    const secret = text(this.env.FORM_SIGNATURE_COORDINATOR_SIGNING_SECRET);
    if (!secret) return { ok: false as const };
    return this.state.blockConcurrencyWhile(async () => verifyC0BridgeRequest({
      secret,
      method: "POST",
      path: FORM_SIGNATURE_COORDINATOR_PATH,
      body: rawBody,
      headers: Object.fromEntries(request.headers.entries()),
      nonceStore: {
        has: async (nonce: string) => Boolean(await this.state.storage.get(`nonce:${nonce}`)),
        reserve: async (nonce: string, expiresAt: number) => {
          if (await this.state.storage.get(`nonce:${nonce}`)) return false;
          await this.state.storage.put(`nonce:${nonce}`, expiresAt);
          return true;
        },
      },
    }));
  }

  private bindingMatches(row: Record<string, unknown>, body: ClaimBody | ResolveBody | EnterWriteBody) {
    return row.operation_id === body.operationID
      && row.storage_reference_id === body.storageReferenceID
      && row.wix_member_id === body.wixMemberID
      && row.fusion_id === body.FUSIONID
      && row.part4_submission_id === body.part4SubmissionID
      && row.episode_id === body.episodeID
      && row.form_part === body.formPart
      && Number(row.form_version) === body.formVersion
      && row.signature_signed_at === body.signatureSignedAt
      && row.canonical_answers_sha256 === body.canonicalAnswersSha256
      && row.source_content_sha256 === body.sourceContentSha256
      && row.svg_content_sha256 === body.svgContentSha256
      && row.document_class === body.documentClass;
  }

  private enterWrite(body: EnterWriteBody) {
    try {
      return response(this.state.storage.transactionSync(() => {
        const operation = rows(this.state.storage.sql.exec("SELECT * FROM operation_binding WHERE operation_id = ?", body.operationID))[0];
        if (!operation || !this.bindingMatches(operation, body)) return { ok: false, code: "CONFLICT" };
        if (Number(operation.active_generation) !== body.generation) return { ok: false, code: "GENERATION_RESOLVED", generation: body.generation };
        const generation = rows(this.state.storage.sql.exec("SELECT * FROM generation_history WHERE generation = ?", body.generation))[0];
        if (!generation || generation.claim_id !== body.claimID) return { ok: false, code: "CONFLICT", generation: body.generation };
        if (generation.state !== "STARTED") {
          return { ok: false, code: generation.state === "WRITE_ENTERED" ? "WRITE_ALREADY_ENTERED" : "GENERATION_RESOLVED", generation: body.generation, state: generation.state };
        }
        this.state.storage.sql.exec("UPDATE generation_history SET state = ?, updated_at = ? WHERE generation = ?", "WRITE_ENTERED", Date.now(), body.generation);
        return {
          ok: true,
          code: "WRITE_GRANTED",
          operationID: body.operationID,
          generation: body.generation,
          claimID: body.claimID,
          storageReferenceID: body.storageReferenceID,
          part4SubmissionID: body.part4SubmissionID,
          signatureSignedAt: body.signatureSignedAt,
          canonicalAnswersSha256: body.canonicalAnswersSha256,
          sourceContentSha256: body.sourceContentSha256,
          svgContentSha256: body.svgContentSha256,
        };
      }));
    } catch {
      return response({ ok: false, code: "INTERNAL_ERROR" }, 500);
    }
  }

  private claim(body: ClaimBody) {
    try {
      return response(this.state.storage.transactionSync(() => {
        const operation = rows(this.state.storage.sql.exec("SELECT * FROM operation_binding WHERE operation_id = ?", body.operationID))[0];
        let activeGeneration = body.generation || 1;
        if (!operation) {
          if (activeGeneration !== 1) return { ok: false, code: "CONFLICT" };
          const now = Date.now();
          this.state.storage.sql.exec(
            "INSERT INTO operation_binding (operation_id, storage_reference_id, wix_member_id, fusion_id, part4_submission_id, episode_id, form_part, form_version, document_class, signature_signed_at, canonical_answers_sha256, source_content_sha256, svg_content_sha256, active_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            body.operationID, body.storageReferenceID, body.wixMemberID, body.FUSIONID, body.part4SubmissionID, body.episodeID, body.formPart, body.formVersion, body.documentClass, body.signatureSignedAt, body.canonicalAnswersSha256, body.sourceContentSha256, body.svgContentSha256, 1,
          );
          this.state.storage.sql.exec(
            "INSERT INTO generation_history (generation, state, created_at, updated_at) VALUES (?, ?, ?, ?)",
            1, "OPEN", now, now,
          );
          activeGeneration = 1;
        } else {
          if (!this.bindingMatches(operation, body)) return { ok: false, code: "CONFLICT", generation: operation.active_generation };
          activeGeneration = Number(operation.active_generation);
          if (body.generation !== undefined && body.generation !== activeGeneration) {
            const old = rows(this.state.storage.sql.exec("SELECT * FROM generation_history WHERE generation = ?", body.generation))[0];
            return { ok: false, code: old ? "GENERATION_RESOLVED" : "CONFLICT", generation: body.generation, state: old?.state };
          }
        }
        const generation = rows(this.state.storage.sql.exec("SELECT * FROM generation_history WHERE generation = ?", activeGeneration))[0];
        if (!generation) return { ok: false, code: "INTERNAL_ERROR" };
        if (generation.state !== "OPEN") {
          if (generation.state === "STARTED") return { ok: false, code: "ALREADY_STARTED", generation: activeGeneration, claimID: generation.claim_id };
          return { ok: false, code: "GENERATION_RESOLVED", generation: activeGeneration, state: generation.state };
        }
        const claimID = globalThis.crypto?.randomUUID?.();
        if (!claimID) return { ok: false, code: "INTERNAL_ERROR" };
        const fingerprint = canonical({ operationID: body.operationID, generation: activeGeneration, claimID });
        this.state.storage.sql.exec("UPDATE generation_history SET state = ?, claim_id = ?, claim_fingerprint = ?, updated_at = ? WHERE generation = ?", "STARTED", claimID, fingerprint, Date.now(), activeGeneration);
        return { ok: true, code: "CLAIM_GRANTED", operationID: body.operationID, storageReferenceID: body.storageReferenceID, generation: activeGeneration, claimID };
      }));
    } catch {
      return response({ ok: false, code: "INTERNAL_ERROR" }, 500);
    }
  }

  private resolve(body: ResolveBody) {
    try {
      return response(this.state.storage.transactionSync(() => {
        const operation = rows(this.state.storage.sql.exec("SELECT * FROM operation_binding WHERE operation_id = ?", body.operationID))[0];
        if (!operation || !this.bindingMatches(operation, body)) return { ok: false, code: "CONFLICT" };
        const generation = rows(this.state.storage.sql.exec("SELECT * FROM generation_history WHERE generation = ?", body.generation))[0];
        if (!generation || generation.claim_id !== body.claimID) return { ok: false, code: "CONFLICT" };
        const fingerprint = canonical({ operationID: body.operationID, generation: body.generation, claimID: body.claimID, resolution: body.resolution, proofType: body.proofType });
        if (generation.resolution_fingerprint) {
          if (generation.resolution_fingerprint !== fingerprint) return { ok: false, code: "CONFLICT", generation: body.generation };
          return { ok: true, code: "RESOLVED", operationID: body.operationID, storageReferenceID: body.storageReferenceID, generation: body.generation, resolution: generation.resolution, state: generation.state, ...(generation.next_generation ? { nextGeneration: generation.next_generation } : {}) };
        }
        if (generation.state !== "STARTED" && generation.state !== "WRITE_ENTERED" && generation.state !== "UNCERTAIN") return { ok: false, code: "CONFLICT", generation: body.generation, state: generation.state };
        if (body.resolution === "NO_STORAGE_CONFIRMED" && generation.state !== "STARTED") return { ok: false, code: "CONFLICT", generation: body.generation, state: generation.state };
        if (body.resolution === "STORED_CONFIRMED" && generation.state !== "WRITE_ENTERED") return { ok: false, code: "CONFLICT", generation: body.generation, state: generation.state };
        if (body.resolution === "NO_STORAGE_CONFIRMED" && !NO_STORAGE_PROOFS.has(body.proofType)) return { ok: false, code: "CONFLICT", generation: body.generation };
        if (body.resolution === "STORED_CONFIRMED" && body.proofType !== "STORED_OBJECT_CONFIRMED") return { ok: false, code: "CONFLICT", generation: body.generation };
        const now = Date.now();
        if (body.resolution === "NO_STORAGE_CONFIRMED") {
          const nextGeneration = body.generation + 1;
          const next = rows(this.state.storage.sql.exec("SELECT * FROM generation_history WHERE generation = ?", nextGeneration))[0];
          if (next) return { ok: false, code: "CONFLICT", generation: body.generation };
          this.state.storage.sql.exec("UPDATE generation_history SET state = ?, resolution_id = ?, resolution_fingerprint = ?, resolution = ?, proof_type = ?, next_generation = ?, updated_at = ? WHERE generation = ?", "NO_STORAGE_CONFIRMED", body.resolutionID, fingerprint, body.resolution, body.proofType, nextGeneration, now, body.generation);
          this.state.storage.sql.exec("INSERT INTO generation_history (generation, state, created_at, updated_at) VALUES (?, ?, ?, ?)", nextGeneration, "OPEN", now, now);
          this.state.storage.sql.exec("UPDATE operation_binding SET active_generation = ? WHERE operation_id = ?", nextGeneration, body.operationID);
          return { ok: true, code: "RESOLVED", operationID: body.operationID, storageReferenceID: body.storageReferenceID, generation: body.generation, resolution: body.resolution, state: "NO_STORAGE_CONFIRMED", nextGeneration };
        }
        this.state.storage.sql.exec("UPDATE generation_history SET state = ?, resolution_id = ?, resolution_fingerprint = ?, resolution = ?, proof_type = ?, updated_at = ? WHERE generation = ?", body.resolution, body.resolutionID, fingerprint, body.resolution, body.proofType, now, body.generation);
        return { ok: true, code: "RESOLVED", operationID: body.operationID, storageReferenceID: body.storageReferenceID, generation: body.generation, resolution: body.resolution, state: body.resolution };
      }));
    } catch {
      return response({ ok: false, code: "INTERNAL_ERROR" }, 500);
    }
  }
}

export const __testHooks = { validClaim, validResolve, validEnterWrite, RESOLUTIONS, NO_STORAGE_PROOFS };
