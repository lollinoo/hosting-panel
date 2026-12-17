import { StartNodeSshProvisioningRequestSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

const UPSTREAM = "v1/nodes/provisioning/jobs";

export const GET = (req: Request) => forwardToUpstream(req, UPSTREAM, "GET");

export const POST = (req: Request) =>
  forwardToUpstream(req, UPSTREAM, "POST", undefined, {
    timeoutMs: 25_000,
    idempotencyKey: true,
    body: (b) => StartNodeSshProvisioningRequestSchema.safeParse(b),
  });
