import { AssignNodeToPoolRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ poolId: string }> };

export async function POST(req: Request, context: Ctx) {
  const { poolId } = await context.params;
  const segmentError = validatePathSegments({ poolId });
  if (segmentError) return segmentError;

  return forwardToUpstream(req, `v1/node-pools/${poolId}/nodes`, "POST", undefined, {
    idempotencyKey: true,
    body: (b) => AssignNodeToPoolRequestSchema.safeParse(b),
  });
}
