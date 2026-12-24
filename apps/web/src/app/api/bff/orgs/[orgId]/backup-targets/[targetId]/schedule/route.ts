import { emptyBody } from "@/lib/bff-body";
import { BackupScheduleInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

type Context = { params: Promise<{ orgId: string; targetId: string }> };

async function forward(req: Request, context: Context, method: "GET" | "PUT" | "POST") {
  const params = await context.params;
  const error = validatePathSegments(params);
  if (error) return error;
  return forwardToUpstream(req, `v1/organizations/${params.orgId}/backup-targets/${params.targetId}/schedule`, method, undefined, {
    body: (value) => method === "POST" ? emptyBody(value) : BackupScheduleInputSchema.safeParse(value),
  });
}

export const GET = (req: Request, context: Context) => forward(req, context, "GET");
export const PUT = (req: Request, context: Context) => forward(req, context, "PUT");
export const POST = (req: Request, context: Context) => forward(req, context, "POST");
