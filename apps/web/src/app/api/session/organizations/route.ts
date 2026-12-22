import type { MeDto } from "@hosting-panel/contracts";
import { isValidPathSegment, validateCsrfAndOrigin } from "@/lib/bff-guard";
import { bffUpstreamResponse, readBoundedJsonBody } from "@/lib/bff-proxy";
import { bffErrorResponse, bffJsonResponse } from "@/lib/bff-response";
import { activeMembership, availableOrganizations } from "@/lib/organization";
import { getSessionFromRequest, setSessionCookie } from "@/lib/server-session";
import { generateCsrfToken } from "@/lib/session";
import { fetchUpstream } from "@/lib/upstream";

export async function POST(req: Request) {
  const session = await getSessionFromRequest(req);
  const refused = validateCsrfAndOrigin(req, session);
  if (refused) return refused;
  if (!session || session.user.isServerAdmin || session.impersonation || session.dedicated || session.user.mustChangePassword) {
    return bffErrorResponse("PERMISSION_DENIED", "Cannot switch organizations.", 403);
  }
  const input = await readBoundedJsonBody(req, { requireJsonBody: true });
  if (!input.ok) return input.response;
  const id = (input.body as { organizationId?: unknown } | null)?.organizationId;
  if (typeof id !== "string" || !isValidPathSegment(id)) {
    return bffErrorResponse("VALIDATION_ERROR", "Invalid organization.", 400);
  }
  const result = await fetchUpstream<{ data: MeDto }>("v1/me", { accessToken: session.accessToken });
  if (!result.ok) return bffUpstreamResponse(result);
  const me = result.data?.data;
  const selected = me && !me.user.isServerAdmin && !me.user.mustChangePassword && me.user.id === session.user.id
    ? activeMembership(availableOrganizations(me), id) : undefined;
  if (!selected) return bffErrorResponse("NOT_FOUND", "Organization not found.", 404);

  // Invalidate forms and phpMyAdmin cookies opened under the previous organization.
  const response = bffJsonResponse({ ok: true });
  await setSessionCookie(response, {
    ...session, activeOrgId: selected.organizationId, activeOrgSlug: selected.organizationSlug, csrfToken: generateCsrfToken(),
  });
  return response;
}
