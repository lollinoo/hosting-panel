import { forwardAppFilesCall, isSafeFilePath } from "@/lib/bff-files";

type Ctx = { params: Promise<{ stackId: string; volumeKey: string }> };

/** The folder of an application's volume, for the server administrator (ADR-0045): the API enforces the role. */
export const GET = (req: Request, context: Ctx) =>
  forwardAppFilesCall(req, context, "files", "GET", {
    timeoutMs: 20_000,
    query: (u) => {
      const path = u.get("path") ?? "";
      return isSafeFilePath(path, true) ? `path=${encodeURIComponent(path)}` : null;
    },
  });
