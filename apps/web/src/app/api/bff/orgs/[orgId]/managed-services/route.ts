import { CreateManagedServiceRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ orgId: string }> };

export async function GET(req: Request, context: Ctx) {
  const { orgId } = await context.params;
  const segmentError = validatePathSegments({ orgId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/managed-services`, "GET");
}

export async function POST(req: Request, context: Ctx) {
  const { orgId } = await context.params;
  const segmentError = validatePathSegments({ orgId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/managed-services`, "POST", undefined, {
    idempotencyKey: true,
    body: (b) => CreateManagedServiceRequestSchema.safeParse(b),
  });
}
