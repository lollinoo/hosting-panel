import { UpdateClusterRequestSchema } from "@hosting-panel/contracts";
import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ clusterId: string }> };

export async function PATCH(req: Request, context: Ctx) {
  const { clusterId } = await context.params;
  const segmentError = validatePathSegments({ clusterId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/clusters/${clusterId}`, "PATCH", undefined, {
    idempotencyKey: true,
    body: (b) => UpdateClusterRequestSchema.safeParse(b),
  });
}

export async function DELETE(req: Request, context: Ctx) {
  const { clusterId } = await context.params;
  const segmentError = validatePathSegments({ clusterId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/clusters/${clusterId}`, "DELETE", undefined, {
    idempotencyKey: true,
    body: emptyBody,
  });
}
