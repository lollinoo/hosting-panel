import {
  SITE_DATABASE_SUFFIX_PATTERN,
  type SiteDatabaseCreatedDto,
  type SiteDatabasesDto,
  type SiteDatabaseUserCreatedDto,
} from "@hosting-panel/contracts";
import { errorMessage, type Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";

export const PHPMYADMIN_OPEN_TIMEOUT_MS = 130_000;

export type DatabaseKind = "database" | "user";

export type DatabaseRequestResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string };

export interface PhpMyAdminWindowHandle {
  opener: unknown;
  location: { href: string };
  close: () => void;
}

export function isValidDatabaseSuffix(raw: string): boolean {
  return SITE_DATABASE_SUFFIX_PATTERN.test(raw);
}

// Reloads the site's database state from the BFF and returns null if the reload fails.
export async function fetchSiteDatabasesState(basePath: string): Promise<SiteDatabasesDto | null> {
  const res = await requestJson<SiteDatabasesDto>(`${basePath}/databases`, {
    method: "GET",
    cache: "no-store",
  });
  return res.ok && res.data ? res.data : null;
}

// Reloads state after an unresolved error, falling back when the reload fails too.
export async function resolveDatabaseFailureText(
  m: Messages,
  status: number | undefined,
  code: string | undefined,
  refresh: () => Promise<boolean>,
  prefixText?: string
): Promise<string> {
  const baseText = code === "INTERNAL_ERROR" && status !== 500
    ? m.site.database.errors.DOCKER_ENGINE_UNAVAILABLE
    : databaseErrorText(m, code);
  const fullText = prefixText ? `${prefixText} ${baseText}` : baseText;
  if (code === "NODE_TUNNEL_OFFLINE" || (code === "INTERNAL_ERROR" && status === 500)) {
    if (prefixText) await refresh().catch(() => false);
    return fullText;
  }
  const needsRefresh = Boolean(prefixText) || (status !== undefined && isUnresolvedStatus(status));
  if (!needsRefresh) {
    return fullText;
  }
  if (await refresh()) {
    return fullText;
  }
  const fallback = m.site.database.errors.DOCKER_ENGINE_UNAVAILABLE;
  return prefixText ? `${prefixText} ${fallback}` : fallback;
}

export function databaseErrorText(m: Messages, code: string | undefined): string {
  if (!code) return m.errors.generic;
  if (code === "popupBlocked") return m.site.database.phpmyadmin.popupBlocked;
  if (code === "UNAUTHENTICATED") return m.site.files.errors.UNAUTHENTICATED;
  const known = m.site.database.errors as Record<string, string>;
  if (Object.hasOwn(known, code)) return known[code]!;
  return errorMessage(m, code);
}

export function toAddDatabaseNameError(m: Messages, _kind: DatabaseKind, code: string): string {
  return databaseErrorText(m, code);
}

export function diffDatabaseAccess(
  current: readonly string[],
  selected: readonly string[]
): { toGrant: string[]; toRevoke: string[] } {
  const currentSet = new Set(current);
  const selectedSet = new Set(selected);
  return {
    toGrant: selected.filter((db) => !currentSet.has(db)),
    toRevoke: current.filter((db) => !selectedSet.has(db)),
  };
}

function isUnresolvedStatus(status: number): boolean {
  return status === 0 || status === 404 || status === 502 || status === 503 || status === 504;
}

export async function requestJson<T>(url: string, init: RequestInit): Promise<DatabaseRequestResult<T>> {
  try {
    const res = await fetch(url, init);
    const parsed = (await res.json().catch(() => null)) as
      | { data?: T; error?: { code?: unknown; retryable?: boolean; details?: { reason?: string }[] } }
      | null;
    if (!res.ok) {
      const code =
        parsed?.error && typeof parsed.error.code === "string"
          ? refusalCode(parsed.error.code, parsed.error.details?.[0]?.reason)
          : res.status === 401
            ? "UNAUTHENTICATED"
            : "DOCKER_ENGINE_UNAVAILABLE";
      if (code === "INTERNAL_ERROR" && parsed?.error?.retryable) {
        return { ok: false, status: res.status, code: "DOCKER_ENGINE_UNAVAILABLE" };
      }
      return { ok: false, status: res.status, code };
    }
    return { ok: true, status: res.status, data: (parsed?.data ?? undefined) as T };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return { ok: false, status: 0, code: isAbort ? "OPERATION_AMBIGUOUS" : "CONNECTION_FAILED" };
  }
}

export async function postDatabaseName(
  basePath: string,
  kind: "database",
  suffix: string,
  csrfToken: string
): Promise<DatabaseRequestResult<SiteDatabaseCreatedDto>>;
export async function postDatabaseName(
  basePath: string,
  kind: "user",
  suffix: string,
  csrfToken: string
): Promise<DatabaseRequestResult<SiteDatabaseUserCreatedDto>>;
export async function postDatabaseName(
  basePath: string,
  kind: DatabaseKind,
  suffix: string,
  csrfToken: string
): Promise<DatabaseRequestResult<SiteDatabaseCreatedDto | SiteDatabaseUserCreatedDto>> {
  const segment = kind === "database" ? "databases" : "database-users";
  return requestJson(`${basePath}/${segment}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ name: suffix }),
  });
}

export async function setDatabaseAccess(
  basePath: string,
  userName: string,
  databaseName: string,
  granted: boolean,
  csrfToken: string
): Promise<DatabaseRequestResult<void>> {
  return requestJson<void>(
    `${basePath}/database-users/${encodeURIComponent(userName)}/grants/${encodeURIComponent(databaseName)}`,
    {
      method: granted ? "PUT" : "DELETE",
      headers: { "X-CSRF-Token": csrfToken },
    }
  );
}

export async function openPhpMyAdmin(
  basePath: string,
  csrfToken: string,
  win: PhpMyAdminWindowHandle | null
): Promise<{ ok: true } | { ok: false; code: string; status?: number }> {
  if (!win) {
    return { ok: false, code: "popupBlocked" };
  }
  // Cut window.opener before navigating to the signed-in session URL.
  win.opener = null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PHPMYADMIN_OPEN_TIMEOUT_MS);
  try {
    const res = await requestJson<{ url?: unknown }>(`${basePath}/databases/phpmyadmin`, {
      method: "POST",
      headers: { "X-CSRF-Token": csrfToken },
      signal: controller.signal,
    });
    if (!res.ok) {
      win.close();
      return { ok: false, status: res.status, code: res.code };
    }
    const url = typeof res.data?.url === "string" ? res.data.url : "";
    if (!url) {
      win.close();
      return { ok: false, status: res.status, code: "INTERNAL_ERROR" };
    }
    win.location.href = url;
    return { ok: true };
  } finally {
    clearTimeout(timer);
  }
}
