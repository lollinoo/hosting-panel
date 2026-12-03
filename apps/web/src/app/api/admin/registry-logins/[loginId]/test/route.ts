import { RegistryLoginTestInputSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";

// One digest lookup of the image the administrator names, under this login: the executor may take ~30 s on the registry.
export async function POST(req: Request, context: { params: Promise<{ loginId: string }> }) {
  const { loginId } = await context.params;
  return forwardIdempotent(req, { loginId }, `v1/admin/registry-logins/${loginId}/test`, "POST", {
    timeoutMs: 45_000,
    body: (b) => RegistryLoginTestInputSchema.safeParse(b),
  });
}
