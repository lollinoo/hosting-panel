import { UpdateAdminUserProfileInputSchema } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function PATCH(req: Request, context: { params: Promise<{ userId: string }> }) {
  const { userId } = await context.params;
  const segmentError = validatePathSegments({ userId });
  if (segmentError) return segmentError;
  return forwardToUpstream(req, `v1/admin/users/${userId}/profile`, "PATCH", undefined, {
    body: (b) => UpdateAdminUserProfileInputSchema.safeParse(b),
  });
}
