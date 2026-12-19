import { UpsertDnsFailoverRecordRequestSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";
import { bffErrorResponse } from "@/lib/bff-response";

const UPSTREAM = "v1/edge/dns-failover";

function resolveUpstreamPath(req: Request): { ok: true; path: string } | { ok: false; response: Response } {
  let params: URLSearchParams;
  try {
    params = new URL(req.url).searchParams;
  } catch {
    return { ok: false, response: bffErrorResponse("VALIDATION_ERROR", "URL richiesta non valido", 400) };
  }

  const query = new URLSearchParams();
  const clusterId = params.get("clusterId");
  const organizationId = params.get("organizationId");

  if (clusterId !== null && clusterId.length > 0) {
    const err = validatePathSegments({ clusterId });
    if (err) return { ok: false, response: err };
    query.set("clusterId", clusterId);
  }
  if (organizationId !== null && organizationId.length > 0) {
    const err = validatePathSegments({ organizationId });
    if (err) return { ok: false, response: err };
    query.set("organizationId", organizationId);
  }

  const suffix = query.size > 0 ? `?${query}` : "";
  return { ok: true, path: `${UPSTREAM}${suffix}` };
}

export async function GET(req: Request) {
  const resolved = resolveUpstreamPath(req);
  if (!resolved.ok) return resolved.response;
  return forwardToUpstream(req, resolved.path, "GET");
}

// Live DNS provider calls wait up to ~30 s; leave room on top.
export const PUT = (req: Request) =>
  forwardToUpstream(req, UPSTREAM, "PUT", undefined, {
    timeoutMs: 45_000,
    idempotencyKey: true,
    body: (b) => UpsertDnsFailoverRecordRequestSchema.safeParse(b),
  });
