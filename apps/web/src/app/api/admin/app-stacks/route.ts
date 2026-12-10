import { AdminCreateAppStackInputSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";

/** An administrator creates an application stack for a chosen customer; secrets go to …/secrets after a draft create. */
export async function POST(req: Request) {
  return forwardIdempotent(req, {}, "v1/admin/app-stacks", "POST", {
    timeoutMs: 20_000,
    body: (b) => AdminCreateAppStackInputSchema.safeParse(b),
  });
}
