import { CreateNodeEnrollmentRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";
import { bffErrorResponse } from "@/lib/bff-response";

const UPSTREAM = "v1/nodes/enrollments";

function resolveUpstreamPath(req: Request): { ok: true; path: string } | { ok: false; response: Response } {
  let clusterId: string | null;
  try {
    clusterId = new URL(req.url).searchParams.get("clusterId");
  } catch {
    return { ok: false, response: bffErrorResponse("VALIDATION_ERROR", "URL richiesta non valido", 400) };
  }
  if (clusterId !== null && clusterId.length > 0) {
    const err = validatePathSegments({ clusterId });
    if (err) return { ok: false, response: err };
    return { ok: true, path: `${UPSTREAM}?clusterId=${encodeURIComponent(clusterId)}` };
  }
  return { ok: true, path: UPSTREAM };
}

export async function GET(req: Request) {
  const resolved = resolveUpstreamPath(req);
  if (!resolved.ok) return resolved.response;
  return forwardToUpstream(req, resolved.path, "GET");
}

export const POST = (req: Request) =>
  forwardToUpstream(req, UPSTREAM, "POST", undefined, {
    idempotencyKey: true,
    body: (b) => CreateNodeEnrollmentRequestSchema.safeParse(b),
  });
