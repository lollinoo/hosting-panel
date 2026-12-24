import { CloudApprovalSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export const POST = (req: Request) => forwardToUpstream(req, "v1/cloud-backups/approvals", "POST", undefined, {
  body: (value) => CloudApprovalSchema.safeParse(value), timeoutMs: 30_000,
});
