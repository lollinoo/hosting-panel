import { forwardAppFilesCall, isPlainObject, isSafeFilePath } from "@/lib/bff-files";

type Ctx = { params: Promise<{ stackId: string; volumeKey: string }> };

export const POST = (req: Request, context: Ctx) =>
  forwardAppFilesCall(req, context, "files/folders", "POST", {
    timeoutMs: 20_000,
    body: (b) => isPlainObject(b) && isSafeFilePath(b.path, false),
  });
