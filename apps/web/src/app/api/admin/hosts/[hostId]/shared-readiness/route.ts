import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ hostId: string }> };

export async function GET(req: Request, context: Ctx) {
  const { hostId } = await context.params;
  const segmentError = validatePathSegments({ hostId });
  if (segmentError) return segmentError;

  return forwardToUpstream(req, `v1/hosts/${hostId}/shared-readiness`, "GET");
}
