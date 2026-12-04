import { AppStackActionInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request, context: { params: Promise<{ orgId: string; stackId: string; domainId: string }> }) {
  const { orgId, stackId, domainId } = await context.params;
  const segmentError = validatePathSegments({ orgId, stackId, domainId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/app-stacks/${stackId}/domains/${domainId}/check`, "POST", undefined, {
    body: (body) => AppStackActionInputSchema.safeParse(body),
  });
}
