import assert from "node:assert/strict";
import test from "node:test";
import {
  createAuthStore,
  createInMemoryDurableObjectNamespace,
  type AuthRuntimeBindings,
  type SessionRecord,
} from "../src/lib/auth-store.ts";
import {
  getLegacyMemberSession,
  resolveCompatibleMemberSession,
  revokeLegacyMemberSessions,
} from "../src/lib/legacy-session-compatibility.ts";
import { createPortalReadHandler } from "../src/lib/portal-read-handler.ts";

const sessionId = "A".repeat(43);
const fixedNow = Date.now();
const record = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  accessToken: "synthetic-access-token-v1",
  absoluteExpiresAt: fixedNow + 8 * 60 * 60 * 1000,
  expiresAt: fixedNow + 60 * 60 * 1000,
  member: { firstName: "Synthetic", lastName: "Member", memberId: "wix-member-1" },
  refreshToken: "synthetic-refresh-token-v1",
  version: 1,
  ...overrides,
});

function bindings(sharedStorage = new Map<string, Map<string, unknown>>()) {
  const value: AuthRuntimeBindings = {
    MEMBER_LOGIN_AUTH_STATE: createInMemoryDurableObjectNamespace({ sharedStorage }),
    WIX_HEADLESS_CLIENT_ID: "synthetic-client-id",
  };
  return { value, sharedStorage };
}

function request(cookie: string) {
  return new Request("https://portal.example.test/api/auth/session", { headers: { cookie } });
}

function dbWithMappings(rows: Array<{ betterAuthUserId: string; wixMemberId: string }>): D1Database {
  return {
    prepare() {
      return {
        bind() {
          return { all: async () => ({ results: rows }) };
        },
      };
    },
  } as unknown as D1Database;
}

test("a valid legacy session resolves only through its exact active member mapping", async () => {
  const env = bindings();
  await createAuthStore(env.value).createSession(sessionId, record());
  const resolved = await resolveCompatibleMemberSession(request(`gf_member_session=${sessionId}`), {
    db: dbWithMappings([{ betterAuthUserId: "ba-user-1", wixMemberId: "wix-member-1" }]),
    bindings: env.value,
    getBetterAuthSession: async () => null,
  });
  assert.deepEqual(resolved, { authType: "legacy", user: { id: "ba-user-1", name: "Synthetic Member" } });
});

test("legacy identity mapping alone cannot pass a protected route without current C0 authority", async () => {
  const env = bindings();
  await createAuthStore(env.value).createSession(sessionId, record());
  const session = await resolveCompatibleMemberSession(request(`gf_member_session=${sessionId}`), {
    db: dbWithMappings([{ betterAuthUserId: "ba-user-1", wixMemberId: "wix-member-1" }]),
    bindings: env.value,
    getBetterAuthSession: async () => null,
  });
  assert.ok(session);
  const protectedRead = createPortalReadHandler({
    session: async () => session,
    authority: async () => ({ ok: false }),
    bridgeSecret: "synthetic-bridge-key",
    cutoverPaused: false,
    fetchImpl: async () => { throw new Error("must not reach Wix without C0 authority"); },
  });
  const response = await protectedRead(new Request("https://portal.example.test/api/auth/portal-read", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ view: "dashboard" }),
  }));
  assert.equal(response.status, 401);
});

test("invalid Better Auth cookie never falls back to a valid legacy cookie", async () => {
  let legacyReads = 0;
  const resolved = await resolveCompatibleMemberSession(request(`__Secure-better-auth.session_token=invalid; gf_member_session=${sessionId}`), {
    db: dbWithMappings([{ betterAuthUserId: "ba-user-1", wixMemberId: "wix-member-1" }]),
    bindings: bindings().value,
    getBetterAuthSession: async () => null,
    getLegacySession: async () => { legacyReads += 1; return record(); },
  });
  assert.equal(resolved, undefined);
  assert.equal(legacyReads, 0);
});

test("a valid Better Auth session takes precedence over a legacy cookie", async () => {
  let legacyReads = 0;
  const resolved = await resolveCompatibleMemberSession(request(`better-auth.session_token=valid; gf_member_session=${sessionId}`), {
    db: dbWithMappings([]),
    bindings: bindings().value,
    getBetterAuthSession: async () => ({ user: { id: "ba-user-1", name: "Better Auth Member" } }),
    getLegacySession: async () => { legacyReads += 1; return record(); },
  });
  assert.equal(resolved?.authType, "better-auth");
  assert.equal(resolved?.user.id, "ba-user-1");
  assert.equal(legacyReads, 0);
});

