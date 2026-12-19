import { forwardToUpstream } from "@/lib/bff-proxy";

export async function GET(req: Request) {
  return forwardToUpstream(req, "v1/edge/dns-failover/status", "GET");
}
