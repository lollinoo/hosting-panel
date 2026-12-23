import { ArchiveSettingsSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export const GET = (req: Request) => forwardToUpstream(req, "v1/cloud-backups/archives", "GET");
export const POST = (req: Request) => forwardToUpstream(req, "v1/cloud-backups/archives", "POST", undefined, {
  body: (value) => ArchiveSettingsSchema.safeParse(value), timeoutMs: 30_000,
});
