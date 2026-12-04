import { SITE_CONTAINER_DOWN_GRACE_MS, effectiveComponentHealth, type AdminAlertDto, type AppStackStatus } from "@hosting-panel/contracts";
import {
  listAppStackCertificateRows,
  listAppStackComponentHealth,
  listAppStacksLeftStopped,
  listAppStacksWatchedForAvailability,
  type AppStackComponentHealthRow,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import { certificateAlertKind } from "../sites/certificate-alert-rule.js";
import { appStackDisplayStatuses } from "./app-stack-display-status.js";

/** What the alerts about the applications are, and the ones whose absence says nothing (`<kind>:<subject>`). */
export interface AppStackAlerts {
  readonly alerts: AdminAlertDto[];
  readonly unseen: string[];
}

/** An application being changed, or one whose parts the observer has not read lately, is neither down nor over. */
const NOT_READABLE: ReadonlySet<AppStackStatus> = new Set(["unknown", "queued", "deploying", "starting", "stopping", "updating"]);

/**
 * The alerts of the applications, from stored rows only (issue #356):
 * - `app_stack_down`: the status the customer sees (`appStackDisplayStatuses`) is `failed` or `degraded` for longer than the
 *   grace a site gets; or the application is stopped and the panel, not a person, left it so;
 * - `app_certificate_expiring` and `app_certificate_not_issued`: the rule of a site's addresses, over the addresses of
 *   applications that are not deleted.
 * A deleted application raises nothing.
 */
export async function readAppStackAlerts(db: DatabaseExecutor, now: Date): Promise<AppStackAlerts> {
  const alerts: AdminAlertDto[] = [];
  const unseen: string[] = [];
  const dueBefore = now.getTime() - SITE_CONTAINER_DOWN_GRACE_MS;

  const watched = await listAppStacksWatchedForAvailability(db);
  const shown = await appStackDisplayStatuses(db, watched, now);
  const trouble = watched.filter((stack) => ["failed", "degraded"].includes(shown.get(stack.id) ?? stack.status));
  const components = new Map<string, AppStackComponentHealthRow[]>();
  for (const row of await listAppStackComponentHealth(db, trouble.map((stack) => stack.id))) {
    components.set(row.stackId, [...(components.get(row.stackId) ?? []), row]);
  }
  for (const stack of watched) {
    const status = shown.get(stack.id) ?? stack.status;
    if (status !== "failed" && status !== "degraded") {
      if (NOT_READABLE.has(status)) unseen.push(`app_stack_down:${stack.id}`);
      continue;
    }
    // Since the first part stopped being healthy; a stored `failed`, or the routes not being published, has no part to ask:
    // the application's own last change of status.
    const unhealthy = (components.get(stack.id) ?? [])
      .filter((c) => effectiveComponentHealth(c.health, c.healthObservedAt, now) !== "healthy")
      .map((c) => c.changedAt.getTime());
    const since = new Date(stack.status !== "failed" && unhealthy.length > 0 ? Math.min(...unhealthy) : stack.updatedAt.getTime());
    if (since.getTime() > dueBefore) {
      // Not long enough yet, but an alert that is open is not over because a deployment or a change of status started the count again.
      unseen.push(`app_stack_down:${stack.id}`);
      continue;
    }
    alerts.push({
      kind: "app_stack_down",
      severity: status === "failed" ? "critical" : "warning",
      subject: stack.id,
      since: since.toISOString(),
      details: { stackId: stack.id, stackName: stack.name, organizationName: stack.organizationName, status },
    });
  }

  for (const left of await listAppStacksLeftStopped(db)) {
    alerts.push({
      kind: "app_stack_down",
      severity: "critical",
      subject: left.stackId,
      since: left.since.toISOString(),
      details: { stackId: left.stackId, stackName: left.stackName, organizationName: left.organizationName, status: "stopped" },
    });
  }

  for (const d of await listAppStackCertificateRows(db)) {
    const kind = certificateAlertKind(d, now.getTime());
    const app = { stackId: d.stackId, stackName: d.stackName, hostname: d.hostname, problem: d.certProblem };
    if (kind === "expiring") {
      alerts.push({
        kind: "app_certificate_expiring",
        severity: "warning",
        subject: `${d.stackId}:${d.hostname}`,
        since: null,
        details: { ...app, expiresAt: d.certExpiresAt?.toISOString() ?? null },
      });
    } else if (kind === "not_issued") {
      alerts.push({ kind: "app_certificate_not_issued", severity: "warning", subject: `${d.stackId}:${d.hostname}`, since: null, details: app });
    }
  }
  return { alerts, unseen };
}
