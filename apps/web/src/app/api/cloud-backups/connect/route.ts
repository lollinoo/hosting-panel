import { CloudConnectSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export const POST = (req: Request) => forwardToUpstream(req, "v1/cloud-backups/connect", "POST", undefined, {
  body: (value) => CloudConnectSchema.safeParse(value), timeoutMs: 30_000,
});
