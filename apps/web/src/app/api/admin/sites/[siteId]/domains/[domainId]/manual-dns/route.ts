import { ManualDnsRequestSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";

export async function POST(req: Request, context: { params: Promise<{ siteId: string; domainId: string }> }) {
  const { siteId, domainId } = await context.params;
  return forwardIdempotent(req, { siteId, domainId }, `v1/admin/sites/${siteId}/domains/${domainId}/manual-dns`, "POST", {
    timeoutMs: 90_000,
    body: (body) => ManualDnsRequestSchema.safeParse(body),
  });
}
