import { generateCsrfToken, type SessionData } from "@/lib/session";
import { availableOrganizations } from "@/lib/organization";
import { panelHostHeaders } from "@/lib/server-address";
import { setSessionCookie } from "@/lib/server-session";
import { bffJsonResponse, bffErrorResponse } from "@/lib/bff-response";
import { bffUpstreamResponse, readBoundedJsonBody } from "@/lib/bff-proxy";
import { validateOrigin } from "@/lib/bff-guard";
import { fetchUpstream } from "@/lib/upstream";
import type { LoginResultDto, MeDto } from "@hosting-panel/contracts";

export async function POST(req: Request) {
  // No session and no CSRF token yet: the Origin is what keeps another site from signing the browser in.
  const originError = validateOrigin(req, { required: true });
  if (originError) return originError;
  const read = await readBoundedJsonBody(req, { requireJsonBody: true });
  if (!read.ok) return read.response;
  const body = read.body as Record<string, unknown>;

  // Forward only the credential fields; the API validates them.
  const { email, password, totpCode } = body;
  const headers = panelHostHeaders(req.headers);
  const loginRes = await fetchUpstream<{ data: LoginResultDto }>("v1/auth/login", {
    method: "POST",
    headers,
    body: { email, password, totpCode },
  });

  if (!loginRes.ok) {
    return bffUpstreamResponse(loginRes);
  }

  const result = loginRes.data?.data;
  if (result?.status === "totp_required") {
    return bffJsonResponse({ status: "totp_required" });
  }
  if (result?.status !== "ok" || !result.accessToken) {
    return bffErrorResponse("INTERNAL_ERROR", "Risposta di login upstream non valida", 502);
  }

  const accessToken = result.accessToken;
  const meRes = await fetchUpstream<{ data: MeDto }>("v1/me", { accessToken, headers });
  if (!meRes.ok || !meRes.data?.data) {
    return bffErrorResponse("UNAUTHENTICATED", "Impossibile recuperare il profilo utente", 401);
  }

  const me = meRes.data.data;
  const isServerAdmin = me.user.isServerAdmin;

  const organizations = isServerAdmin ? [] : availableOrganizations(me);
  const selected = organizations.length === 1 ? organizations[0] : undefined;
  if (result.panelOrganizationId && selected?.organizationId !== result.panelOrganizationId) {
    return bffErrorResponse("UNAUTHENTICATED", "Access denied.", 401);
  }
  const sessionData: SessionData = {
    accessToken,
    csrfToken: generateCsrfToken(),
    activeConsole: isServerAdmin ? "admin" : "customer",
    panelHost: headers["x-hp-panel-host"],
    dedicated: !!result.panelOrganizationId,
    activeOrgId: selected?.organizationId ?? null,
    activeOrgSlug: selected?.organizationSlug ?? null,
    user: {
      id: me.user.id,
      email: me.user.email,
      name: me.user.name,
      globalRoles: me.globalRoles,
      hostingAdminOrgIds: me.hostingAdminOrgIds,
      locale: me.user.locale,
      isServerAdmin,
      mustChangePassword: me.user.mustChangePassword,
    },
  };

  const response = bffJsonResponse({
    ok: true,
    status: "ok",
    activeConsole: sessionData.activeConsole,
    activeOrgSlug: sessionData.activeOrgSlug,
    mustChangePassword: sessionData.user.mustChangePassword,
    user: sessionData.user,
  });

  await setSessionCookie(response, sessionData);
  return response;
}
