import { MoveSiteInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ siteId: string }> };

export async function POST(req: Request, context: Ctx) {
  const { siteId } = await context.params;
  const segmentError = validatePathSegments({ siteId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/sites/${siteId}/move`, "POST", undefined, {
    idempotencyKey: true,
    timeoutMs: 30_000,
    body: (b) => MoveSiteInputSchema.safeParse(b),
  });
}
