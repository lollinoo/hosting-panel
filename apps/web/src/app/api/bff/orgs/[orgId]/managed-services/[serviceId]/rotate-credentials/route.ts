import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ orgId: string; serviceId: string }> };

export async function POST(req: Request, context: Ctx) {
  const { orgId, serviceId } = await context.params;
  const segmentError = validatePathSegments({ orgId, serviceId });
  if (segmentError) return segmentError;
  return forwardToUpstream(
    req,
    `v1/organizations/${orgId}/managed-services/${serviceId}/rotate-credentials`,
    "POST",
    undefined,
    {
      idempotencyKey: true,
      body: emptyBody,
    },
  );
}
