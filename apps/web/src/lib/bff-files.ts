import { randomUUID } from "node:crypto";
import {
  SITE_FILE_BATCH_MAX,
  SITE_FILE_CHUNK_BASE64_MAX,
  SITE_FILE_CHUNK_BYTES,
  SITE_FILE_PATH_MAX,
  SITE_FILE_SEGMENT_MAX_BYTES,
} from "@hosting-panel/contracts";
import { isValidPathSegment, validateCsrfAndOrigin, validatePathSegments } from "./bff-guard";
import { bffUpstreamResponse, readBoundedJsonBody } from "./bff-proxy";
import { bffBodyRefusal, bffErrorResponse, type BodyCheck } from "./bff-response";
import { getSessionFromRequest } from "./server-session";
import { fetchUpstream } from "./upstream";

export const FILE_CHUNK_BYTES = SITE_FILE_CHUNK_BYTES;
export const MAX_CHUNK_BASE64 = SITE_FILE_CHUNK_BASE64_MAX;
export { MAX_BFF_BODY_BYTES } from "./bff-proxy";

export type SiteCtx = { params: Promise<Record<string, string>> };

export interface ForwardSiteCallOptions {
  timeoutMs: number;
  query?: (u: URLSearchParams) => string | null;
  body?: (b: unknown) => BodyCheck;
  idempotency?: boolean;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validates a customer-supplied site-relative file path before forwarding to the API.
 * Not a security boundary (the executor's mount namespace is), just early hygiene.
 */
export function isSafeFilePath(p: unknown, allowRoot: boolean): p is string {
  if (typeof p !== "string") return false;
  if (p === "") return allowRoot;
  if (p.length > SITE_FILE_PATH_MAX) return false;

  for (let i = 0; i < p.length; i += 1) {
    const code = p.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }

  for (const seg of p.split("/")) {
    if (seg === "" || seg === "." || seg === ".." || seg.startsWith(".htpanel-")) {
      return false;
    }
    if (Buffer.byteLength(seg, "utf8") > SITE_FILE_SEGMENT_MAX_BYTES) {
      return false;
    }
  }
  return true;
}

export function isSafeFilePathBatch(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.length >= 1 &&
    v.length <= SITE_FILE_BATCH_MAX &&
    v.every((p) => isSafeFilePath(p, false))
  );
}

/** Builds a safe Content-Disposition attachment header with ASCII fallback and RFC 5987 filename*. */
export function attachmentDisposition(name: string): string {
  const safeName = name.length > 0 ? name : "download";
  const fallback = safeName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  let encoded: string;
  try {
    encoded = encodeURIComponent(safeName);
  } catch {
    // Fallback for malformed lone UTF-16 surrogates.
    encoded = encodeURIComponent(fallback);
  }
  const rfc5987 = encoded.replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${rfc5987}`;
}

/** Where a forwarded files call goes: the path segments the route must carry, and the API path they make. */
interface FilesTarget {
  segments: readonly string[];
  upstream: (segments: Record<string, string>, sub: string) => string;
}

const SITE_FILES_TARGET: FilesTarget = {
  segments: ["orgId", "siteId"],
  upstream: (s, sub) => `v1/organizations/${s.orgId}/managed-sites/${s.siteId}/${sub}`,
};

/** The files of one volume of one application, for a server administrator (ADR-0045). */
const APP_FILES_TARGET: FilesTarget = {
  segments: ["stackId", "volumeKey"],
  upstream: (s, sub) => `v1/admin/app-stacks/${s.stackId}/volumes/${s.volumeKey}/${sub}`,
};

type FilesMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export const forwardSiteCall = (
  req: Request,
  context: SiteCtx,
  sub: string,
  method: FilesMethod,
  opts: ForwardSiteCallOptions,
): Promise<Response> => forwardFilesCall(SITE_FILES_TARGET, req, context, sub, method, opts);

/** The same call for the files of an application's volume: `sub` is `files`, `files/content` and so on. */
export const forwardAppFilesCall = (
  req: Request,
  context: SiteCtx,
  sub: string,
  method: FilesMethod,
  opts: ForwardSiteCallOptions,
): Promise<Response> => forwardFilesCall(APP_FILES_TARGET, req, context, sub, method, opts);

/** The API path of the content read of one file in an application's volume, from the already checked parts. */
export function appFileContentPath(
  stackId: string,
  volumeKey: string,
  filePath: string,
  offset: number,
  length: number,
): string {
  return `${APP_FILES_TARGET.upstream({ stackId, volumeKey }, "files/content")}?path=${encodeURIComponent(filePath)}&offset=${offset}&length=${length}`;
}

/** The query of a content read, checked the same way for a site and for an application volume. */
export function fileContentQuery(u: URLSearchParams): string | null {
  const path = u.get("path") ?? "";
  if (!isSafeFilePath(path, false)) return null;

  const rawOffset = u.get("offset");
  let offset = 0;
  if (rawOffset !== null) {
    if (!/^\d+$/.test(rawOffset)) return null;
    offset = Number(rawOffset);
    if (!Number.isSafeInteger(offset)) return null;
  }

  const rawLength = u.get("length");
  let length = FILE_CHUNK_BYTES;
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength)) return null;
    const parsed = Number(rawLength);
    if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
    length = Math.min(FILE_CHUNK_BYTES, parsed);
  }

  return `path=${encodeURIComponent(path)}&offset=${offset}&length=${length}`;
}

/** The body of a content write chunk, checked the same way for a site and for an application volume. */
export const fileContentWriteBody = (b: unknown): boolean =>
  isPlainObject(b) &&
  isSafeFilePath(b.path, false) &&
  typeof b.uploadId === "string" &&
  isValidPathSegment(b.uploadId) &&
  typeof b.offset === "number" &&
  Number.isSafeInteger(b.offset) &&
  b.offset >= 0 &&
  typeof b.dataBase64 === "string" &&
  b.dataBase64.length <= MAX_CHUNK_BASE64 &&
  typeof b.final === "boolean" &&
  typeof b.overwrite === "boolean";

/** The body of a move: two different paths, the target not inside the source. */
export const fileMoveBody = (b: unknown): boolean =>
  isPlainObject(b) &&
  isSafeFilePath(b.from, false) &&
  isSafeFilePath(b.to, false) &&
  b.from !== b.to &&
  !b.to.startsWith(`${b.from}/`);

async function forwardFilesCall(
  target: FilesTarget,
  req: Request,
  context: SiteCtx,
  sub: string,
  method: FilesMethod,
  opts: ForwardSiteCallOptions,
): Promise<Response> {
  const params = await context.params;
  const segments: Record<string, string> = {
    ...Object.fromEntries(target.segments.map((name) => [name, params[name] ?? ""])),
    ...params,
  };
  const segmentError = validatePathSegments(segments);
  if (segmentError) return segmentError;

  const session = await getSessionFromRequest(req);
  if (method === "GET") {
    if (!session) {
      return bffErrorResponse("UNAUTHENTICATED", "Sessione non autenticata o scaduta", 401);
    }
  } else {
    const guardError = validateCsrfAndOrigin(req, session);
    if (guardError) return guardError;
  }

  let body: unknown;
  if (method !== "GET") {
    const read = await readBoundedJsonBody(req);
    if (!read.ok) return read.response;
    body = read.body;

    const refused = opts.body ? bffBodyRefusal(opts.body(body)) : null;
    if (refused) return refused;
  }

  let querySuffix = "";
  if (opts.query) {
    let searchParams: URLSearchParams;
    try {
      searchParams = new URL(req.url).searchParams;
    } catch {
      return bffErrorResponse("VALIDATION_ERROR", "URL della richiesta non valido", 400);
    }
    const qs = opts.query(searchParams);
    if (qs === null) {
      return bffErrorResponse("VALIDATION_ERROR", "Parametri di ricerca non validi", 400);
    }
    if (qs.length > 0) {
      querySuffix = `?${qs}`;
    }
  }

  const rawIdempotencyKey = opts.idempotency
    ? req.headers.get("idempotency-key")?.trim()
    : undefined;
  const idempotencyKey = opts.idempotency
    ? rawIdempotencyKey && rawIdempotencyKey.length > 0
      ? rawIdempotencyKey
      : randomUUID()
    : undefined;

  const upstreamPath = `${target.upstream(segments, sub)}${querySuffix}`;
  const upstreamRes = await fetchUpstream(upstreamPath, {
    method,
    accessToken: session!.accessToken,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(body !== undefined ? { body } : {}),
    timeoutMs: opts.timeoutMs,
  });
  return bffUpstreamResponse(upstreamRes);
}
