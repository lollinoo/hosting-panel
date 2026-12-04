import type { SiteFileChunkDto } from "@hosting-panel/contracts";
import { validatePathSegments } from "@/lib/bff-guard";
import { chunkStreamResponse, isValidChunkDto } from "@/lib/bff-chunk-stream";
import { bffErrorResponse, bffJsonResponse } from "@/lib/bff-response";
import { getSessionFromRequest } from "@/lib/server-session";
import { fetchUpstream } from "@/lib/upstream";
import { FILE_CHUNK_BYTES, appFileContentPath, isSafeFilePath } from "@/lib/bff-files";

type Ctx = { params: Promise<{ stackId: string; volumeKey: string }> };

/** A file of an application's volume as a download, chunk by chunk, for the server administrator (ADR-0045). */
export async function GET(req: Request, context: Ctx): Promise<Response> {
  const { stackId, volumeKey } = await context.params;
  const segmentError = validatePathSegments({ stackId, volumeKey });
  if (segmentError) return segmentError;

  const session = await getSessionFromRequest(req);
  if (!session) {
    return bffErrorResponse("UNAUTHENTICATED", "Sessione non autenticata o scaduta", 401);
  }

  let filePath: string;
  try {
    filePath = new URL(req.url).searchParams.get("path") ?? "";
  } catch {
    return bffErrorResponse("VALIDATION_ERROR", "URL della richiesta non valido", 400);
  }
  if (!isSafeFilePath(filePath, false)) {
    return bffErrorResponse("VALIDATION_ERROR", "Percorso del file non valido", 400);
  }

  const readChunk = (offset: number) =>
    fetchUpstream<{ data: SiteFileChunkDto }>(
      appFileContentPath(stackId, volumeKey, filePath, offset, FILE_CHUNK_BYTES),
      { method: "GET", accessToken: session.accessToken, timeoutMs: 30_000 },
    );

  // Chunk 0 comes before any header is written, so a refusal still answers with the API's own status and JSON.
  const first = await readChunk(0);
  if (!first.ok) {
    return bffJsonResponse(first.error, { status: first.status });
  }
  const firstChunk = first.data?.data;
  if (!isValidChunkDto(firstChunk)) {
    return bffErrorResponse("INTERNAL_ERROR", "Risposta del server non valida", 502);
  }

  return chunkStreamResponse({
    readChunk,
    first: firstChunk,
    fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
    contentType: "application/octet-stream",
  });
}
