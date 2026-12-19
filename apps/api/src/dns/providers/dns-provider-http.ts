import { sanitizePublicErrorMessage } from "../../common/control-plane.error.js";
import type { DnsProviderHttpOptions } from "./types.js";

export const ALLOWED_DNS_PROVIDER_ORIGINS = new Set<string>([
  "https://api.cloudflare.com",
  "https://dns.hetzner.com",
  "https://eu.api.ovh.com",
  "https://ca.api.ovh.com",
  "https://api.us.ovhcloud.com",
]);

export const DEFAULT_DNS_PROVIDER_TIMEOUT_MS = 15_000;
export const MAX_DNS_PROVIDER_RESPONSE_BYTES = 256 * 1024;

const MAX_ERROR_MESSAGE_LENGTH = 300;
const MIN_REDACT_SECRET_LENGTH = 4;
const DEFAULT_ERROR_MESSAGE = "DNS provider API request failed.";

/**
 * Validates that a DNS provider URL uses HTTPS, carries no embedded credentials,
 * and targets one of the allowlisted provider API origins.
 */
export function assertAllowedDnsProviderUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DNS provider URL is invalid.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("DNS provider URL must use HTTPS.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("DNS provider URL must not contain embedded credentials.");
  }
  if (!ALLOWED_DNS_PROVIDER_ORIGINS.has(parsed.origin)) {
    throw new Error("DNS provider URL origin is not allowlisted.");
  }

  return parsed;
}

/**
 * Redacts provider secrets (raw and URL-encoded forms), bearer tokens, PEM blocks, and host paths,
 * collapses control characters/whitespace, and truncates to 300 characters.
 */
export function sanitizeDnsProviderError(
  rawMessage: string,
  secretValues: readonly (string | undefined | null)[] = [],
): string {
  const candidates = new Set<string>();
  for (const secret of secretValues) {
    if (typeof secret !== "string") {
      continue;
    }
    if (secret.length >= MIN_REDACT_SECRET_LENGTH) {
      candidates.add(secret);
      const encoded = encodeURIComponent(secret);
      if (encoded.length >= MIN_REDACT_SECRET_LENGTH) {
        candidates.add(encoded);
      }
    }
  }

  // Replace longest values first so a shorter secret substring cannot leave fragments behind.
  const orderedCandidates = [...candidates].sort((left, right) => right.length - left.length);
  let sanitized = rawMessage;
  for (const candidate of orderedCandidates) {
    sanitized = sanitized.split(candidate).join("[REDACTED]");
  }

  sanitized = sanitizePublicErrorMessage(sanitized)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (sanitized.length === 0) {
    return DEFAULT_ERROR_MESSAGE;
  }
  if (sanitized.length > MAX_ERROR_MESSAGE_LENGTH) {
    return sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH);
  }
  return sanitized;
}

/**
 * Reads a response body as UTF-8 text while enforcing a strict upper byte limit.
 */
export async function readBoundedResponseText(
  res: Response,
  maxBytes = MAX_DNS_PROVIDER_RESPONSE_BYTES,
): Promise<string> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    const declaredBytes = Number.parseInt(contentLengthHeader.trim(), 10);
    if (declaredBytes > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(
        `DNS provider response exceeded maximum allowed size (${String(maxBytes)} bytes).`,
      );
    }
  }

  if (res.body === null) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(
        `DNS provider response exceeded maximum allowed size (${String(maxBytes)} bytes).`,
      );
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `DNS provider response exceeded maximum allowed size (${String(maxBytes)} bytes).`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

/**
 * Performs a strict HTTPS JSON request against an allowlisted DNS provider origin with redirect blocking,
 * timeout enforcement, bounded response reading, and secret-safe error reporting.
 */
export async function dnsProviderJsonRequest<T>(input: {
  readonly url: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly secretValues: readonly (string | undefined | null)[];
  readonly allowNotFound?: boolean;
  readonly options?: DnsProviderHttpOptions;
}): Promise<{ readonly status: number; readonly data: T; readonly rawText: string }> {
  const validatedUrl = assertAllowedDnsProviderUrl(input.url);
  const fetchFn = input.options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = input.options?.timeoutMs ?? DEFAULT_DNS_PROVIDER_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetchFn(validatedUrl.toString(), {
      method: input.method,
      headers: input.headers,
      body: input.body,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const rawDetail = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line preserve-caught-error -- intentionally drop raw cause so unsanitized provider secrets cannot leak
    throw new Error(
      sanitizeDnsProviderError(`DNS provider request failed: ${rawDetail}`, input.secretValues),
    );
  }

  let rawText: string;
  try {
    rawText = await readBoundedResponseText(res);
  } catch (err) {
    const rawDetail = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line preserve-caught-error -- intentionally drop raw cause so unsanitized provider secrets cannot leak
    throw new Error(sanitizeDnsProviderError(rawDetail, input.secretValues));
  }

  if (res.status === 404 && input.allowNotFound === true) {
    return {
      status: 404,
      data: null as T,
      rawText,
    };
  }

  if (!res.ok) {
    const trimmed = rawText.trim();
    const rawError =
      trimmed.length > 0
        ? `DNS provider API returned HTTP ${String(res.status)}: ${trimmed}`
        : `DNS provider API returned HTTP ${String(res.status)}.`;
    throw new Error(sanitizeDnsProviderError(rawError, input.secretValues));
  }

  if (rawText.trim().length === 0) {
    return {
      status: res.status,
      data: null as T,
      rawText,
    };
  }

  try {
    const data = JSON.parse(rawText) as T;
    return {
      status: res.status,
      data,
      rawText,
    };
  } catch {
    throw new Error(
      sanitizeDnsProviderError(
        `DNS provider API returned invalid JSON (HTTP ${String(res.status)}).`,
        input.secretValues,
      ),
    );
  }
}
