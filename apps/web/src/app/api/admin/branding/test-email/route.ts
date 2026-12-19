import { BrandingTestEmailInputSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

const UPSTREAM = "v1/admin/branding/test-email";
const TEST_EMAIL_TIMEOUT_MS = 25_000;

export const POST = (req: Request) =>
  forwardToUpstream(req, UPSTREAM, "POST", undefined, {
    timeoutMs: TEST_EMAIL_TIMEOUT_MS,
    body: (b) => BrandingTestEmailInputSchema.safeParse(b),
  });
