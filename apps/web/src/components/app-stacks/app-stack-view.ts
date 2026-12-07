import {
  APP_STACK_REASONS,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_STACK_SECRET_MIN_LENGTH,
  APP_STACK_STATUSES,
  type AppStackComponentHealth,
  type AppStackLinksDto,
  type AppStackStatus,
  type AppStackSummaryDto,
  type SiteSummaryDto,
} from "@hosting-panel/contracts";
import { errorMessage, format, type Locale, type Messages } from "@/i18n";
import type { Tone } from "@/components/ui/status-pill";

/**
 * Whether the application uses at least one database (ADR-0039): its links, read for the page already, list them. A
 * database lists the applications that use it, which is not the same, and a failed read says nothing, so neither counts.
 */
export function hasLinkedDatabases(links: AppStackLinksDto | null): boolean {
  return links !== null && links.role === "application" && links.links.length > 0;
}

export const APP_STACK_STATUS_TONE: Readonly<Record<AppStackStatus, Tone>> = {
  running: "ok",
  degraded: "warn",
  unknown: "warn",
  failed: "down",
  delete_failed: "down",
  queued: "busy",
  deploying: "busy",
  starting: "busy",
  stopping: "busy",
  updating: "busy",
  deleting: "busy",
  draft: "idle",
  stopped: "idle",
  deleted: "idle",
};

export const COMPONENT_HEALTH_TONE: Readonly<Record<AppStackComponentHealth, Tone>> = {
  healthy: "ok",
  starting: "busy",
  unhealthy: "down",
  missing: "down",
  stopped: "idle",
  unknown: "warn",
};

const isStatus = (s: string | undefined): s is AppStackStatus => (APP_STACK_STATUSES as readonly (string | undefined)[]).includes(s);

/**
 * A known reason has its own sentence, a status refusal names the status, then the application codes, then the generic
 * errors. A draft on a version no longer offered is told to start again. `status` is the one the page shows: a refusal
 * from another one (the stored status, which a crash does not change, or one reached since the page was read) never
 * names it.
 */
export function appStackRefusalText(m: Messages, code: string, reason?: string, status?: AppStackStatus): string {
  const { reasons, codes } = m.apps;
  if (reason === "STACK_TEMPLATE_UNPUBLISHED" && status === "draft") return reasons.draftUnpublished;
  if (reason === "value_too_long") return format(reasons.value_too_long, { max: APP_STACK_SECRET_ENV_LIMITS.secretBytes });
  if (reason === "value_too_short") return format(reasons.value_too_short, { min: APP_STACK_SECRET_MIN_LENGTH });
  if (reason !== undefined && Object.hasOwn(reasons, reason)) return (reasons as Record<string, string>)[reason]!;
  if (isStatus(reason) && status !== undefined && reason !== status) return reasons.notNow;
  if (isStatus(reason)) return format(reasons.status, { status: m.apps.status[reason] });
  if (Object.hasOwn(codes, code)) return (codes as Record<string, string>)[code]!;
  return errorMessage(m, code);
}

/** The code a refused setting is named by: the API gives every refused setting the reason STACK_PARAMETER_INVALID and names what is wrong first in its message, as "CODE: sentence". */
const SECRET_LIKE_MESSAGE = /^PARAM_VALUE_SECRET_LIKE: /;

/**
 * The sentence for one refused setting of an install: a key or a token typed into a text setting says to use the private
 * values (issue #456); any other refusal reads as appStackRefusalText reads it, by its reason.
 */
export function appStackSettingRefusalText(m: Messages, code: string, detail: { readonly reason?: string; readonly message?: string }): string {
  return detail.message !== undefined && SECRET_LIKE_MESSAGE.test(detail.message) ? m.apps.reasons.PARAM_VALUE_SECRET_LIKE : appStackRefusalText(m, code, detail.reason);
}

/**
 * A read the server refused because the session ended (401) or no longer allows it (403): the sentence of the code in the body,
 * or of the one the status means when there is none, so "sign in again" reaches the page. Any other answer is `null`: the
 * page keeps its own sentence for it.
 */
export function appStackReadRefusalText(m: Messages, status: number, body: unknown): string | null {
  if (status !== 401 && status !== 403) return null;
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return errorMessage(m, typeof code === "string" && code !== "" ? code : status === 401 ? "UNAUTHENTICATED" : "PERMISSION_DENIED");
}

/**
 * Whether an accepted answer is the earlier request's own again: the API knew the Idempotency-Key, queued nothing and says so
 * in the answer's `data` (`idempotentReplay`). Only the backup, the restore and the task run answer so (issue #460).
 */
export function wasReplay(answer: unknown): boolean {
  const data = (answer as { data?: unknown } | null | undefined)?.data;
  return typeof data === "object" && data !== null && (data as { idempotentReplay?: unknown }).idempotentReplay === true;
}

/** An install, upgrade or rollback: an address being removed holds it until the routes are refreshed or withdrawn, which a failed application needs a restart or a stop for, unlike a change of that address (issue #112). */
export function appStackChangeRefusalText(m: Messages, code: string, reason?: string, status?: AppStackStatus): string {
  return reason === "address_removing" ? m.apps.reasons.versionAddressRemoving : appStackRefusalText(m, code, reason, status);
}

/**
 * A refused restore: a backup made before the first-time setup of an application is not put back while an address is open
 * to all (issue #374). The sentence of the same reason on an address says how that address is added, which is not what a
 * restore asks of the customer: this one says to put a password on the addresses first. Any other refusal reads as usual.
 */
