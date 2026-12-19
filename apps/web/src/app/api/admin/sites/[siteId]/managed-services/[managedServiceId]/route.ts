import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ siteId: string; managedServiceId: string }> };

export async function DELETE(req: Request, context: Ctx) {
  const { siteId, managedServiceId } = await context.params;
  const segmentError = validatePathSegments({ siteId, managedServiceId });
  if (segmentError) return segmentError;
  return forwardToUpstream(
    req,
    `v1/admin/sites/${siteId}/managed-services/${managedServiceId}`,
    "DELETE",
    undefined,
    {
      body: emptyBody,
      idempotencyKey: true,
      timeoutMs: 20_000,
    },
  );
}
