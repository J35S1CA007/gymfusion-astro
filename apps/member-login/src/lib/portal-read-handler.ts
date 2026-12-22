import { buildC0BridgeRequest } from "./c0-bridge-hmac";
import { testerRunAuthorityAllowsCutover } from "./cutover-pause";

export const PORTAL_READ_BRIDGE_PATH = "/_functions/member_portal_read_bridge";
export const PORTAL_READ_BRIDGE_URL = `https://www.gymfusion.com.au${PORTAL_READ_BRIDGE_PATH}`;
const ALLOWED_VIEWS = new Set(["dashboard", "submissions", "profile", "account", "eoi"]);

type PortalAuthority = {
  ok: true;
  binding: { fusionId: string; wixMemberId: string; lifecycleRevision: string; generation: number };
  response: { portalEligible: boolean; lifecycleRevision: string; generation: number; testerRunRequired: boolean; testerRunActive: boolean };
} | { ok: false };

type Dependencies = {
  session: (request: Request) => Promise<{ user?: { id?: string } } | null>;
  authority: (userId: string) => Promise<PortalAuthority>;
  bridgeSecret: string;
  cutoverPaused: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export function createPortalReadHandler(deps: Dependencies) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  return async function handle(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/auth/portal-read") {
      return Response.json({ authenticated: false }, { status: 404, headers: { "cache-control": "no-store" } });
    }
    let input: unknown;
    try { input = await request.json(); } catch { input = null; }
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).length !== 1 || typeof (input as { view?: unknown }).view !== "string"
        || !ALLOWED_VIEWS.has((input as { view: string }).view)) {
      return Response.json({ authenticated: false }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    const session = await deps.session(request).catch(() => null);
    const userId = String(session?.user?.id ?? "").trim();
    if (!userId) return Response.json({ authenticated: false }, { status: 401, headers: { "cache-control": "no-store" } });
    const current = await deps.authority(userId).catch(() => ({ ok: false as const }));
    if (!current.ok || current.response.portalEligible !== true
        || !testerRunAuthorityAllowsCutover(current.response, deps.cutoverPaused)
        || current.response.lifecycleRevision !== current.binding.lifecycleRevision
        || current.response.generation !== current.binding.generation) {
      return Response.json({ authenticated: false }, { status: 401, headers: { "cache-control": "no-store" } });
    }
    if (!deps.bridgeSecret) return Response.json({ authenticated: false }, { status: 503, headers: { "cache-control": "no-store" } });

    const body = JSON.stringify({
      fusionId: current.binding.fusionId,
      wixMemberId: current.binding.wixMemberId,
      lifecycleRevision: current.binding.lifecycleRevision,
      generation: current.binding.generation,
      view: (input as { view: string }).view,
    });
    const signed = buildC0BridgeRequest({ secret: deps.bridgeSecret, body, path: PORTAL_READ_BRIDGE_PATH, now: now() });
    let response: Response;
    try {
      response = await fetchImpl(PORTAL_READ_BRIDGE_URL, {
        method: "POST", body: signed.body,
        headers: { ...signed.headers, "content-type": "application/json" },
        redirect: "manual",
      });
    } catch {
      return Response.json({ authenticated: false }, { status: 503, headers: { "cache-control": "no-store" } });
    }
    if (!response.ok) return Response.json({ authenticated: false }, { status: 503, headers: { "cache-control": "no-store" } });
    const result = await response.json().catch(() => null) as { ok?: unknown; view?: unknown; data?: unknown } | null;
    if (result?.ok !== true || result.view !== (input as { view: string }).view
        || !result.data || typeof result.data !== "object" || Array.isArray(result.data)) {
      return Response.json({ authenticated: false }, { status: 503, headers: { "cache-control": "no-store" } });
    }
    return Response.json({ authenticated: true, ok: true, view: result.view, data: result.data }, {
      status: 200, headers: { "cache-control": "no-store", "vary": "Cookie" },
    });
  };
}
