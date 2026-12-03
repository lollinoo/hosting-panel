import { CreateHostAllocationInputSchema } from "@hosting-panel/contracts";
import { getSessionFromRequest } from "@/lib/server-session";
import { validateCsrfAndOrigin, validatePathSegments } from "@/lib/bff-guard";
import { bffJsonResponse, bffErrorResponse } from "@/lib/bff-response";
import { fetchUpstream } from "@/lib/upstream";
import { readBoundedJsonBody } from "@/lib/bff-proxy";

export async function POST(
  req: Request,
  context: { params: Promise<{ hostId: string }> }
) {
  const { hostId } = await context.params;
  const segmentError = validatePathSegments({ hostId });
  if (segmentError) return segmentError;

  const session = await getSessionFromRequest(req);
  const guardError = validateCsrfAndOrigin(req, session);
  if (guardError) return guardError;

  const read = await readBoundedJsonBody(req, { requireJsonBody: true });
  if (!read.ok) return read.response;
  const body = read.body;
  // The API parses the body with the host of the path over any the body names.
  const checked = CreateHostAllocationInputSchema.safeParse({ ...(body as Record<string, unknown>), hostId });
  if (!checked.success) return bffErrorResponse("VALIDATION_ERROR", "Dati della richiesta non validi", 400);

  const idempotencyKey = req.headers.get("idempotency-key");

  const upstreamRes = await fetchUpstream(`v1/hosts/${hostId}/allocations`, {
    method: "POST",
    accessToken: session!.accessToken,
    idempotencyKey,
    body,
  });

  if (!upstreamRes.ok) {
    return bffJsonResponse(upstreamRes.error, { status: upstreamRes.status });
  }

  return bffJsonResponse(upstreamRes.data, { status: upstreamRes.status });
}
