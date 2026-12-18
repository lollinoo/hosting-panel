import { UpdateHostTopologyRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ hostId: string }> };

export async function PATCH(req: Request, context: Ctx) {
  const { hostId } = await context.params;
  const segmentError = validatePathSegments({ hostId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/hosts/${hostId}/topology`, "PATCH", undefined, {
    idempotencyKey: true,
    body: (b) => UpdateHostTopologyRequestSchema.safeParse(b),
  });
}
