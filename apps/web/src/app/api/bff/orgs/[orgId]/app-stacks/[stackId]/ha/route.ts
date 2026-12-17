import { ConfigureWorkloadHaRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ orgId: string; stackId: string }> };

export async function PUT(req: Request, context: Ctx) {
  const { orgId, stackId } = await context.params;
  const segmentError = validatePathSegments({ orgId, stackId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/app-stacks/${stackId}/ha`, "PUT", undefined, {
    idempotencyKey: true,
    body: (b) => ConfigureWorkloadHaRequestSchema.safeParse(b),
  });
}
