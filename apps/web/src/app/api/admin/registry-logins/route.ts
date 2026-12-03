import { RegistryLoginCreateInputSchema } from "@hosting-panel/contracts";
import { forwardIdempotent } from "@/lib/bff-idempotent";
import { forwardToUpstream } from "@/lib/bff-proxy";

const UPSTREAM = "v1/admin/registry-logins";

/** The logins with their host, username and a "token set" flag: the API never returns a token. */
export const GET = (req: Request) => forwardToUpstream(req, UPSTREAM, "GET", undefined, { timeoutMs: 20_000 });

// The strict contract refuses any other key; the refusal names the fields and repeats no value, the token least of all.
export const POST = (req: Request) =>
  forwardIdempotent(req, {}, UPSTREAM, "POST", {
    timeoutMs: 20_000,
    body: (b) => RegistryLoginCreateInputSchema.safeParse(b),
  });
