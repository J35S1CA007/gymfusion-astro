import { createAuthStore, type AuthRuntimeBindings, type SessionRecord } from "./auth-store.ts";
import { getActiveIdentityMappingByWixMemberId } from "./identity-mapping.ts";

export const LEGACY_MEMBER_SESSION_COOKIE = "gf_member_session";
const LEGACY_ABSOLUTE_EXPIRY_CODE = "LEGACY_SESSION_EXPIRED";
const WIX_TOKEN_URL = "https://www.wixapis.com/oauth2/token";
const WIX_REFRESH_TIMEOUT_MS = 12_000;
const REFRESH_CLAIM_TTL_MS = 30_000;

type CookieEntry = { name: string; value: string };
type MemberSessionUser = { id: string; name?: string; email?: string };
export type CompatibleMemberSession = { authType: "better-auth" | "legacy"; user: MemberSessionUser };

function cookieEntries(request: Request): CookieEntry[] {
  const raw = request.headers.get("cookie") ?? "";
  if (!raw) return [];
  return raw.split(";").flatMap((part) => {
    const boundary = part.indexOf("=");
    if (boundary <= 0) return [];
    const name = part.slice(0, boundary).trim();
    if (!name) return [];
    return [{ name, value: part.slice(boundary + 1).trim() }];
  });
}

function betterAuthCookieName(name: string): boolean {
  return /^(?:__Secure-|__Host-)?better-auth\.session_(?:token|data)$/i.test(name);
}

function legacySessionId(request: Request): string | undefined {
  const values = cookieEntries(request).filter((entry) => entry.name === LEGACY_MEMBER_SESSION_COOKIE);
  if (values.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(values[0].value)) return undefined;
  return values[0].value;
}

function validSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<SessionRecord>;
  return typeof session.accessToken === "string" && session.accessToken.length > 0
    && typeof session.refreshToken === "string" && session.refreshToken.length > 0
    && Number.isSafeInteger(session.absoluteExpiresAt) && Number.isSafeInteger(session.expiresAt)
    && Number.isSafeInteger(session.version) && Number(session.version) > 0
    && Boolean(session.member && typeof session.member.memberId === "string" && session.member.memberId.trim());
}

function configuredClientId(bindings: AuthRuntimeBindings): string {
  return String(bindings.WIX_HEADLESS_CLIENT_ID ?? "").trim();
}

