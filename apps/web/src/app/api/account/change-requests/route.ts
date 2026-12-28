import { ChangeRequestInputSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request) {
  return forwardToUpstream(req, "v1/me/change-requests", "POST", undefined, {
    body: (b) => ChangeRequestInputSchema.safeParse(b),
    timeoutMs: 30_000,
  });
}
