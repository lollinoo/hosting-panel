import { AdminAppStackRecreateRequestSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";

/** An administrator recreates one component of a customer's application (ADR-0041); the API refuses what it cannot do, the BFF only the wrong shape. */
export async function POST(req: Request, context: { params: Promise<{ stackId: string; componentKey: string }> }) {
  const { stackId, componentKey } = await context.params;
  return await forwardIdempotent(req, { stackId, componentKey }, `v1/admin/app-stacks/${stackId}/components/${componentKey}/recreate`, "POST", {
    body: (b) => AdminAppStackRecreateRequestSchema.safeParse(b),
  });
}
