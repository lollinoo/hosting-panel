import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from "@nestjs/common";
import {
  APP_STACK_SECRET_VALUE_LIMITS,
  ERROR_CODES,
  ERROR_CODE_HTTP_STATUS,
  createErrorEnvelope,
  isIpcNonceRefusal,
  redactSensitiveString,
  type ErrorCode,
  type ErrorDetail,
} from "@hosting-panel/contracts";
import { HostAgentIpcClientError } from "@hosting-panel/host-agent";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import {
  ControlPlaneError,
  IPC_NONCE_REFUSED_MESSAGE,
  resolveRequestId,
  sanitizePublicErrorMessage,
} from "./control-plane.error.js";

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);
const DOCKER_ENGINE_UNAVAILABLE_MESSAGE = "The server could not do this right now. Try again in a few minutes.";
const HOST_AGENT_UNAVAILABLE_MESSAGE = "The host agent did not answer. Check Health, then try again.";

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  public catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    if (reply.sent || reply.raw.headersSent) {
      return;
    }

    const requestId = resolveRequestId(request);

    let code: ErrorCode = "INTERNAL_ERROR";
    let message = "An unexpected internal error occurred.";
    let retryable: boolean | undefined;
    let details: ErrorDetail[] = [];
    let retryAfterSeconds: number | undefined;

    if (exception instanceof ControlPlaneError) {
      code = exception.code;
      message = redactSensitiveString(exception.message);
      retryable = exception.retryable;
      details = exception.details.map((d) => ({
        ...(d.field ? { field: redactSensitiveString(d.field) } : {}),
        message: redactSensitiveString(d.message),
        ...(d.reason ? { reason: redactSensitiveString(d.reason) } : {}),
        // A closed value (APP_STACK_SECRET_VALUE_LIMITS): nothing to redact.
        ...(d.limit ? { limit: d.limit } : {}),
      }));
      if (exception.retryAfterMs !== undefined && exception.retryAfterMs > 0) {
        retryAfterSeconds = Math.max(1, Math.ceil(exception.retryAfterMs / 1_000));
      }
    } else if (
      exception !== null &&
      typeof exception === "object" &&
      "code" in exception &&
      typeof (exception as { code: unknown }).code === "string" &&
      ERROR_CODE_SET.has((exception as { code: string }).code)
    ) {
      const errWithCode = exception as { code: ErrorCode; message?: string; details?: unknown };
      code = errWithCode.code;
      message = sanitizePublicErrorMessage(errWithCode.message || `Error code: ${code}`);
      let overridden = false;
      if (code === "UNAUTHENTICATED") {
        // Only the API raises a session refusal, as a ControlPlaneError. This one is a daemon refusing the API's own
        // signature: the caller's session is fine, so the web must not read it as "sign in again".
        const fromHostAgent = exception instanceof HostAgentIpcClientError;
        code = fromHostAgent ? "HOST_AGENT_UNAVAILABLE" : "DOCKER_ENGINE_UNAVAILABLE";
        message = fromHostAgent ? HOST_AGENT_UNAVAILABLE_MESSAGE : DOCKER_ENGINE_UNAVAILABLE_MESSAGE;
        overridden = true;
      } else if (isIpcNonceRefusal(exception)) {
        // A daemon refused the API's own call for its nonce (a replay, or a full cache): it did nothing, and the
        // caller's idempotency key is not at fault.
        code = exception instanceof HostAgentIpcClientError ? "HOST_AGENT_UNAVAILABLE" : "DOCKER_ENGINE_UNAVAILABLE";
        message = IPC_NONCE_REFUSED_MESSAGE;
        retryable = true;
        overridden = true;
      }
      if (!overridden && Array.isArray(errWithCode.details)) {
        details = sanitizeErrorDetails(errWithCode.details);
      }
    } else if (exception instanceof ZodError) {
      code = "VALIDATION_ERROR";
      message = "Request validation failed.";
      retryable = false;
      details = exception.issues.map((issue) => {
        const customReason = (
          issue as { readonly params?: { readonly reason?: unknown } }
        ).params?.reason;
        const reason =
          typeof customReason === "string" && customReason.trim().length > 0
            ? redactSensitiveString(customReason.trim())
            : issue.code;
        return {
          ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
          message: redactSensitiveString(issue.message),
          reason,
        };
      });
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status === 401) {
        code = "UNAUTHENTICATED";
        message = "Authentication required.";
      } else if (status === 403) {
        code = "PERMISSION_DENIED";
        message = "Permission denied.";
      } else if (status === 404) {
        code = "NOT_FOUND";
        message = "Requested endpoint or resource was not found.";
      } else if (status === 413) {
        // Fastify refused a body over its limit (1 MiB; Nest hands it over as an HttpException). Fixed texts: the
        // request is never echoed.
        retryable = false;
        const requestPath = (request.raw?.url ?? request.url ?? "").split("?")[0] ?? "";
        if (requestPath.includes("/tls-certificates")) {
          code = "CERTIFICATE_UPLOAD_TOO_LARGE";
          message = "The certificate files are too large.";
          details = [{ field: "body", reason: "too_large", message }];
        } else {
          code = "VALIDATION_ERROR";
          message = "Request body is too large.";
        }
      } else if (status === 415) {
        // No error code maps to 415: the closest is VALIDATION_ERROR (400). Fixed text, the content type is not echoed.
        code = "VALIDATION_ERROR";
        message = "Unsupported content type. Send application/json.";
        retryable = false;
      } else if (status === 400 || status === 422) {
        code = "VALIDATION_ERROR";
        message = redactSensitiveString(exception.message || "Invalid request.");
      } else {
        code = "INTERNAL_ERROR";
        message = "An unexpected internal error occurred.";
      }
    } else if (
      exception !== null &&
      typeof exception === "object" &&
      "statusCode" in exception &&
      (exception as { readonly statusCode?: unknown }).statusCode === 400
    ) {
      // Fastify JSON body parser error
      code = "VALIDATION_ERROR";
      message = "Malformed request payload.";
      retryable = false;
    } else if (hasSqlState(exception, "22021")) {
      // Drizzle/PGlite rejects NUL bytes in UTF-8 text parameters with SQLSTATE 22021.
      const requestPath = (request.raw?.url ?? request.url ?? "").split("?")[0] ?? "";
      if (requestPath.includes("%00")) {
        code = "NOT_FOUND";
        message = "Requested organization or resource was not found.";
      } else {
        code = "VALIDATION_ERROR";
        message = "The request contains a character that is not allowed. Remove it and try again.";
      }
      retryable = false;
    }

    const statusCode = ERROR_CODE_HTTP_STATUS[code] ?? 500;
    const envelope = createErrorEnvelope({
      code,
      message,
      requestId,
      retryable,
      details,
    });

    reply.header("X-Request-ID", requestId);
    if (retryAfterSeconds !== undefined) {
      reply.header("Retry-After", String(retryAfterSeconds));
    }

    void reply.status(statusCode).send(envelope);
  }
}

