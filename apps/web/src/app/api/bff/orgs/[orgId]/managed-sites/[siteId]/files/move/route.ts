import { fileMoveBody, forwardSiteCall } from "@/lib/bff-files";

type Ctx = { params: Promise<{ orgId: string; siteId: string }> };

export const POST = (req: Request, context: Ctx) =>
  forwardSiteCall(req, context, "files/move", "POST", {
    timeoutMs: 20_000,
    body: fileMoveBody,
  });
