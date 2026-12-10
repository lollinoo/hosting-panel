import { DeployAppStackInputSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";

/** Queues the initial deploy of a draft application after its secrets have been saved; the API refuses non-draft stacks. */
export async function POST(req: Request, context: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await context.params;
  return forwardIdempotent(req, { stackId }, `v1/admin/app-stacks/${stackId}/deploy`, "POST", {
    timeoutMs: 20_000,
    body: (b) => DeployAppStackInputSchema.safeParse(b),
  });
}