test("duplicate or forged legacy cookies fail closed", async () => {
  const env = bindings();
  await createAuthStore(env.value).createSession(sessionId, record());
  assert.equal(await getLegacyMemberSession(request(`gf_member_session=${sessionId}; gf_member_session=${sessionId}`), env.value), undefined);
  assert.equal(await getLegacyMemberSession(request("gf_member_session=forged"), env.value), undefined);
});

test("expired absolute session and revoked session are rejected", async () => {
  const env = bindings();
  const store = createAuthStore(env.value);
  await store.createSession(sessionId, record({ absoluteExpiresAt: fixedNow - 1 }));
  assert.equal(await getLegacyMemberSession(request(`gf_member_session=${sessionId}`), env.value, { now: () => fixedNow }), undefined);
  assert.equal(await store.getSession(sessionId), undefined);

  const anotherId = "B".repeat(43);
  await store.createSession(anotherId, record());
  await store.revokeSession(anotherId);
  assert.equal(await getLegacyMemberSession(request(`gf_member_session=${anotherId}`), env.value), undefined);
});

test("active, duplicate and mismatched D1 mappings fail closed", async () => {
  const legacy = async () => record();
  const base = {
    bindings: bindings().value,
    getBetterAuthSession: async () => null,
    getLegacySession: legacy,
  };
  const mismatch = await resolveCompatibleMemberSession(request(`gf_member_session=${sessionId}`), {
    ...base, db: dbWithMappings([{ betterAuthUserId: "ba-user-1", wixMemberId: "another-member" }]),
  });
  const ambiguous = await resolveCompatibleMemberSession(request(`gf_member_session=${sessionId}`), {
    ...base, db: dbWithMappings([
      { betterAuthUserId: "ba-user-1", wixMemberId: "wix-member-1" },
      { betterAuthUserId: "ba-user-2", wixMemberId: "wix-member-1" },
    ]),
  });
  assert.equal(mismatch, undefined);
  assert.equal(ambiguous, undefined);
});

test("concurrent expired-token reads make one refresh and preserve absolute expiry", async () => {
  const env = bindings();
  const store = createAuthStore(env.value);
  const expiredAccess = record({ expiresAt: fixedNow - 1 });
  await store.createSession(sessionId, expiredAccess);
  let fetchCount = 0;
  let releaseFetch!: () => void;
  let started!: () => void;
  const fetchStarted = new Promise<void>((resolve) => { started = resolve; });
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const fetchImpl: typeof fetch = async () => {
    fetchCount += 1;
    started();
    await fetchGate;
    return Response.json({ access_token: "synthetic-access-token-v2", refresh_token: "synthetic-refresh-token-v2", expires_in: 3600 });
  };
  const first = getLegacyMemberSession(request(`gf_member_session=${sessionId}`), env.value, { fetchImpl, now: () => fixedNow });
  await fetchStarted;
  const second = await getLegacyMemberSession(request(`gf_member_session=${sessionId}`), env.value, { fetchImpl, now: () => fixedNow });
  releaseFetch();
  const refreshed = await first;
  assert.equal(fetchCount, 1);
  assert.equal(second, undefined);
  assert.equal(refreshed?.version, 2);
  assert.equal(refreshed?.absoluteExpiresAt, expiredAccess.absoluteExpiresAt);
  assert.equal((await store.getSessionIfCurrent(sessionId))?.refreshToken, "synthetic-refresh-token-v2");
});

test("ambiguous refresh failure revokes the legacy session and logout is idempotent", async () => {
  const env = bindings();
  const store = createAuthStore(env.value);
  const expiredAccess = record({ expiresAt: fixedNow - 1 });
  await store.createSession(sessionId, expiredAccess);
  const result = await getLegacyMemberSession(request(`gf_member_session=${sessionId}`), env.value, {
    fetchImpl: async () => { throw new Error("synthetic network ambiguity"); },
    now: () => fixedNow,
  });
  assert.equal(result, undefined);
  assert.equal(await store.getSessionIfCurrent(sessionId), undefined);
  assert.equal(await revokeLegacyMemberSessions(request(`gf_member_session=${sessionId}`), env.value), true);
});

test("logout revokes a currently valid legacy session in the shared auth-state DO", async () => {
  const env = bindings();
  const store = createAuthStore(env.value);
  await store.createSession(sessionId, record());
  assert.ok(await store.getSessionIfCurrent(sessionId));
  assert.equal(await revokeLegacyMemberSessions(request(`gf_member_session=${sessionId}`), env.value), true);
  assert.equal(await store.getSessionIfCurrent(sessionId), undefined);
});
