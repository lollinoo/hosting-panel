import {
  SITE_CONTAINER_DOWN_GRACE_MS,
  SITE_RESTART_QUIET_MS,
  effectiveComponentHealth,
  type AdminAlertDto,
  type AppStackStatus,
} from "@hosting-panel/contracts";
import {
  listAppStackCertificateRows,
  listAppStackComponentHealth,
  listAppStacksLeftStopped,
  listAppStacksWatchedForAvailability,
  listAppStacksWithOpenOperation,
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

/**
 * An application being changed (or stored `unknown` while an operation holds it), or one whose parts the observer has not
 * read lately, is neither down nor over.
 */
const NOT_READABLE: ReadonlySet<AppStackStatus> = new Set(["unknown", "queued", "deploying", "starting", "stopping", "updating"]);

/** Healthy now, but in trouble before and up for less than the quiet period: no reading since has ended the trouble. */
function isRecovering(c: AppStackComponentHealthRow, now: Date): boolean {
  return (
    c.unhealthySince !== null &&
    effectiveComponentHealth(c.health, c.healthObservedAt, now) === "healthy" &&
    c.changedAt.getTime() > now.getTime() - SITE_RESTART_QUIET_MS
  );
}

/**
 * The alerts of the applications, from stored rows only (issue #356):
 * - `app_stack_down`: the status the customer sees (`appStackDisplayStatuses`) is `failed` or `degraded` for longer than the
 *   grace a site gets, counted from the start of the trouble of its first part, which a part that flaps does not move
 *   (issue #361); a part that was in trouble counts as not healthy until it has been healthy for the quiet period of a
 *   site's container, so an alert that is open ends only then; or the application is stopped and the panel, not a person,
 *   left it so. An application stored `unknown` that no operation holds (what an action whose outcome could not be read
 *   leaves, until a person acts again) is judged by the health of its parts, as a stored `running` is, with the same
 *   five-minute rule for a reading that is old (issue #413); while an operation holds it, or when every part of it reads `stopped`
 *   (a stop whose outcome could not be read), it is neither down nor over;
 * - `app_certificate_expiring` and `app_certificate_not_issued`: the rule of a site's addresses, over the addresses of
 *   applications that are not deleted.
 * A deleted application raises nothing.
 */
export async function readAppStackAlerts(db: DatabaseExecutor, now: Date): Promise<AppStackAlerts> {
  const alerts: AdminAlertDto[] = [];
  const unseen: string[] = [];
  const dueBefore = now.getTime() - SITE_CONTAINER_DOWN_GRACE_MS;

  const watched = await listAppStacksWatchedForAvailability(db);
  const components = new Map<string, AppStackComponentHealthRow[]>();
  for (const row of await listAppStackComponentHealth(db, watched.map((stack) => stack.id))) {
    components.set(row.stackId, [...(components.get(row.stackId) ?? []), row]);
  }
  // A part that is healthy again, after trouble, for less than the quiet period: it is not over (issue #361).
  const recovering = new Map<string, Set<string>>();
  for (const [stackId, rows] of components) {
    const keys = rows.filter((c) => isRecovering(c, now)).map((c) => c.componentKey);
    if (keys.length > 0) recovering.set(stackId, new Set(keys));
  }
  // Stored `unknown` with no operation open: the observer keeps reading its parts and nothing else moves it out of `unknown`
  // but the next action of a person, so its parts say whether it is down (issue #413). The page keeps showing `unknown`.
  const unknown = watched.filter((stack) => stack.status === "unknown").map((stack) => stack.id);
  const held = new Set(await listAppStacksWithOpenOperation(db, unknown));
  // Not one whose every part reads `stopped`: that is how a stop ends (a part that crashes loops under its restart policy and
  // reads unhealthy, not stopped), and the panel cannot tell a stop that was asked from a start that never ran, so it says nothing.
  const allStopped = (id: string): boolean => {
    const parts = components.get(id) ?? [];
    return parts.length > 0 && parts.every((c) => c.health === "stopped");
  };
  const shown = await appStackDisplayStatuses(db, watched, now, recovering, new Set(unknown.filter((id) => !held.has(id) && !allStopped(id))));
  for (const stack of watched) {
    const status = shown.get(stack.id) ?? stack.status;
    if (status !== "failed" && status !== "degraded") {
      if (NOT_READABLE.has(status)) unseen.push(`app_stack_down:${stack.id}`);
      continue;
    }
    // Since the first part's trouble began (the recorder keeps it across a flap; a row without it is dated by its last
    // change of health); a stored `failed`, or the routes not being published, has no part to ask: the application's own
    // last change of status.
    const unhealthy = (components.get(stack.id) ?? [])
      .filter((c) => effectiveComponentHealth(c.health, c.healthObservedAt, now) !== "healthy" || isRecovering(c, now))
      .map((c) => (c.unhealthySince ?? c.changedAt).getTime());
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
