import { BrandingTestEmailInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request, context: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await context.params;
  const segmentError = validatePathSegments({ orgId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/branding/customers/${orgId}/test-email`, "POST", undefined, {
    timeoutMs: 25_000,
    body: (b) => BrandingTestEmailInputSchema.safeParse(b),
  });
}
