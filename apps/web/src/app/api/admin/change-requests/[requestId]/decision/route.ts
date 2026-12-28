import { ChangeDecisionInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request, context: { params: Promise<{ requestId: string }> }) {
  const { requestId } = await context.params;
  const segmentError = validatePathSegments({ requestId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/change-requests/${requestId}/decision`, "POST", undefined, {
    body: (b) => ChangeDecisionInputSchema.safeParse(b),
    timeoutMs: 30_000,
  });
}
