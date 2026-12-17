import { BindManagedServiceRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ orgId: string; stackId: string }> };

export async function GET(req: Request, context: Ctx) {
  const { orgId, stackId } = await context.params;
  const segmentError = validatePathSegments({ orgId, stackId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/app-stacks/${stackId}/managed-services`, "GET");
}

export async function POST(req: Request, context: Ctx) {
  const { orgId, stackId } = await context.params;
  const segmentError = validatePathSegments({ orgId, stackId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/app-stacks/${stackId}/managed-services`, "POST", undefined, {
    idempotencyKey: true,
    body: (b) => BindManagedServiceRequestSchema.safeParse(b),
  });
}
