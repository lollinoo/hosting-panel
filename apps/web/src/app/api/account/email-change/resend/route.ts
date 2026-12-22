import { EmailChangeIdSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function POST(req: Request) {
  return forwardToUpstream(req, "v1/me/email-change/resend", "POST", undefined, {
    body: (b) => EmailChangeIdSchema.safeParse(b),
    timeoutMs: 30_000,
  });
}
