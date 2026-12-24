import { RecoveryKitInputSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

const endpoint = "v1/admin/backups/recovery";
export const GET = (req: Request) => forwardToUpstream(req, endpoint, "GET");
export const POST = (req: Request) =>
  forwardToUpstream(req, endpoint, "POST", undefined, {
    body: (value) => RecoveryKitInputSchema.safeParse(value), timeoutMs: 45_000,
  });
