import { InstallDeletedAppStackBackupInputSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";

/** Install privately. Restoring the data still requires confirmation on the new application. */
export async function POST(req: Request, context: { params: Promise<{ orgId: string; backupId: string }> }) {
  const { orgId, backupId } = await context.params;
  return forwardIdempotent(req, { orgId, backupId }, `v1/organizations/${orgId}/app-stacks/deleted-backups/${backupId}/install`, "POST", {
    timeoutMs: 20_000,
    body: (b) => InstallDeletedAppStackBackupInputSchema.safeParse(b),
  });
}
