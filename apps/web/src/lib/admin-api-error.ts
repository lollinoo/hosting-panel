import { redactSensitiveString } from "@hosting-panel/contracts";
import { errorMessage, type Messages } from "@/i18n";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";

export interface ApiErrorDetailItem {
  readonly field?: string;
  readonly reason?: string;
  readonly message?: string;
}

export interface ResolvedAdminApiError {
  readonly message: string;
  readonly detail: string | null;
  readonly code: string | null;
  readonly reason: string | null;
  readonly field: string | null;
  readonly fieldErrors: Readonly<Record<string, string>>;
}

interface ParsedApiError {
  readonly code: string | undefined;
  readonly message: string | undefined;
  readonly details: readonly ApiErrorDetailItem[];
}

const GENERIC_API_MESSAGES = new Set<string>([
  "request validation failed",
  "invalid request",
  "validation failed",
  "an unexpected internal error occurred",
  "internal server error",
  "dati della richiesta non validi",
]);

const DESCRIPTIVE_MESSAGE_CODES = new Set<string>([
  "VALIDATION_ERROR",
  "RESOURCE_LOCKED",
  "HOST_POLICY_DENIED",
  "HOST_JOB_FAILED",
  "ALREADY_EXISTS",
  "NOT_FOUND",
  "NOT_SUPPORTED",
  "QUOTA_EXCEEDED",
  "DOMAIN_CONFLICT",
  "DEDICATED_HOST_OCCUPIED",
  "SHARED_MODE_GATED",
  "NODE_TUNNEL_OFFLINE",
  "NODE_ENROLLMENT_INVALID",
  "NODE_ENROLLMENT_EXPIRED",
  "IDEMPOTENCY_CONFLICT",
  "OPERATION_INTERRUPTED",
  "HOST_AGENT_UNAVAILABLE",
  "DOCKER_ENGINE_UNAVAILABLE",
]);

