import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import {
  findForbiddenPublicDtoKeys,
  redactSensitiveString,
  redactSensitiveValue,
  type ErrorCode,
  type ErrorDetail,
  ERROR_CODE_HTTP_STATUS,
  isDefaultRetryableErrorCode,
} from "@hosting-panel/contracts";

export function bffJsonResponse(
  data: unknown,
  init?: ResponseInit
): NextResponse {
  let cleanData = data;
  const violations = findForbiddenPublicDtoKeys(cleanData);
  if (violations.length > 0) {
    cleanData = redactSensitiveValue(cleanData);
  }

  return NextResponse.json(cleanData, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, max-age=0",
      ...(init?.headers || {}),
    },
  });
}

export function bffErrorResponse(
  code: ErrorCode,
  message: string,
  statusOverride?: number,
  details: readonly ErrorDetail[] = [],
  requestId?: string
): NextResponse {
  const status = statusOverride ?? ERROR_CODE_HTTP_STATUS[code] ?? 500;
  const reqId = requestId || randomUUID();
  const retryable = isDefaultRetryableErrorCode(code);

  const errorEnvelope = {
    error: {
      code,
      message,
      requestId: reqId,
      retryable,
      details: [...details],
    },
  };

  return NextResponse.json(errorEnvelope, {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, max-age=0",
    },
  });
}

/** The part of a failed `safeParse` the refusal reads: the issues of the schema, as `ZodError` holds them. */
export interface BodyIssues {
  readonly issues: readonly {
    readonly path: readonly PropertyKey[];
    readonly message: string;
    readonly code: string;
    readonly params?: Readonly<Record<string, unknown>>;
  }[];
}

/**
 * What a `body:` check of the forwarding helpers answers: yes or no, or the result of a schema (`Schema.safeParse(b)`).
 * A schema that fails gives the refusal one detail per issue; a plain `false` gives it none.
 */
export type BodyCheck = boolean | { readonly success: true } | { readonly success: false; readonly error: BodyIssues };

/**
 * The refusal of a body the schema of the API would refuse: the same 400 for every route, with one detail per issue,
 * built as the API's error filter builds it (the path joined as `field`, the issue's message with secrets blanked, its
 * custom reason or code as `reason`), so a form that marks the field from the API's answer marks it from this one.
 */
export function bffInvalidBodyResponse(error: BodyIssues): NextResponse {
  return bffErrorResponse(
    "VALIDATION_ERROR",
    "Dati della richiesta non validi",
    400,
    error.issues.map((issue) => {
      const rawParamReason = issue.code === "custom" ? issue.params?.["reason"] : undefined;
      const reason =
        typeof rawParamReason === "string" && rawParamReason.trim().length > 0
          ? redactSensitiveString(rawParamReason.trim())
          : issue.code;
      return {
        ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
        message: redactSensitiveString(issue.message),
        reason,
      };
    }),
  );
}

/** The refusal for the answer of a `body:` check, or null when the body passes. */
export function bffBodyRefusal(check: BodyCheck): NextResponse | null {
  if (check === true) return null;
  if (check === false) return bffErrorResponse("VALIDATION_ERROR", "Dati della richiesta non validi", 400);
  return check.success ? null : bffInvalidBodyResponse(check.error);
}
