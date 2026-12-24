import { emptyBody } from "@/lib/bff-body";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Context = { params: Promise<{ orgId: string; targetId: string }> };

export async function DELETE(req: Request, context: Context) {
  const params = await context.params;
  return validatePathSegments(params) ?? forwardToUpstream(req, `v1/organizations/${params.orgId}/backup-targets/${params.targetId}`, "DELETE", undefined, { body: emptyBody });
}
