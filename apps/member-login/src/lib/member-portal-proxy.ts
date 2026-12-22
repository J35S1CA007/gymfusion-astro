export interface MemberPortalService {
  fetch(request: Request): Promise<Response>;
}

const PORTAL_PATHS = ["/dashboard", "/submissions", "/profile", "/account", "/help", "/eoi", "/supporting-evidence"];
const PORTAL_API_PREFIXES = ["/api/rfm-"];
const PORTAL_API_PATHS = ["/api/eoi/part-2"];
const PORTAL_ASSET_PREFIXES = ["/__portal_assets/", "/__portal_fonts/", "/__portal_uploads/"];

export function isMemberPortalPath(pathname: string): boolean {
  return PORTAL_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))
    || PORTAL_API_PREFIXES.some((prefix) => pathname.startsWith(prefix))
    || PORTAL_API_PATHS.includes(pathname)
    || PORTAL_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function unavailable(): Response {
  return new Response("Members Portal is temporarily unavailable.", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function proxyMemberPortalRequest(request: Request, service?: MemberPortalService): Promise<Response> {
  if (!service) return unavailable();

  const target = new URL(request.url);
  target.pathname = target.pathname.replace(/^\/__portal_(assets|fonts|uploads)/, (_match, kind: string) => kind === "assets" ? "" : `/${kind}`);
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers: request.headers,
    redirect: "manual",
    signal: request.signal,
  };
  if (request.body && request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    init.duplex = "half";
  }
  const forwarded = new Request(target, init);
  forwarded.headers.set("host", target.host);

  let response: Response;
  try {
    response = await service.fetch(forwarded);
  } catch {
    // A service-binding failure can leave a POST outcome unknown. Return a generic
    // failure and never retry here; the existing endpoint idempotency rules apply.
    return unavailable();
  }

  if (!(response.headers.get("content-type") ?? "").includes("text/html")) return response;

  const html = (await response.text())
    .replaceAll("/_astro/", "/__portal_assets/_astro/")
    .replaceAll("/assets/", "/__portal_assets/assets/")
    .replaceAll("/fonts/", "/__portal_fonts/");
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(html, { status: response.status, statusText: response.statusText, headers });
}
