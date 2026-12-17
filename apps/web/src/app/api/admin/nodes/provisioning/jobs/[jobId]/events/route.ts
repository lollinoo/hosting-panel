import { validatePathSegments } from "@/lib/bff-guard";
import { bffErrorResponse } from "@/lib/bff-response";
import { getSessionFromRequest } from "@/lib/server-session";
import { getApiInternalUrl } from "@/lib/upstream";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  const session = await getSessionFromRequest(req);
  if (!session) {
    return bffErrorResponse("UNAUTHENTICATED", "Sessione non autenticata o scaduta", 401);
  }
  const { jobId } = await context.params;
  const err = validatePathSegments({ jobId });
  if (err) return err;

  const url = `${getApiInternalUrl().replace(/\/+$/, "")}/v1/nodes/provisioning/jobs/${encodeURIComponent(jobId)}/events`;
  try {
    const upstream = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        Authorization: `Bearer ${session.accessToken}`,
      },
      cache: "no-store",
      signal: req.signal,
    });
    if (!upstream.ok || !upstream.body) {
      const code =
        upstream.status === 401
          ? "UNAUTHENTICATED"
          : upstream.status === 403
            ? "PERMISSION_DENIED"
            : upstream.status === 404
              ? "NOT_FOUND"
              : "HOST_JOB_FAILED";
      return bffErrorResponse(
        code,
        "Impossibile aprire lo stream degli eventi di provisioning",
        upstream.status || 502,
      );
    }
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch {
    return bffErrorResponse("HOST_JOB_FAILED", "Connessione allo stream di provisioning interrotta", 502);
  }
}
