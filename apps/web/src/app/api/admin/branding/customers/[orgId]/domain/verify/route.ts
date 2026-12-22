import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request, context: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await context.params;
  const segmentError = validatePathSegments({ orgId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/branding/customers/${orgId}/domain/verify`, "POST", undefined, {
    body: emptyBody,
    timeoutMs: 30_000,
  });
}
