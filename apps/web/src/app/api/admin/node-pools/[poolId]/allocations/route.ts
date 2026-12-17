import { CreatePoolAllocationRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ poolId: string }> };

export async function GET(req: Request, context: Ctx) {
  const { poolId } = await context.params;
  const segmentError = validatePathSegments({ poolId });
  if (segmentError) return segmentError;

  return forwardToUpstream(req, `v1/node-pools/${poolId}/allocations`, "GET");
}

export async function POST(req: Request, context: Ctx) {
  const { poolId } = await context.params;
  const segmentError = validatePathSegments({ poolId });
  if (segmentError) return segmentError;

  return forwardToUpstream(req, `v1/node-pools/${poolId}/allocations`, "POST", undefined, {
    idempotencyKey: true,
    body: (b) => CreatePoolAllocationRequestSchema.safeParse(b),
  });
}