const FORBIDDEN_FIELD_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseErrorEnvelope(payload: unknown): ParsedApiError | null {
  if (!isRecord(payload)) return null;
  const err = payload["error"];
  if (!isRecord(err)) return null;

  const rawCode = err["code"];
  const rawMessage = err["message"];
  const rawDetails = err["details"];

  const details: ApiErrorDetailItem[] = [];
  if (Array.isArray(rawDetails)) {
    for (const entry of rawDetails) {
      if (!isRecord(entry)) continue;
      const field = typeof entry["field"] === "string" ? entry["field"] : undefined;
      const reason = typeof entry["reason"] === "string" ? entry["reason"] : undefined;
      const message = typeof entry["message"] === "string" ? entry["message"] : undefined;
      details.push({
        ...(field !== undefined ? { field } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(message !== undefined ? { message } : {}),
      });
    }
  }

  return {
    code: typeof rawCode === "string" && rawCode.trim().length > 0 ? rawCode.trim() : undefined,
    message: typeof rawMessage === "string" ? rawMessage : undefined,
    details,
  };
}

function sanitizeMessage(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = redactSensitiveString(raw).replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeForCompare(text: string): string {
  return text.trim().replace(/\.+$/, "").toLowerCase();
}

function isGenericApiMessage(msg: string | null): boolean {
  if (!msg) return true;
  const normalized = normalizeForCompare(msg);
  return normalized.length === 0 || GENERIC_API_MESSAGES.has(normalized);
}

function lookupInCatalog(
  map: Readonly<Record<string, string>> | undefined,
  key: string,
): string | null {
  if (!map || !Object.hasOwn(map, key)) return null;
  const value = map[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Resolves an upstream or BFF error envelope into localized admin-facing copy, optional concrete
 * context, and per-field error messages without collapsing concrete API explanations into a generic
 * validation banner.
 */
export function resolveAdminApiError(
  m: Messages,
  payload: unknown,
  reasonMessages?: Readonly<Record<string, string>>,
): ResolvedAdminApiError {
  const err = parseErrorEnvelope(payload);
  if (!err) {
    return {
      message: m.errors.generic,
      detail: null,
      code: null,
      reason: null,
      field: null,
      fieldErrors: {},
    };
  }

  const firstDetailReason = err.details[0]?.reason?.trim() || undefined;
  const computedCode = refusalCode(err.code, firstDetailReason);
  const code = computedCode.length > 0 ? computedCode : null;

  if (code === CSRF_STALE_CODE) {
    return {
      message: errorMessage(m, CSRF_STALE_CODE),
      detail: null,
      code,
      reason: firstDetailReason ?? null,
      field: null,
      fieldErrors: {},
    };
  }

  const hostErrorsCatalog: Readonly<Record<string, string>> = m.admin.hosts.errors;
  const rootErrorsCatalog: Readonly<Record<string, string>> = m.errors;

  const lookupReason = (rawReason: string | undefined): string | null => {
    const key = typeof rawReason === "string" ? rawReason.trim() : "";
    if (!key) return null;
    const fromOverride = lookupInCatalog(reasonMessages, key);
    if (fromOverride) return fromOverride;
    const fromHosts = lookupInCatalog(hostErrorsCatalog, key);
    if (fromHosts) return fromHosts;
    if (key !== "generic") {
      const fromRoot = lookupInCatalog(rootErrorsCatalog, key);
      if (fromRoot) return fromRoot;
    }
    return null;
  };

  // Only codes on the explicit descriptive allowlist may surface raw upstream detail text.
  const allowRawDetails = code !== null && DESCRIPTIVE_MESSAGE_CODES.has(code);

  const fieldErrors: Record<string, string> = {};
  for (const item of err.details) {
    const fieldName = typeof item.field === "string" ? item.field.trim() : "";
    if (!fieldName || FORBIDDEN_FIELD_KEYS.has(fieldName) || Object.hasOwn(fieldErrors, fieldName)) {
      continue;
    }
    const localizedFieldReason = lookupReason(item.reason);
    if (localizedFieldReason) {
      fieldErrors[fieldName] = localizedFieldReason;
      continue;
    }
    if (allowRawDetails) {
      const sanitizedItemMessage = sanitizeMessage(item.message);
      if (sanitizedItemMessage && !isGenericApiMessage(sanitizedItemMessage)) {
        fieldErrors[fieldName] = sanitizedItemMessage;
      }
    }
  }

  // Prefer the earliest detail item whose reason maps to a localized sentence so a generic
  // earlier Zod code (e.g. "too_small") does not mask a specific domain reason later in details.
  const mappedReasonItem = err.details.find(
    (item) => typeof item.reason === "string" && lookupReason(item.reason) !== null,
  );
  const primaryReasonItem =
    mappedReasonItem ??
    err.details.find((item) => typeof item.reason === "string" && item.reason.trim().length > 0);
  const primaryReason = primaryReasonItem?.reason?.trim() ?? null;
  const primaryField =
    primaryReasonItem?.field?.trim() ||
    err.details.find((item) => typeof item.field === "string" && item.field.trim().length > 0)?.field?.trim() ||
    null;

  const primaryDetailSanitized = sanitizeMessage(primaryReasonItem?.message);
  const firstConcreteDetailMessage =
    err.details
      .map((item) => sanitizeMessage(item.message))
      .find((msg): msg is string => msg !== null && !isGenericApiMessage(msg)) ?? null;
  const concreteDetailMessage =
    primaryDetailSanitized && !isGenericApiMessage(primaryDetailSanitized)
      ? primaryDetailSanitized
      : firstConcreteDetailMessage;

  const topSanitized = sanitizeMessage(err.message);
  const concreteTopMessage = topSanitized && !isGenericApiMessage(topSanitized) ? topSanitized : null;

  const localizedPrimary = primaryReason ? lookupReason(primaryReason) : null;

  let message: string;
  let detail: string | null = null;

  if (localizedPrimary) {
    message = localizedPrimary;
    const candidateDetail = allowRawDetails ? (concreteDetailMessage ?? concreteTopMessage) : null;
    if (
      candidateDetail &&
      normalizeForCompare(candidateDetail) !== normalizeForCompare(localizedPrimary) &&
      !localizedPrimary.toLowerCase().includes(candidateDetail.toLowerCase())
    ) {
      detail = candidateDetail;
    }
  } else if (allowRawDetails && concreteDetailMessage) {
    message = concreteDetailMessage;
  } else if (allowRawDetails && concreteTopMessage) {
    message = concreteTopMessage;
  } else {
    message = code ? errorMessage(m, code) : m.errors.generic;
  }

  return {
    message,
    detail,
    code,
    reason: primaryReason,
    field: primaryField,
    fieldErrors,
  };
}

/** Formats a resolved admin API error into a single readable alert line when concrete context is present. */
export function formatAdminErrorText(resolved: ResolvedAdminApiError): string {
  return resolved.detail && !resolved.message.includes(resolved.detail)
    ? `${resolved.message} (${resolved.detail})`
    : resolved.message;
}

/** Returns true when a resolved admin error carries an error for any of the given field keys. */
export function hasFieldError(
  error: ResolvedAdminApiError | null,
  ...fields: string[]
): boolean {
  if (!error) return false;
  return fields.some((field) => Object.hasOwn(error.fieldErrors, field));
}
