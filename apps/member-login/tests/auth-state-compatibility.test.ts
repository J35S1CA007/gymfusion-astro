import assert from "node:assert/strict";
import test from "node:test";
import { createAuthStore, createInMemoryDurableObjectNamespace, type AuthRuntimeBindings, type SessionRecord } from "../src/lib/auth-store.ts";

const existingSession: SessionRecord = {
  accessToken: "synthetic-access-token",
  absoluteExpiresAt: 1_900_000_000_000,
  expiresAt: 1_800_000_000_000,
  member: { firstName: "Synthetic", lastName: "Member", memberId: "synthetic-member-001" },
  refreshToken: "synthetic-refresh-token",
  version: 7,
};

test("existing auth-state session survives a Worker instance restart and retains versioned revocation", async () => {
  const sharedStorage = new Map<string, Map<string, unknown>>();
  const firstBindings: AuthRuntimeBindings = {
    MEMBER_LOGIN_AUTH_STATE: createInMemoryDurableObjectNamespace({ sharedStorage }),
  };
  const firstInstance = createAuthStore(firstBindings);
  await firstInstance.createSession("synthetic-session-001", existingSession);

  const restartedBindings: AuthRuntimeBindings = {
    MEMBER_LOGIN_AUTH_STATE: createInMemoryDurableObjectNamespace({ sharedStorage }),
  };
  const restartedInstance = createAuthStore(restartedBindings);
  assert.deepEqual(await restartedInstance.getSession("synthetic-session-001"), existingSession);
  assert.equal(await restartedInstance.getSessionVersion("synthetic-session-001"), 7);
  assert.deepEqual(await restartedInstance.getSessionIfCurrent("synthetic-session-001"), existingSession);

  assert.equal(await restartedInstance.claimSessionRefresh("synthetic-session-001", {
    claimId: "1".repeat(32), expectedVersion: 7, expiresAt: Date.now() + 30_000,
  }, Date.now()), true);
  assert.equal(await restartedInstance.claimSessionRefresh("synthetic-session-001", {
    claimId: "2".repeat(32), expectedVersion: 7, expiresAt: Date.now() + 30_000,
  }, Date.now()), false);

  assert.equal(await restartedInstance.updateSessionIfCurrent("synthetic-session-001", 6, { ...existingSession, version: 8 }), false);
  assert.equal(await restartedInstance.updateSessionIfCurrent("synthetic-session-001", 7, { ...existingSession, version: 8 }, "2".repeat(32)), false);
  assert.equal(await restartedInstance.updateSessionIfCurrent("synthetic-session-001", 7, { ...existingSession, version: 8 }, "1".repeat(32)), true);
  assert.equal(await firstInstance.getSessionVersion("synthetic-session-001"), 8);

  await restartedInstance.revokeSession("synthetic-session-001");
  assert.equal(await firstInstance.getSession("synthetic-session-001"), undefined);
  assert.equal(await firstInstance.getSessionVersion("synthetic-session-001"), 9);
});
