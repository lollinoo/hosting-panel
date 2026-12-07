import { BrandingInputSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";

const UPSTREAM = "v1/admin/branding";

// The page reads the choice on the server, so only the save needs a route. The body is checked here with the API's own
// schema, so a name the API would refuse is refused before the call.
export const PATCH = (req: Request) =>
  forwardToUpstream(req, UPSTREAM, "PATCH", undefined, { body: (b) => BrandingInputSchema.safeParse(b) });
