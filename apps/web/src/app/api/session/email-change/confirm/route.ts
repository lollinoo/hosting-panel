import { EmailChangeConfirmSchema } from "@hosting-panel/contracts";
import { validateOrigin } from "@/lib/bff-guard";
import { bffUpstreamResponse, readBoundedJsonBody } from "@/lib/bff-proxy";
import { bffInvalidBodyResponse } from "@/lib/bff-response";
import { fetchUpstream } from "@/lib/upstream";

export async function POST(req: Request) {
  const originError = validateOrigin(req, { required: true });
  if (originError) return originError;
  const read = await readBoundedJsonBody(req, { requireJsonBody: true });
  if (!read.ok) return read.response;
  const checked = EmailChangeConfirmSchema.safeParse(read.body);
  if (!checked.success) return bffInvalidBodyResponse(checked.error);
  return bffUpstreamResponse(
    await fetchUpstream("v1/auth/email-change/confirm", { method: "POST", body: checked.data, timeoutMs: 30_000 }),
  );
}