async function refreshLegacyToken(
  sessionId: string,
  session: SessionRecord,
  bindings: AuthRuntimeBindings,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<SessionRecord | undefined> {
  const store = createAuthStore(bindings);
  const startTime = now();
  const clientId = configuredClientId(bindings);
  if (!clientId || session.absoluteExpiresAt <= startTime) return undefined;
  const claimId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const claim = { claimId, expectedVersion: session.version, expiresAt: startTime + REFRESH_CLAIM_TTL_MS };
  let claimed = false;
  try {
    claimed = await store.claimSessionRefresh(sessionId, claim, startTime);
  } catch {
    return undefined;
  }
  if (!claimed) {
    const latest = await store.getSessionIfCurrent(sessionId).catch(() => undefined);
    return latest && validSessionRecord(latest) && latest.absoluteExpiresAt > now() && latest.expiresAt > now()
      ? latest
      : undefined;
  }

  const currentBeforeRefresh = await store.getSessionIfCurrent(sessionId).catch(() => undefined);
  if (!currentBeforeRefresh || currentBeforeRefresh.version !== session.version
      || currentBeforeRefresh.absoluteExpiresAt !== session.absoluteExpiresAt || session.absoluteExpiresAt <= now()) return undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), WIX_REFRESH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(WIX_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId, grantType: "refresh_token", refreshToken: session.refreshToken }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("refresh-failed");
    const payload = await response.json() as { access_token?: unknown; expires_in?: unknown; refresh_token?: unknown };
    if (typeof payload.access_token !== "string" || !payload.access_token
        || typeof payload.refresh_token !== "string" || !payload.refresh_token) throw new Error("refresh-response-invalid");
    const expiresIn = payload.expires_in === undefined ? 14_400 : Number(payload.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error("refresh-expiry-invalid");
    const completedAt = now();
    if (session.absoluteExpiresAt <= completedAt) throw new Error(LEGACY_ABSOLUTE_EXPIRY_CODE);
    const current = await store.getSessionIfCurrent(sessionId);
    if (!current || current.version !== session.version || current.absoluteExpiresAt !== session.absoluteExpiresAt) return undefined;
    const updated: SessionRecord = {
      ...session,
      accessToken: payload.access_token,
      expiresAt: completedAt + Math.max(60, expiresIn - 30) * 1000,
      refreshToken: payload.refresh_token,
      version: session.version + 1,
    };
    const committed = await store.updateSessionIfCurrent(sessionId, session.version, updated, claimId);
    if (!committed) return undefined;
    if (updated.absoluteExpiresAt <= now()) {
      await store.revokeSession(sessionId).catch(() => undefined);
      return undefined;
    }
    return updated;
  } catch {
    // Preserve the legacy fail-closed rule for uncertain refresh outcomes.
    await store.revokeSession(sessionId).catch(() => undefined);
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export async function getLegacyMemberSession(
  request: Request,
  bindings: AuthRuntimeBindings,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<SessionRecord | undefined> {
  const sessionId = legacySessionId(request);
  if (!sessionId || !bindings.MEMBER_LOGIN_AUTH_STATE) return undefined;
  const store = createAuthStore(bindings);
  const now = options.now ?? Date.now;
  let session: SessionRecord | undefined;
  try {
    session = await store.getSessionIfCurrent(sessionId);
  } catch {
    return undefined;
  }
  if (!validSessionRecord(session)) return undefined;
  if (session.absoluteExpiresAt <= now()) {
    await store.revokeSession(sessionId).catch(() => undefined);
    return undefined;
  }
  if (session.expiresAt > now()) return session;
  return refreshLegacyToken(sessionId, session, bindings, options.fetchImpl ?? fetch, now);
}

export async function revokeLegacyMemberSessions(request: Request, bindings: AuthRuntimeBindings): Promise<boolean> {
  const ids = [...new Set(cookieEntries(request)
    .filter((entry) => entry.name === LEGACY_MEMBER_SESSION_COOKIE && /^[A-Za-z0-9_-]{43}$/.test(entry.value))
    .map((entry) => entry.value))];
  if (!ids.length) return true;
  if (!bindings.MEMBER_LOGIN_AUTH_STATE) return false;
  const store = createAuthStore(bindings);
  const results = await Promise.allSettled(ids.map((id) => store.revokeSession(id)));
  return results.every((result) => result.status === "fulfilled");
}

export async function resolveCompatibleMemberSession(request: Request, input: {
  db: D1Database;
  bindings: AuthRuntimeBindings;
  getBetterAuthSession: (request: Request) => Promise<unknown>;
  getLegacySession?: (request: Request, bindings: AuthRuntimeBindings) => Promise<SessionRecord | undefined>;
}): Promise<CompatibleMemberSession | undefined> {
  const entries = cookieEntries(request);
  const betterAuthCookies = entries.filter((entry) => betterAuthCookieName(entry.name));
  if (betterAuthCookies.length) {
    const names = betterAuthCookies.map((entry) => entry.name);
    if (new Set(names).size !== names.length) return undefined;
    let session: unknown;
    try {
      session = await input.getBetterAuthSession(request);
    } catch {
      return undefined;
    }
    const user = (session as { user?: { id?: unknown; name?: unknown; email?: unknown } } | null)?.user;
    const id = typeof user?.id === "string" ? user.id.trim() : "";
    if (!id) return undefined;
    return {
      authType: "better-auth",
      user: {
        id,
        ...(typeof user?.name === "string" ? { name: user.name } : {}),
        ...(typeof user?.email === "string" ? { email: user.email } : {}),
      },
    };
  }

  const sessionId = legacySessionId(request);
  if (!sessionId) return undefined;
  let legacy: SessionRecord | undefined;
  try {
    legacy = await (input.getLegacySession ?? getLegacyMemberSession)(request, input.bindings);
  } catch {
    return undefined;
  }
  if (!validSessionRecord(legacy)) return undefined;
  try {
    const mapping = await getActiveIdentityMappingByWixMemberId(input.db, legacy.member.memberId);
    if (!mapping || mapping.wixMemberId !== legacy.member.memberId
        || legacy.absoluteExpiresAt <= Date.now() || legacy.expiresAt <= Date.now()) return undefined;
    const name = [legacy.member.firstName, legacy.member.lastName].filter(Boolean).join(" ").trim();
    return { authType: "legacy", user: { id: mapping.betterAuthUserId, ...(name ? { name } : {}) } };
  } catch {
    return undefined;
  }
}
