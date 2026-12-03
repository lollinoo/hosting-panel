import { UpdateAppStackBackupScheduleInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

/** Turns the nightly backup of an application on or off (ADR-0038 K12): the one value `enabled`. The page reads the state with the rest. */
export async function PUT(req: Request, context: { params: Promise<{ orgId: string; stackId: string }> }) {
  const { orgId, stackId } = await context.params;
  const segmentError = validatePathSegments({ orgId, stackId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/organizations/${orgId}/app-stacks/${stackId}/backup-schedule`, "PUT", undefined, {
    body: (b) => UpdateAppStackBackupScheduleInputSchema.safeParse(b),
  });
}
