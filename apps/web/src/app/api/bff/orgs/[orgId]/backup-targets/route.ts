import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Context = { params: Promise<{ orgId: string }> };

export async function GET(req: Request, context: Context) {
  const params = await context.params;
  return validatePathSegments(params) ?? forwardToUpstream(req, `v1/organizations/${params.orgId}/backup-targets`, "GET");
}
