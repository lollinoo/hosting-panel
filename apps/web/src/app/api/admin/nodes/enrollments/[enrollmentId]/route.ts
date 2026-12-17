import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ enrollmentId: string }> };

export async function DELETE(req: Request, context: Ctx) {
  const { enrollmentId } = await context.params;
  const segmentError = validatePathSegments({ enrollmentId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/nodes/enrollments/${enrollmentId}`, "DELETE", undefined, {
    idempotencyKey: true,
    body: emptyBody,
  });
}
