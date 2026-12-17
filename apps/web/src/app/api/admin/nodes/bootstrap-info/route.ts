import { forwardToUpstream } from "@/lib/bff-proxy";

export const GET = (req: Request) => forwardToUpstream(req, "v1/nodes/bootstrap-info", "GET", undefined, { timeoutMs: 10_000 });
