import { getSessionFromRequest } from "@/lib/server-session";
import { validateCsrfAndOrigin, validatePathSegments } from "@/lib/bff-guard";
import { bffBodyRefusal, bffErrorResponse, type BodyCheck } from "@/lib/bff-response";
import { bffUpstreamResponse, readBoundedJsonBody } from "@/lib/bff-proxy";
import { fetchUpstream } from "@/lib/upstream";

/** Admin mutation pass-through: CSRF + Origin, path segments checked, Idempotency-Key and bounded JSON body required; `opts.body` may veto the parsed body (400, before the API); a schema's `safeParse` result as its answer names the wrong fields. */
export async function forwardIdempotent(
  req: Request,
  segments: Record<string, string>,
  upstreamPath: string,
  method: "POST" | "PUT" | "DELETE",
  opts?: { timeoutMs?: number; headers?: Record<string, string>; body?: (b: unknown) => BodyCheck },
) {
  const segmentError = validatePathSegments(segments);
  if (segmentError) return segmentError;
  const session = await getSessionFromRequest(req);
  const guardError = validateCsrfAndOrigin(req, session);
  if (guardError) return guardError;
  const idempotencyKey = req.headers.get("idempotency-key");
  if (!idempotencyKey) {
    return bffErrorResponse("VALIDATION_ERROR", "Intestazione Idempotency-Key obbligatoria", 400, [
      { field: "idempotency-key", message: "Intestazione richiesta" },
    ]);
  }
  const parsed = await readBoundedJsonBody(req, { requireJsonBody: true });
  if (!parsed.ok) return parsed.response;
  const refused = opts?.body ? bffBodyRefusal(opts.body(parsed.body)) : null;
  if (refused) return refused;
  return bffUpstreamResponse(
    await fetchUpstream(upstreamPath, {
      method,
      accessToken: session!.accessToken,
      idempotencyKey,
      body: parsed.body,
      timeoutMs: opts?.timeoutMs,
      headers: opts?.headers,
    }),
  );
}
