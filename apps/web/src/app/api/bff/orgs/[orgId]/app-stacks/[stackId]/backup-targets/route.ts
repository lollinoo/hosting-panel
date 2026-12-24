import { SetAppStackBackupTargetsInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Context = { params: Promise<{ orgId: string; stackId: string }> };

export async function GET(req: Request, context: Context) {
  const params = await context.params;
  return validatePathSegments(params) ?? forwardToUpstream(req, `v1/organizations/${params.orgId}/app-stacks/${params.stackId}/backup-targets`, "GET");
}

export async function PUT(req: Request, context: Context) {
  const params = await context.params;
  return validatePathSegments(params) ?? forwardToUpstream(req, `v1/organizations/${params.orgId}/app-stacks/${params.stackId}/backup-targets`, "PUT", undefined, {
    body: (value) => SetAppStackBackupTargetsInputSchema.safeParse(value),
  });
}
