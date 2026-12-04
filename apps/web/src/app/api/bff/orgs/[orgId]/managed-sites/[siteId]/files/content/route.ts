import { fileContentQuery, fileContentWriteBody, forwardSiteCall } from "@/lib/bff-files";

type Ctx = { params: Promise<{ orgId: string; siteId: string }> };

export const GET = (req: Request, context: Ctx) =>
  forwardSiteCall(req, context, "files/content", "GET", {
    timeoutMs: 30_000,
    query: fileContentQuery,
  });

export const PUT = (req: Request, context: Ctx) =>
  forwardSiteCall(req, context, "files/content", "PUT", {
    timeoutMs: 30_000,
    body: fileContentWriteBody,
  });
