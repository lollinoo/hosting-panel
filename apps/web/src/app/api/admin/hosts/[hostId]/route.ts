import { DeleteHostRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";
import { bffErrorResponse } from "@/lib/bff-response";

type Ctx = { params: Promise<{ hostId: string }> };

export async function DELETE(req: Request, context: Ctx) {
  const { hostId } = await context.params;
  const segmentError = validatePathSegments({ hostId });
  if (segmentError) return segmentError;

  let cleanupRemote: string | null;
  try {
    cleanupRemote = new URL(req.url).searchParams.get("cleanupRemote");
  } catch {
    return bffErrorResponse("VALIDATION_ERROR", "URL richiesta non valido", 400);
  }

  const upstreamPath =
    cleanupRemote !== null
      ? `v1/hosts/${hostId}?cleanupRemote=${encodeURIComponent(cleanupRemote)}`
      : `v1/hosts/${hostId}`;

  return forwardToUpstream(req, upstreamPath, "DELETE", undefined, {
    idempotencyKey: true,
    timeoutMs: 25_000,
    body: (b) => b === undefined || DeleteHostRequestSchema.safeParse(b),
  });
}
