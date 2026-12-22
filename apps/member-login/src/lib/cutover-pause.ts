/** Only an explicit OPEN lifts the temporary credential/issuance pause. */
export function isCutoverPaused(value: unknown): boolean { return value !== "OPEN"; }
export function testerRunAuthorityAllowsCutover(
  authority: { testerRunRequired?: unknown; testerRunActive?: unknown } | null | undefined,
  cutoverPaused: boolean,
): boolean {
  return !cutoverPaused || (authority?.testerRunRequired === true && authority.testerRunActive === true);
}
export function cutoverPauseResponse(): Response {
  return Response.json({ ok: false, code: "TEMPORARILY_UNAVAILABLE" }, {
    status: 503, headers: { "cache-control": "no-store", "retry-after": "60" },
  });
}
export function mustPauseRequest(request: Request, value: unknown): boolean {
  if (!isCutoverPaused(value)) return false;
  let path: string;
  let rawPath: string;
  try {
    rawPath = new URL(request.url).pathname;
    path = decodeURIComponent(rawPath).replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  }
  catch { return true; }
  if (path === "/api/internal/c0/account-provisioning") return !(rawPath === path && request.method === "POST");
  if (path.startsWith("/api/internal/c0/account-provisioning/")) return true;
  if (path === "/api/auth/recovery" || path.startsWith("/api/auth/recovery/")
      || path === "/api/auth/password-setup" || path.startsWith("/api/auth/password-setup/")) {
    return !(rawPath === path && path === "/api/auth/password-setup/redeem" && request.method === "POST");
  }
  if (path === "/api/auth/better" || path.startsWith("/api/auth/better/")) {
    // Unknown Better Auth endpoints fail closed, including credential-changing GETs.
    return !((path === "/api/auth/better/sign-in/email" && request.method === "POST")
      || (path === "/api/auth/better/sign-out" && request.method === "POST")
      || (path === "/api/auth/better/get-session" && (request.method === "GET" || request.method === "POST")));
  }
  return false;
}
