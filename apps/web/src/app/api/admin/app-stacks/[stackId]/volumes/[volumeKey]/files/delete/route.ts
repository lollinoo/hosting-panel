import { forwardAppFilesCall, isPlainObject, isSafeFilePathBatch } from "@/lib/bff-files";

type Ctx = { params: Promise<{ stackId: string; volumeKey: string }> };

export const POST = (req: Request, context: Ctx) =>
  forwardAppFilesCall(req, context, "files/delete", "POST", {
    timeoutMs: 60_000,
    body: (b) => isPlainObject(b) && isSafeFilePathBatch(b.paths),
  });
