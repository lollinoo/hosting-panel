import { SetAppStackSecretInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

/** Write-only secret setup for a draft application before its initial deploy; the API refuses non-draft stacks. */
export async function POST(req: Request, context: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await context.params;
  const segmentError = validatePathSegments({ stackId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/app-stacks/${stackId}/secrets`, "POST", undefined, {
    body: (b) => SetAppStackSecretInputSchema.safeParse(b),
  });
}
