import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request, context: { params: Promise<{ requestId: string }> }) {
  const { requestId } = await context.params;
  const segmentError = validatePathSegments({ requestId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/me/change-requests/${requestId}/cancel`, "POST", undefined, {
    body: emptyBody,
  });
}
