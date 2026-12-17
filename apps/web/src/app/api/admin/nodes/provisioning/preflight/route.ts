import { NodeSshPreflightRequestSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export const POST = (req: Request) =>
  forwardToUpstream(req, "v1/nodes/provisioning/preflight", "POST", undefined, {
    timeoutMs: 30_000,
    body: (b) => NodeSshPreflightRequestSchema.safeParse(b),
  });
