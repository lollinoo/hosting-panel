import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";
import { emptyBody } from "@/lib/bff-response";

export async function POST(
  req: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  const { jobId } = await context.params;
  const err = validatePathSegments({ jobId });
  if (err) return err;
  return forwardToUpstream(req, `v1/nodes/provisioning/jobs/${jobId}/cancel`, "POST", undefined, {
    body: emptyBody,
  });
}
