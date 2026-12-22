import { CustomerBrandingPatchSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function PATCH(req: Request, context: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await context.params;
  const segmentError = validatePathSegments({ orgId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/branding/editor`, "PATCH", undefined, {
    body: (b) => CustomerBrandingPatchSchema.safeParse(b),
  });
}
