import { StartImpersonationSchema, ImpersonationDtoSchema, type MeDto } from "@hosting-panel/contracts";
import { validateCsrfAndOrigin } from "@/lib/bff-guard";
import { bffUpstreamResponse, forwardToUpstream, readBoundedJsonBody } from "@/lib/bff-proxy";
import { bffErrorResponse, bffInvalidBodyResponse, bffJsonResponse } from "@/lib/bff-response";
import { VISIT_COOKIE, visitPrefix } from "@/lib/impersonation";
import { getSessionFromRequest } from "@/lib/server-session";
import { encryptSession, generateCsrfToken, sessionBindingId } from "@/lib/session";
import { fetchUpstream } from "@/lib/upstream";

export async function GET(req: Request) {
  return forwardToUpstream(req, "v1/admin/impersonation", "GET");
}

export async function POST(req: Request) {
  const admin = await getSessionFromRequest(req);
  const refused = validateCsrfAndOrigin(req, admin);
  if (refused) return refused;
  if (!admin?.user.isServerAdmin || admin.impersonation) return bffErrorResponse("PERMISSION_DENIED", "Access denied.", 403);
  const read = await readBoundedJsonBody(req, { requireJsonBody: true });
  if (!read.ok) return read.response;
  const input = StartImpersonationSchema.safeParse(read.body);
  if (!input.success) return bffInvalidBodyResponse(input.error);
  const opened = await fetchUpstream<{ data: { visit: unknown; accessToken: string } }>("v1/admin/impersonation", {
    method: "POST", accessToken: admin.accessToken, body: input.data,
  });
  if (!opened.ok) return bffUpstreamResponse(opened);
  const accessToken = opened.data?.data?.accessToken;
  const parsed = ImpersonationDtoSchema.safeParse(opened.data?.data?.visit);
  if (!parsed.success || !accessToken) return bffErrorResponse("INTERNAL_ERROR", "Invalid visit.", 502);
  const visit = parsed.data;
  async function rollback() {
    await fetchUpstream(`v1/admin/impersonation/${visit.id}`, { method: "DELETE", accessToken: admin!.accessToken });
    return bffErrorResponse("INTERNAL_ERROR", "Unable to open the customer console.", 502);
  }
  const profile = await fetchUpstream<{ data: MeDto }>("v1/me", { accessToken });
  const me = profile.data?.data;
  if (visit.userId !== input.data.userId || visit.organizationId !== input.data.organizationId ||
      !profile.ok || !me || me.user?.id !== visit.userId || me.user.isServerAdmin ||
      me.memberships?.length !== 1 || me.memberships[0]?.organizationId !== visit.organizationId) return rollback();

  // The delegated credentials never enter the response body or the administrator cookie.
  const value = await encryptSession({
    accessToken, csrfToken: generateCsrfToken(), activeConsole: "customer",
    panelHost: admin.panelHost,
    activeOrgId: visit.organizationId,
    activeOrgSlug: me.memberships[0].organizationSlug,
    user: { ...me.user, globalRoles: [], hostingAdminOrgIds: [] },
    impersonation: {
      id: visit.id, organizationId: visit.organizationId, organizationName: visit.organizationName,
      expiresAt: visit.expiresAt, parent: sessionBindingId(admin),
    },
  });
  // Browsers silently discard an oversized cookie, leaving the administrator slot occupied.
  if (value.length > 3900) return rollback();
  const response = bffJsonResponse({ data: visit }, { status: 201 });
  response.cookies.set(VISIT_COOKIE, value, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict",
    path: visitPrefix(visit), expires: new Date(visit.expiresAt),
  });
  return response;
}
