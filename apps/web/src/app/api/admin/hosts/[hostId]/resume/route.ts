import { ResumeHostInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Ctx = { params: Promise<{ hostId: string }> };

export async function POST(req: Request, context: Ctx) {
  const { hostId } = await context.params;
  const segmentError = validatePathSegments({ hostId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/hosts/${hostId}/resume`, "POST", undefined, {
    idempotencyKey: true,
    timeoutMs: 25_000,
    body: (b) => ResumeHostInputSchema.safeParse(b ?? {}),
  });
}
