import { forwardToUpstream } from "@/lib/bff-proxy";

export async function PATCH(req: Request) {
  return forwardToUpstream(req, "v1/me/locale", "PATCH");
}
