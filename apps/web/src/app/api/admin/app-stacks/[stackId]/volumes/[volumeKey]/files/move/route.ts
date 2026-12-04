import { fileMoveBody, forwardAppFilesCall } from "@/lib/bff-files";

type Ctx = { params: Promise<{ stackId: string; volumeKey: string }> };

export const POST = (req: Request, context: Ctx) =>
  forwardAppFilesCall(req, context, "files/move", "POST", {
    timeoutMs: 20_000,
    body: fileMoveBody,
  });
