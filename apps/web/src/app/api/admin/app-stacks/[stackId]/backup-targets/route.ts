import { SetAppStackBackupTargetsInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

/** Chooses one or two backup destinations for one application, or none of its own (ADR-0038 K13): the value `targetIds`, ids only. The page reads the choice with the rest. */
export async function PUT(req: Request, context: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await context.params;
  return (
    validatePathSegments({ stackId }) ??
    (await forwardToUpstream(req, `v1/admin/app-stacks/${stackId}/backup-targets`, "PUT", undefined, {
      body: (b) => SetAppStackBackupTargetsInputSchema.safeParse(b),
    }))
  );
}
