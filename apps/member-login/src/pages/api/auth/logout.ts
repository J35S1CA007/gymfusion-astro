import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { createEmbeddedAuth } from "../../../lib/better-auth";
import { revokeLegacyMemberSessions } from "../../../lib/legacy-session-compatibility";
import type { AuthRuntimeBindings } from "../../../lib/auth-store.ts";

export const GET: APIRoute = async ({ request, redirect }) => {
  const baseURL = new URL(request.url).origin;
  const db = (env as unknown as { BETTER_AUTH_DB: D1Database }).BETTER_AUTH_DB;
  const auth = createEmbeddedAuth(db, baseURL);
  const bindings = env as unknown as AuthRuntimeBindings;
  let legacyRevoked = false;
  try {
    legacyRevoked = await revokeLegacyMemberSessions(request, bindings);
  } catch {
    legacyRevoked = false;
  }
  let authSucceeded = true;
  let setCookie: string | null = null;
  try {
    const authResponse = await auth.handler(new Request(`${baseURL}/api/auth/better/sign-out`, {
      headers: request.headers,
      method: "POST",
    }));
    authSucceeded = authResponse.ok;
    setCookie = authResponse.headers.get("set-cookie");
  } catch {
    authSucceeded = false;
  }
  const response = legacyRevoked && authSucceeded
    ? redirect("/login", 303)
    : new Response(JSON.stringify({ ok: false, error: "logout_unavailable" }), {
      status: 503,
      headers: { "cache-control": "no-store", "content-type": "application/json" },
    });
  if (setCookie) {
    for (const cookie of setCookie.split(/,\s*(?=[^;]+=)/)) response.headers.append("set-cookie", cookie);
  }
  for (const name of ["__Secure-better-auth.session_token", "__Secure-better-auth.session_data", "__Secure-better-auth.dont_remember", "better-auth.session_token", "better-auth.session_data", "better-auth.dont_remember"]) {
    response.headers.append("set-cookie", `${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
  }
  response.headers.append("set-cookie", "gf_member_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
  return response;
};
