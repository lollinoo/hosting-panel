import { timingSafeEqual, createHash } from "node:crypto";
import { bffErrorResponse } from "./bff-response";
import { CSRF_STALE_REASON } from "./csrf-stale";
import type { SessionData } from "./session";
import type { NextResponse } from "next/server";

export const PATH_SEGMENT_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function isValidPathSegment(segment: string): boolean {
  return PATH_SEGMENT_REGEX.test(segment);
}

export function validatePathSegments(
  segments: Record<string, string>
): NextResponse | null {
  for (const [key, value] of Object.entries(segments)) {
    if (!isValidPathSegment(value)) {
      return bffErrorResponse(
        "VALIDATION_ERROR",
        `Parametro di percorso '${key}' non valido`,
        400,
        [{ field: key, message: "Deve corrispondere a /^[a-zA-Z0-9_-]{1,128}$/" }]
      );
    }
  }
  return null;
}

export function timingSafeCompare(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

/**
 * The Origin must be the panel's own. A missing one passes unless `required`: the session routes
 * check the CSRF token next, while a route without a session (sign-in, sign-out, password reset) has
 * nothing else, and the panel's own fetch always sends Origin on a POST.
 */
export function validateOrigin(
  req: Request,
  opts?: { required?: boolean }
): NextResponse | null {
  const origin = req.headers.get("origin");
  if (!origin) {
    return opts?.required
      ? bffErrorResponse("PERMISSION_DENIED", "Intestazione Origin mancante", 403)
      : null;
  }

  let reqOrigin: string;
  try {
    reqOrigin = new URL(req.url).origin;
  } catch {
    // Invalid request URL
    return bffErrorResponse(
      "PERMISSION_DENIED",
      "URL richiesta non valido",
      403
    );
  }

  if (origin.toLowerCase() !== reqOrigin.toLowerCase()) {
    // Also allow forwarded host if behind proxy
    const forwardedHost = req.headers.get("x-forwarded-host");
    const host = req.headers.get("host");
    // An Origin that is no URL ("null" from a sandboxed frame) gives undefined, which matches no header.
    const originUrl = URL.parse(origin);
    // The scheme is the request's own (Next reads it from X-Forwarded-Proto): a page served over plain http is not the panel's.
    if (
      originUrl?.protocol !== new URL(req.url).protocol ||
      (originUrl.host !== host && originUrl.host !== forwardedHost)
    ) {
      return bffErrorResponse(
        "PERMISSION_DENIED",
        "Origine della richiesta non consentita",
        403
      );
    }
  }
  return null;
}

export function validateCsrfAndOrigin(
  req: Request,
  session: SessionData | null
): NextResponse | null {
  if (!session) {
    return bffErrorResponse(
      "UNAUTHENTICATED",
      "Sessione non autenticata o scaduta",
      401
    );
  }

  // 1. Validate Origin header
  const originError = validateOrigin(req);
  if (originError) return originError;

  // 2. Validate X-CSRF-Token
  const csrfHeader = req.headers.get("x-csrf-token");
  if (!csrfHeader) {
    return bffErrorResponse(
      "PERMISSION_DENIED",
      "Intestazione X-CSRF-Token mancante",
      403
    );
  }

  if (!timingSafeCompare(csrfHeader, session.csrfToken)) {
    // A page keeps the token it was rendered with: after a new sign-in it is the session's no more. Only a
    // caller that has passed the session and the origin checks gets to know the token is the stale one.
    const message = "Token CSRF non valido o non corrispondente";
    return bffErrorResponse("PERMISSION_DENIED", message, 403, [
      { field: "X-CSRF-Token", message, reason: CSRF_STALE_REASON },
    ]);
  }

  return null;
}
