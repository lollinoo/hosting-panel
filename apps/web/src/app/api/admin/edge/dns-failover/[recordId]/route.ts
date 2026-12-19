import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ recordId: string }> };

export async function DELETE(req: Request, context: Ctx) {
  const { recordId } = await context.params;
  const segmentError = validatePathSegments({ recordId });
  if (segmentError) return segmentError;

  return forwardToUpstream(req, `v1/edge/dns-failover/${recordId}`, "DELETE", undefined, {
    timeoutMs: 45_000,
    idempotencyKey: true,
    body: emptyBody,
  });
}
