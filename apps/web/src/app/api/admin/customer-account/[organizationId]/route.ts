import { DeleteCustomerInputSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";

export async function DELETE(req: Request, context: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = await context.params;
  return await forwardIdempotent(req, { organizationId }, `v1/admin/customer-account/${organizationId}`, "DELETE", {
    body: (b) => DeleteCustomerInputSchema.safeParse(b),
  });
}
