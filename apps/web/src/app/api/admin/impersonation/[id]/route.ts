import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";
import { VISIT_COOKIE } from "@/lib/impersonation";

export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const bad = validatePathSegments({ id });
  if (bad) return bad;
  const res = await forwardToUpstream(req, `v1/admin/impersonation/${id}`, "DELETE", undefined, { body: emptyBody });
  if (res.ok) res.cookies.set(VISIT_COOKIE, "", { path: `/as/${id}`, maxAge: 0 });
  return res;
}
