import { UpdateFaultDomainRequestSchema } from "@hosting-panel/contracts";
import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ faultDomainId: string }> };

export async function PATCH(req: Request, context: Ctx) {
  const { faultDomainId } = await context.params;
  const segmentError = validatePathSegments({ faultDomainId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/fault-domains/${faultDomainId}`, "PATCH", undefined, {
    idempotencyKey: true,
    body: (b) => UpdateFaultDomainRequestSchema.safeParse(b),
  });
}

export async function DELETE(req: Request, context: Ctx) {
  const { faultDomainId } = await context.params;
  const segmentError = validatePathSegments({ faultDomainId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/fault-domains/${faultDomainId}`, "DELETE", undefined, {
    idempotencyKey: true,
    body: emptyBody,
  });
}
