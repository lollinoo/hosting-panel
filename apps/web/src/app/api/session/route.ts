import { getSessionFromRequest, clearSessionCookie } from "@/lib/server-session";
import { bffJsonResponse } from "@/lib/bff-response";
import { bffUpstreamResponse } from "@/lib/bff-proxy";
import { classifyUpstream } from "@/lib/server-api";
import { fetchUpstream, invalidUpstreamBody } from "@/lib/upstream";
import type { MeDto } from "@hosting-panel/contracts";

export async function GET(req: Request) {
  const session = await getSessionFromRequest(req);
  if (!session) {
    return bffJsonResponse({ authenticated: false });
  }

  const upstreamRes = await fetchUpstream<{ data: MeDto }>("v1/me", {
    accessToken: session.accessToken,
  });

  // Only a 401 says the session is dead. Any other failure (the API restarting, slow, throttled) proves nothing:
  // the cookie stays and the caller gets the error, so an upload that retries is not signed out in every tab.
  const outcome = classifyUpstream(upstreamRes);
  if (outcome === "expired") {
    const res = bffJsonResponse({ authenticated: false });
    if (!session.impersonation) clearSessionCookie(res);
    return res;
  }
  if (outcome !== "ok") return bffUpstreamResponse(upstreamRes);
  if (!upstreamRes.data?.data) return bffUpstreamResponse({ ok: false, status: 502, error: invalidUpstreamBody(502) });

  const me = upstreamRes.data.data;

  return bffJsonResponse({
    authenticated: true,
    csrfToken: session.csrfToken,
    activeConsole: session.activeConsole,
    activeOrgSlug: session.activeOrgSlug,
    user: {
      id: me.user.id,
      email: me.user.email,
      name: me.user.name,
      globalRoles: me.globalRoles,
      hostingAdminOrgIds: me.hostingAdminOrgIds,
      locale: me.user.locale,
      isServerAdmin: me.user.isServerAdmin,
      mustChangePassword: me.user.mustChangePassword,
    },
    memberships: me.memberships,
    platformCapabilities: me.platformCapabilities,
  });
}
