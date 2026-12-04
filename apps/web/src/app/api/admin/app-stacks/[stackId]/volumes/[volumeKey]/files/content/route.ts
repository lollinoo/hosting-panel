import { fileContentQuery, fileContentWriteBody, forwardAppFilesCall } from "@/lib/bff-files";

type Ctx = { params: Promise<{ stackId: string; volumeKey: string }> };

export const GET = (req: Request, context: Ctx) =>
  forwardAppFilesCall(req, context, "files/content", "GET", {
    timeoutMs: 30_000,
    query: fileContentQuery,
  });

export const PUT = (req: Request, context: Ctx) =>
  forwardAppFilesCall(req, context, "files/content", "PUT", {
    timeoutMs: 30_000,
    body: fileContentWriteBody,
  });
