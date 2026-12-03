import { CreateStackRevisionInputSchema } from "@hosting-panel/contracts";
import { getSessionFromRequest } from "@/lib/server-session";
import { validateCsrfAndOrigin, validatePathSegments } from "@/lib/bff-guard";
import { bffJsonResponse, bffErrorResponse, bffInvalidBodyResponse } from "@/lib/bff-response";
import { fetchUpstream } from "@/lib/upstream";
import { readBoundedJsonBody } from "@/lib/bff-proxy";

export async function POST(
  req: Request,
  context: { params: Promise<{ orgId: string; serviceId: string }> }
) {
  const { orgId, serviceId } = await context.params;
  const segmentError = validatePathSegments({ orgId, serviceId });
  if (segmentError) return segmentError;

  const session = await getSessionFromRequest(req);
  const guardError = validateCsrfAndOrigin(req, session);
  if (guardError) return guardError;

  const idempotencyKey = req.headers.get("idempotency-key");
  if (!idempotencyKey) {
    return bffErrorResponse(
      "VALIDATION_ERROR",
      "Intestazione Idempotency-Key obbligatoria per la creazione della revisione",
      400,
      [{ field: "idempotency-key", message: "Intestazione richiesta" }]
    );
  }

  const read = await readBoundedJsonBody(req, { requireJsonBody: true });
  if (!read.ok) return read.response;
  const body = read.body;
  const checked = CreateStackRevisionInputSchema.safeParse(body);
  if (!checked.success) return bffInvalidBodyResponse(checked.error);

  const upstreamRes = await fetchUpstream(
    `v1/organizations/${orgId}/services/${serviceId}/revisions`,
    {
      method: "POST",
      accessToken: session!.accessToken,
      idempotencyKey,
      body,
    }
  );

  if (!upstreamRes.ok) {
    return bffJsonResponse(upstreamRes.error, { status: upstreamRes.status });
  }

  return bffJsonResponse(upstreamRes.data, { status: upstreamRes.status });
}
