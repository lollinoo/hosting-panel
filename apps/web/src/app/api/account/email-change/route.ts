import { EmailChangeInputSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function GET(req: Request) {
  return forwardToUpstream(req, "v1/me/email-change", "GET");
}

export async function POST(req: Request) {
  return forwardToUpstream(req, "v1/me/email-change", "POST", undefined, {
    body: (b) => EmailChangeInputSchema.safeParse(b),
    timeoutMs: 30_000,
  });
}
