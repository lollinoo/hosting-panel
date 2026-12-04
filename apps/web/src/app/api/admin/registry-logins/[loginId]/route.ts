import { RegistryLoginReplaceInputSchema } from "@hosting-panel/contracts";
import { emptyBody } from "@/lib/bff-body";
import { forwardIdempotent } from "@/lib/bff-idempotent";

type Ctx = { params: Promise<{ loginId: string }> };

const upstream = (loginId: string) => `v1/admin/registry-logins/${loginId}`;

// Replaces the username and the token; the host is the login's identity and no key of the body can change it.
export async function PUT(req: Request, context: Ctx) {
  const { loginId } = await context.params;
  return forwardIdempotent(req, { loginId }, upstream(loginId), "PUT", {
    timeoutMs: 20_000,
    body: (b) => RegistryLoginReplaceInputSchema.safeParse(b),
  });
}

// Removes the login even when published templates still name its host; the answer says how many versions that is.
export async function DELETE(req: Request, context: Ctx) {
  const { loginId } = await context.params;
  return forwardIdempotent(req, { loginId }, upstream(loginId), "DELETE", { timeoutMs: 20_000, body: emptyBody });
}
