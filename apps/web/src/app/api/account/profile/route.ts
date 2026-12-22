import { UpdateUserProfileInputSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

export async function PATCH(req: Request) {
  // The layout reads profile and locale from /v1/me. A late cookie would undo a company switch.
  return forwardToUpstream(req, "v1/me/profile", "PATCH", undefined, {
    body: (b) => UpdateUserProfileInputSchema.safeParse(b),
  });
}
