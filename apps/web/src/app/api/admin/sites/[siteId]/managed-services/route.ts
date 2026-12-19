import { BindSiteManagedServiceRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ siteId: string }> };

export async function GET(req: Request, context: Ctx) {
  const { siteId } = await context.params;
  const segmentError = validatePathSegments({ siteId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/sites/${siteId}/managed-services`, "GET", undefined, {
    timeoutMs: 20_000,
  });
}

export async function POST(req: Request, context: Ctx) {
  const { siteId } = await context.params;
  const segmentError = validatePathSegments({ siteId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/sites/${siteId}/managed-services`, "POST", undefined, {
    idempotencyKey: true,
    timeoutMs: 20_000,
    body: (b) => BindSiteManagedServiceRequestSchema.safeParse(b),
  });
}
