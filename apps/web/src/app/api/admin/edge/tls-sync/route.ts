import { emptyBody } from "@/lib/bff-body";
import { forwardToUpstream } from "@/lib/bff-proxy";

const UPSTREAM = "v1/edge/tls-sync";

export const POST = (req: Request) =>
  forwardToUpstream(req, UPSTREAM, "POST", undefined, {
    idempotencyKey: true,
    body: emptyBody,
  });