// Sanitize and validate ErrorDetail entries attached to non-ControlPlaneError coded exceptions
// (e.g. repository validation errors or host-agent/executor IPC errors).
function sanitizeErrorDetails(rawDetails: readonly unknown[]): ErrorDetail[] {
  const sanitized: ErrorDetail[] = [];
  for (const entry of rawDetails) {
    if (entry === null || typeof entry !== "object") {
      continue;
    }
    const raw = entry as {
      readonly field?: unknown;
      readonly message?: unknown;
      readonly reason?: unknown;
      readonly limit?: unknown;
    };
    if (typeof raw.message !== "string") {
      continue;
    }
    const cleanMessage = sanitizePublicErrorMessage(raw.message).trim();
    if (!cleanMessage) {
      continue;
    }
    const cleanField =
      typeof raw.field === "string" ? redactSensitiveString(raw.field).trim() : "";
    const cleanReason =
      typeof raw.reason === "string" ? redactSensitiveString(raw.reason).trim() : "";
    const cleanLimit =
      typeof raw.limit === "string"
        ? APP_STACK_SECRET_VALUE_LIMITS.find((allowed) => allowed === raw.limit)
        : undefined;

    sanitized.push({
      ...(cleanField ? { field: cleanField } : {}),
      message: cleanMessage,
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(cleanLimit !== undefined ? { limit: cleanLimit } : {}),
    });
  }
  return sanitized;
}

// Walk nested causes (e.g. DrizzleQueryError -> pg/PGlite error) for a matching PostgreSQL SQLSTATE.
function hasSqlState(error: unknown, sqlState: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    if ("code" in current && (current as { readonly code?: unknown }).code === sqlState) {
      return true;
    }
    current = "cause" in current ? (current as { readonly cause?: unknown }).cause : null;
  }
  return false;
}