export function appStackRestoreRefusalText(m: Messages, code: string, reason?: string, status?: AppStackStatus): string {
  return reason === "protection_required" ? m.apps.backups.restoreNeedsPassword : appStackRefusalText(m, code, reason, status);
}

/** A refused private value: too long names a number of characters only for a value the application reads from its
 *  environment (`limit: "environment"`); for any other bound, or none named, the sentence names no number. */
export function appStackSecretRefusalText(m: Messages, sent: { readonly code: string; readonly reason?: string; readonly limit?: string }): string {
  if (sent.reason === "value_too_long" && sent.limit !== "environment") return m.apps.reasons.value_too_long_store;
  return appStackRefusalText(m, sent.code, sent.reason);
}

/**
 * Deployment `problem`: a STACK_* reason or an application code says why; any other value reads as a generic failure.
 * `kind` is the deployment's operation kind. A delete refused by the server for one of the four causes only the
 * administrator can look into has already withdrawn the web addresses and stopped the application, so it never reads "this
 * action was not done": it says the delete did not finish and that asking again completes it (#325, as the API tells it).
 * The deployment does not carry the step the delete failed at, and the sentence says "may", so the kind alone decides.
 */
export function appStackProblemText(m: Messages, problem: string | null, kind?: string): string | null {
  if (problem === null) return null;
  if (kind === "stack.delete" && Object.hasOwn(m.apps.history.deleteUnfinishedCause, problem)) {
    const cause = (m.apps.history.deleteUnfinishedCause as Record<string, string>)[problem]!;
    return format(m.apps.history.deleteUnfinished, { cause });
  }
  if ((APP_STACK_REASONS as readonly string[]).includes(problem)) return (m.apps.reasons as Record<string, string>)[problem]!;
  return Object.hasOwn(m.apps.codes, problem) ? (m.apps.codes as Record<string, string>)[problem]! : m.apps.history.problemGeneric;
}

/** Problem classes about the place the copies are kept: the sites' sentences name no site, so they are shared. */
export const APP_STACK_BACKUP_SHARED_PROBLEMS = [
  "unreachable",
  "tls_failed",
  "wrong_region",
  "auth_failed",
  "bucket_missing",
  "write_denied",
  "wrong_key",
  "key_file_missing",
  "local_target_unmounted",
  "local_target_readonly",
  "local_target_unsafe",
  "backup_copy_missing",
] as const;

/** Why a backup, a copy or a restore of an application failed: its own sentence, a shared one, or the generic one. Never the raw class. */
export function appStackBackupProblemText(m: Messages, problem: string | null): string {
  const own: Record<string, string> = m.apps.backups.problem;
  if (problem !== null && Object.hasOwn(own, problem)) return own[problem]!;
  const shared: Record<string, string> = m.site.backups.problem;
  if (problem !== null && (APP_STACK_BACKUP_SHARED_PROBLEMS as readonly string[]).includes(problem) && Object.hasOwn(shared, problem)) {
    return shared[problem]!;
  }
  return m.apps.backups.problem.other;
}

// The digits are rounded as they always were (two decimals for the processor, one for the memory); only the decimal
// separator follows the console's language, and no thousands separator is added (#340).
function formatNumber(value: number, locale: Locale): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2, useGrouping: false }).format(value);
}

export function formatCpu(cpuMilli: number, locale: Locale): string {
  return `${formatNumber(Number((cpuMilli / 1000).toFixed(2)), locale)} vCPU`;
}

const MIB = 1n << 20n;
const GIB = 1n << 30n;

export function formatMemory(memoryBytes: string, locale: Locale): string {
  const bytes = BigInt(memoryBytes);
  const [unit, label] = bytes >= GIB ? [GIB, "GiB"] : [MIB, "MiB"];
  return `${formatNumber(Number((bytes * 10n + unit / 2n) / unit) / 10, locale)} ${label}`;
}

export type AppKind = "site" | "stack";
export type AppEntry =
  | { kind: "site"; id: string; name: string; site: SiteSummaryDto }
  | { kind: "stack"; id: string; name: string; stack: AppStackSummaryDto };
/** What the top bar's switcher needs (serialisable: passed from a server layout to a client component). */
export type AppLink = { kind: AppKind; id: string; name: string; label: string | null };

/** The detail page of one application of either kind. */
export const appHref = (kind: AppKind, id: string): string => `${kind === "site" ? "/sites" : "/apps"}/${encodeURIComponent(id)}`;

/** Both kinds in one order: by name in the reader's language, then sites before stacks, then by id. */
export function appEntries(sites: readonly SiteSummaryDto[], stacks: readonly AppStackSummaryDto[], locale: Locale): AppEntry[] {
  const entries: AppEntry[] = [
    ...sites.map((site) => ({ kind: "site" as const, id: site.id, name: site.name, site })),
    ...stacks.map((stack) => ({ kind: "stack" as const, id: stack.id, name: stack.name, stack })),
  ];
  return entries.sort(
    (a, b) =>
      a.name.localeCompare(b.name, locale, { sensitivity: "base" }) ||
      (a.kind === b.kind ? 0 : a.kind === "site" ? -1 : 1) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** The kind a list names: «WordPress» for a WordPress site, the catalog entry's name for a stack, null for a site of no known type. */
export function appKindLabel(m: Messages, e: AppEntry): string | null {
  if (e.kind === "stack") return e.stack.templateName;
  return e.site.siteType === "wordpress" ? m.apps.list.wordpress : null;
}

export const appLinks = (m: Messages, entries: readonly AppEntry[]): AppLink[] =>
  entries.map((e) => ({ kind: e.kind, id: e.id, name: e.name, label: appKindLabel(m, e) }));
