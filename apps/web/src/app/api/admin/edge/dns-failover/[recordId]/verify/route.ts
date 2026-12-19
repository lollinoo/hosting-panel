import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ recordId: string }> };

export async function POST(req: Request, context: Ctx) {
  const { recordId } = await context.params;
  const segmentError = validatePathSegments({ recordId });
  if (segmentError) return segmentError;

  // Live DNS provider calls wait up to ~30 s; leave room on top.
  return forwardToUpstream(req, `v1/edge/dns-failover/${recordId}/verify`, "POST", undefined, {
    timeoutMs: 45_000,
    idempotencyKey: true,
    body: emptyBody,
  });
}
