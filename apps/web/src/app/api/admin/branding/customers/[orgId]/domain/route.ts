import { BrandingDomainInputSchema, BrandingDomainSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function PUT(req: Request, context: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await context.params;
  const segmentError = validatePathSegments({ orgId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/branding/customers/${orgId}/domain`, "PUT", undefined, {
    body: (b) => BrandingDomainInputSchema.safeParse(b),
  });
}

export async function DELETE(req: Request, context: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await context.params;
  const segmentError = validatePathSegments({ orgId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/branding/customers/${orgId}/domain`, "DELETE", undefined, {
    body: (b) => BrandingDomainSchema.pick({ txtValue: true }).safeParse(b),
  });
}
