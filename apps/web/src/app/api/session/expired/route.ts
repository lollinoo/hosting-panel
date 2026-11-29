import { NextResponse } from "next/server";
import { classifyUpstream } from "@/lib/server-api";
import { clearSessionCookie, getSessionFromRequest } from "@/lib/server-session";
import { fetchUpstream } from "@/lib/upstream";

// Pages land here when the API rejects the session (revoked or expired): drop the stale cookie, then log in again.
// Any site can send a visitor here, so a session the API still accepts keeps its cookie and goes back to the panel.
// Relative Location so the redirect stays on whatever host the reverse proxy exposes.
export async function GET(req: Request) {
  const session = await getSessionFromRequest(req);
  if (session) {
    const me = await fetchUpstream("v1/me", { accessToken: session.accessToken });
    // Only a 401 says the session is dead; a failure to answer proves nothing, and the page shows its own error.
    if (classifyUpstream(me) !== "expired") return new NextResponse(null, { status: 307, headers: { Location: "/" } });
  }
  const response = new NextResponse(null, { status: 307, headers: { Location: "/login" } });
  clearSessionCookie(response);
  return response;
}
