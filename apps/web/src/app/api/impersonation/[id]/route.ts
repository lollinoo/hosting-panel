import { emptyBody } from "@/lib/bff-body";
import { NextResponse } from "next/server";
import { validateCsrfAndOrigin } from "@/lib/bff-guard";
import { bffUpstreamResponse, readBoundedJsonBody } from "@/lib/bff-proxy";
import { VISIT_COOKIE } from "@/lib/impersonation";
import { getSessionFromRequest } from "@/lib/server-session";
import { fetchUpstream } from "@/lib/upstream";

async function visitRequest(req: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const session = await getSessionFromRequest(req);
  if (!session?.impersonation || session.impersonation.id !== id) return new NextResponse(null, { status: 401 });
  const end = req.method === "DELETE";
  if (end) {
    const refused = validateCsrfAndOrigin(req, session);
    if (refused) return refused;
    const read = await readBoundedJsonBody(req);
    if (!read.ok) return read.response;
    if (!emptyBody(read.body)) return new NextResponse(null, { status: 400 });
  }
  const result = await fetchUpstream(end ? "v1/auth/revoke" : "v1/me", {
    method: end ? "POST" : "GET", accessToken: session.accessToken,
  });
  if (!result.ok && !(end && result.status === 401)) return bffUpstreamResponse(result);
  const response = new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  if (end) response.cookies.set(VISIT_COOKIE, "", { path: `/as/${id}`, maxAge: 0 });
  return response;
}

export { visitRequest as GET, visitRequest as DELETE };
