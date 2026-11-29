import { emptyBody } from "@/lib/bff-body";
import { type SiteCtx, forwardSiteCall } from "@/lib/bff-files";

const sub = async (ctx: SiteCtx) => `tls-certificates/${(await ctx.params).certificateId}`;

export const GET = async (req: Request, ctx: SiteCtx) =>
  forwardSiteCall(req, ctx, await sub(ctx), "GET", { timeoutMs: 8_000 });

export const DELETE = async (req: Request, ctx: SiteCtx) =>
  forwardSiteCall(req, ctx, await sub(ctx), "DELETE", { timeoutMs: 20_000, idempotency: true, body: emptyBody });
