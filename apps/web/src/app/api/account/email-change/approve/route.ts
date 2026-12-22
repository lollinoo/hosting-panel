import { EmailChangeApprovalSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request) {
  return forwardToUpstream(req, "v1/me/email-change/approve", "POST", undefined, {
    body: (b) => EmailChangeApprovalSchema.safeParse(b),
    timeoutMs: 30_000,
  });
}
