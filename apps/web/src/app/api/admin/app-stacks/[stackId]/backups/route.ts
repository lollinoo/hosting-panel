import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

/** The good backups of one customer's application and what their archives are doing, for a server administrator (#61). Read only. */
export async function GET(req: Request, context: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await context.params;
  const segmentError = validatePathSegments({ stackId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/app-stacks/${stackId}/backups`, "GET", undefined, { timeoutMs: 10_000 });
}
