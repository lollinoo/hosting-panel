import { type AppStackArchiveChunkDto, AppStackArchiveChunkDtoSchema, PrepareAppStackDownloadInputSchema } from "@hosting-panel/contracts";
import { chunkStreamResponse, isValidChunkDto } from "@/lib/bff-chunk-stream";
import { FILE_CHUNK_BYTES } from "@/lib/bff-files";
import { validatePathSegments } from "@/lib/bff-guard";
import { forwardIdempotent } from "@/lib/bff-idempotent";
import { getSessionFromRequest } from "@/lib/server-session";
import { fetchUpstream } from "@/lib/upstream";

type Ctx = { params: Promise<{ stackId: string; backupId: string }> };

const CHUNK_TIMEOUT_MS = 40_000;
const FALLBACK_ARCHIVE_NAME = "backup.tar";

function redirect303(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store, max-age=0" } });
}

/** Queues the preparation of the tar archive of one backup (#61): `{}` or the destination to read; the API answers 202 and the page follows the list. */
export async function POST(req: Request, context: Ctx) {
  const { stackId, backupId } = await context.params;
  return forwardIdempotent(req, { stackId, backupId }, `v1/admin/app-stacks/${stackId}/backups/${backupId}/download`, "POST", {
    timeoutMs: 8_000,
    body: (b) => PrepareAppStackDownloadInputSchema.safeParse(b),
  });
}

/**
 * Streams the prepared archive in 512 KiB chunks without buffering it. The first chunk is read before any header goes
 * out, so an error before the first byte is a relative 303 back to the application's page, which says what happened.
 */
export async function GET(req: Request, context: Ctx): Promise<Response> {
  const { stackId, backupId } = await context.params;
  const segmentError = validatePathSegments({ stackId, backupId });
  if (segmentError) return segmentError;

  const session = await getSessionFromRequest(req);
  if (!session) return redirect303("/login");

  // Relative targets are built only from the segment that was validated above.
  const page = `/admin/apps/${stackId}`;
  const base = `v1/admin/app-stacks/${stackId}/backups/${backupId}/download`;
  const readChunk = (offset: number) =>
    fetchUpstream<{ data: AppStackArchiveChunkDto }>(`${base}?offset=${offset}&length=${FILE_CHUNK_BYTES}`, {
      method: "GET",
      accessToken: session.accessToken,
      timeoutMs: CHUNK_TIMEOUT_MS,
    });

  let first: Awaited<ReturnType<typeof readChunk>>;
  try {
    first = await readChunk(0);
  } catch {
    return redirect303(`${page}?download=failed`);
  }
  if (!first.ok) {
    if (first.status === 401) return redirect303("/login");
    // 404: the archive is gone or past its time. The page reads the list again and offers a new one.
    if (first.status === 404) return redirect303(`${page}?download=gone`);
    return redirect303(`${page}?download=failed`);
  }
  const firstChunk = first.data?.data;
  if (!isValidChunkDto(firstChunk)) return redirect303(`${page}?download=failed`);

  const named = AppStackArchiveChunkDtoSchema.shape.fileName.safeParse((firstChunk as { fileName?: unknown }).fileName);
  return chunkStreamResponse({
    readChunk,
    first: firstChunk,
    fileName: named.success ? named.data : FALLBACK_ARCHIVE_NAME,
    contentType: "application/x-tar",
  });
}
