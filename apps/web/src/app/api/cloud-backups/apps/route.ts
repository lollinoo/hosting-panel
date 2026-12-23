import { CloudAppSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export const GET = (req: Request) => forwardToUpstream(req, "v1/cloud-backups/apps", "GET");
export const POST = (req: Request) => forwardToUpstream(req, "v1/cloud-backups/apps", "POST", undefined, {
  body: (value) => CloudAppSchema.safeParse(value), timeoutMs: 30_000,
});
