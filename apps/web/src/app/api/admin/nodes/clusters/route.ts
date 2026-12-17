import { CreateClusterRequestSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

const UPSTREAM = "v1/clusters";

export const GET = (req: Request) => forwardToUpstream(req, UPSTREAM, "GET");

export const POST = (req: Request) =>
  forwardToUpstream(req, UPSTREAM, "POST", undefined, {
    idempotencyKey: true,
    body: (b) => CreateClusterRequestSchema.safeParse(b),
  });
