import { betterAuth } from "better-auth";
import type { SessionAuthorizationTicket, SessionAuthorityCoordinator } from "./c0-eligibility";

export type PasswordEmailSender = (input: {
  recipient: string;
  displayName: string;
  resetUrl: string;
  template: "activation" | "reset";
}) => Promise<void>;
export type SessionAuthorityCheck = SessionAuthorityCoordinator;

export async function getPasswordEmailTemplate(db: D1Database, userId: string) {
  const status = await db.prepare(
    "SELECT status FROM portal_account_status WHERE better_auth_user_id = ?1",
  ).bind(userId).first<{ status: "ACTIVE" | "REVOKED" }>();
  if (status?.status === "REVOKED") return null;

  const credential = await db.prepare(
    "SELECT password FROM account WHERE userId = ?1 AND providerId = 'credential' LIMIT 1",
  ).bind(userId).first<{ password: string | null }>();
  return credential?.password ? "reset" : "activation";
}

export function createEmbeddedAuth(db: D1Database, baseURL: string, sendPasswordEmail?: PasswordEmailSender, authorizeSession?: SessionAuthorityCheck) {
  const pendingSessionActions = new Map<string, SessionAuthorizationTicket>();
  const auth = betterAuth({
    database: db,
    basePath: "/api/auth/better",
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const userId = String(session.userId || "");
            const ticket = userId && authorizeSession ? await authorizeSession.authorize(userId) : undefined;
            if (!ticket) {
              throw new Error("PORTAL_SESSION_AUTHORITY_DENIED");
            }
            pendingSessionActions.set(userId, ticket);
          },
          after: async (session) => {
            const userId = String(session.userId || "");
            const ticket = pendingSessionActions.get(userId);
            if (!ticket || !authorizeSession || !(await authorizeSession.complete(ticket, userId))) {
              throw new Error("PORTAL_SESSION_AUTHORIZATION_UNCONFIRMED");
            }
            pendingSessionActions.delete(userId);
          },
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      resetPasswordTokenExpiresIn: 900,
      revokeSessionsOnPasswordReset: true,
          sendResetPassword: sendPasswordEmail
        ? async ({ user, url }) => {
            const template = await getPasswordEmailTemplate(db, user.id);
            if (!template) return;
            const parsed = new URL(url);
            const token = parsed.searchParams.get("token") || parsed.pathname.split("/").filter(Boolean).pop();
            if (!token) return;
            await sendPasswordEmail({
              recipient: user.email,
              displayName: user.name,
              resetUrl: `${baseURL}/activate?token=${encodeURIComponent(token)}`,
              template,
            });
          }
        : undefined,
    },
    baseURL,
    trustedOrigins: [baseURL],
  });
  const originalHandler = auth.handler.bind(auth);
  return new Proxy(auth, {
    get(target, property, receiver) {
      if (property === "handler") {
        return async (...args: Parameters<typeof auth.handler>) => {
          try {
            return await originalHandler(...args);
          } finally {
            if (authorizeSession && pendingSessionActions.size) {
              const pending = [...pendingSessionActions.values()];
              pendingSessionActions.clear();
              await Promise.all(pending.map((ticket) => authorizeSession.reconcile(ticket)));
            }
          }
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}
