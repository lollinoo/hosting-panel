import { NextResponse, type NextRequest } from "next/server";
import { VISIT_COOKIE } from "@/lib/impersonation";
import { decryptSession, SESSION_COOKIE_NAME, sessionBindingId } from "@/lib/session";

// Substitute the visit cookie only on the internal request for this scoped URL.
export async function proxy(req: NextRequest) {
  const match = /^\/as\/(imp_[a-f0-9]{32})(\/(?:apps|sites|api\/bff\/orgs|api\/impersonation)(?:\/.*)?|\/api\/session)$/.exec(req.nextUrl.pathname);
  if (!match) return new NextResponse(null, { status: 404 });
  const [, id, path] = match;
  const token = req.cookies.get(VISIT_COOKIE)?.value;
  const adminToken = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  const admin = adminToken && await decryptSession(adminToken);
  const session = token && await decryptSession(token);
  if (!token || !admin || !admin.user.isServerAdmin || !session || !session.impersonation ||
      session.impersonation.id !== id || session.impersonation.parent !== sessionBindingId(admin)) {
    return path!.startsWith("/api/") ? new NextResponse(null, { status: 401 }) :
      NextResponse.redirect(new URL("/admin/users", req.url), 303);
  }
  if (path === "/sites") return NextResponse.redirect(new URL(`/as/${id}/apps`, req.url));
  const url = req.nextUrl.clone();
  url.pathname = path!;
  const headers = new Headers(req.headers);
  headers.set("cookie", `${SESSION_COOKIE_NAME}=${token}`);
  return NextResponse.rewrite(url, { request: { headers } });
}

export const config = { matcher: "/as/:path*" };
