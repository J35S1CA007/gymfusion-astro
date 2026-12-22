import { defineMiddleware } from "astro:middleware";
import { env } from "cloudflare:workers";
import { isMemberPortalPath, proxyMemberPortalRequest, type MemberPortalService } from "./lib/member-portal-proxy";

import { mustPauseRequest, cutoverPauseResponse } from "./lib/cutover-pause";

export const onRequest = defineMiddleware(async (context, next) => {
  if (mustPauseRequest(context.request, (env as unknown as { CREDENTIAL_CUTOVER_STATE?: string }).CREDENTIAL_CUTOVER_STATE)) return cutoverPauseResponse();
  if (!isMemberPortalPath(context.url.pathname)) return next();
  const service = (env as unknown as { MEMBER_PORTAL?: MemberPortalService }).MEMBER_PORTAL;
  return proxyMemberPortalRequest(context.request, service);
});
