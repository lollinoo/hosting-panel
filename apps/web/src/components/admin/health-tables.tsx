"use client";

import { PANEL_CONTAINERS, type AdminHealthDto, type HealthState } from "@hosting-panel/contracts";
import { HOST_SERVICE_UNIT } from "@hosting-panel/contracts";
import { useRestart } from "@/components/admin/restart-dialog";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { formatZonedDate } from "@/lib/admin-alerts";
import { canOpenTerminal, canRestartPart } from "@/lib/admin-restart";

type Part = AdminHealthDto["components"][number];
type Service = NonNullable<AdminHealthDto["hostServices"]>[number];
type Site = AdminHealthDto["siteContainers"][number];

/** The tone of each panel part's health. Not in use is at rest; a part that could not be read is a warning, as for an application's components. */
const HEALTH_TONE: Readonly<Record<HealthState, Tone>> = {
  ok: "ok", degraded: "warn", down: "down", not_in_use: "idle", unknown: "warn",
};
const isContainer = (c: string) => (PANEL_CONTAINERS as readonly string[]).includes(c);

/**
 * The tone of a site's container, from what it should be and what it is. A container that runs as wanted is ok, and one that is
 * stopped or gone as wanted is at rest. One that should run and does not is down. One that runs when it should be stopped, or
 * that is restarting, crashed or not read, is a warning: something is off, but the site may still answer.
 */
export function siteTone(desired: Site["desired"], observed: Site["observed"]): Tone {
  switch (observed) {
    case "running": return desired === "running" ? "ok" : "warn";
    case "stopped":
    case "missing": return desired === "running" ? "down" : "idle";
    case "degraded":
    case "unknown": return "warn";
  }
}

// A date is written in the zone of the side that formats it, and a client component is formatted twice, by the server and by the
// browser, so a date cell says that its one text child may differ between the two (`suppressHydrationWarning`), as the support
// banner's time does. Keep the date the cell's only child.
// The columns that a phone does not have room for. Below `sm` a table keeps its name, one state and the menu; the dates and the
// figures come back at `sm`, the customer and the wishes at `md`.
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";
/** A date or a figure: on the right, in digits of one width, so they line up. */
const FIGURE = "text-right tabular-nums";
/** The menu's column: narrow, on the right, and the same in every table. */
const ACTIONS = "w-12 text-right";

/** The line under a state's pill that follows a restart: empty until there is something to say, and then 4 px below the pill. */
const STATUS_BELOW = "[&_p:not(:empty)]:mt-1";

function ActionsHead() {
  const t = useMessages().admin.health;
  return (
    <TableHead className={ACTIONS}>
      <span className="sr-only">{t.colActions}</span>
    </TableHead>
  );
}

export function PartRow({ part, csrfToken, showWhy }: { part: Part; csrfToken: string; showWhy: boolean }) {
  const m = useMessages();
  const t = m.admin.health;
  const name = t.components[part.component];
  const canRestart = canRestartPart(part);
  const restart = useRestart({ target: canRestart ? { kind: "part", component: part.component } : null, csrfToken });
  return (
    <TableRow>
      <TableCell className="font-medium">{name}</TableCell>
      <TableCell className={STATUS_BELOW}>
        <StatusPill tone={HEALTH_TONE[part.state]}>{t.states[part.state]}</StatusPill>
        {restart.status}
      </TableCell>
      {showWhy ? <TableCell className={FROM_MD}>{part.reason ? t.reasons[part.reason] : ""}</TableCell> : null}
      <TableCell suppressHydrationWarning className={`${FROM_SM} ${FIGURE}`}>{part.observedAt ? formatZonedDate(part.observedAt, m.common.dateLocale) : t.never}</TableCell>
      <TableCell className={ACTIONS}>
        {isContainer(part.component) ? (
          <RowActions label={format(t.actionsFor, { name })}>
            <RowActionsItem icon={ACTION_ICON.logs} href={`/admin/logs?source=${part.component}`}>
              {t.openLog}
            </RowActionsItem>
            {canRestart ? (
              <RowActionsItem icon={ACTION_ICON.restart} disabled={restart.busy} onSelect={restart.start}>
                {t.restart.button}
              </RowActionsItem>
            ) : null}
          </RowActions>
        ) : null}
        {restart.dialog}
      </TableCell>
    </TableRow>
  );
}

/** The panel's own parts. The reason shows only when some part has one: a column of blanks says nothing. */
export function PartsTable({ parts, csrfToken }: { parts: Part[]; csrfToken: string }) {
  const t = useMessages().admin.health;
  const showWhy = parts.some((p) => p.reason !== null);
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t.colPart}</TableHead>
          <TableHead>{t.colState}</TableHead>
          {showWhy ? <TableHead className={FROM_MD}>{t.colWhy}</TableHead> : null}
          <TableHead className={`${FROM_SM} text-right`}>{t.colSeen}</TableHead>
          <ActionsHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        {parts.map((p) => (
          <PartRow key={p.component} part={p} csrfToken={csrfToken} showWhy={showWhy} />
        ))}
      </TableBody>
    </Table>
  );
}

export function ServiceRow({ service, csrfToken }: { service: Service; csrfToken: string }) {
  const m = useMessages();
  const t = m.admin.health;
  const name = t.components[service.service];
  const restart = useRestart({ target: { kind: "service", service: service.service }, csrfToken });
  return (
    <TableRow>
      <TableCell className="font-medium">{name}</TableCell>
      <TableCell className={STATUS_BELOW}>
        <StatusPill tone={service.active ? "ok" : "down"}>
          {service.active ? t.services.running : format(t.services.stopped, { state: service.activeState })}
        </StatusPill>
        {restart.status}
      </TableCell>
      <TableCell suppressHydrationWarning className={`${FROM_SM} ${FIGURE}`}>{service.since ? formatZonedDate(service.since, m.common.dateLocale) : t.never}</TableCell>
      <TableCell className={`${FROM_SM} ${FIGURE}`}>{service.restarts}</TableCell>
      <TableCell className={ACTIONS}>
        <RowActions label={format(t.actionsFor, { name })}>
          <RowActionsItem icon={ACTION_ICON.logs} href={`/admin/logs?source=${HOST_SERVICE_UNIT[service.service]}`}>
            {t.openLog}
          </RowActionsItem>
          <RowActionsItem icon={ACTION_ICON.restart} disabled={restart.busy} onSelect={restart.start}>
            {t.restart.button}
          </RowActionsItem>
        </RowActions>
        {restart.dialog}
      </TableCell>
    </TableRow>
  );
}

/** The services of the server that the panel needs: systemd's own state of each. */
export function ServicesTable({ services, csrfToken }: { services: Service[]; csrfToken: string }) {
  const t = useMessages().admin.health;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t.colPart}</TableHead>
          <TableHead>{t.colState}</TableHead>
          <TableHead className={`${FROM_SM} text-right`}>{t.services.colSince}</TableHead>
          <TableHead className={`${FROM_SM} text-right`}>{t.colRestarts}</TableHead>
          <ActionsHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        {services.map((s) => (
          <ServiceRow key={s.service} service={s} csrfToken={csrfToken} />
        ))}
      </TableBody>
    </Table>
  );
}

export function SiteRow({
  site,
  csrfToken,
  showDrift,
  showRestarts,
}: {
  site: Site;
  csrfToken: string;
  showDrift: boolean;
  showRestarts: boolean;
}) {
  const m = useMessages();
  const t = m.admin.health;
  const restart = useRestart({ target: { kind: "site", siteId: site.siteId, siteName: site.siteName, desired: site.desired }, csrfToken });
  return (
    <TableRow>
      <TableCell className="font-medium">{site.siteName}</TableCell>
      <TableCell className={FROM_MD}>{site.organizationName ?? t.unassigned}</TableCell>
      <TableCell className={FROM_MD}>{t.wanted[site.desired]}</TableCell>
      <TableCell className={STATUS_BELOW}>
        <StatusPill tone={siteTone(site.desired, site.observed)}>{t.seen[site.observed]}</StatusPill>
        {/* Under the state and not in the date, so a phone, which has no date column, still reads that the state may be old. */}
        {site.stale ? <p className="mt-1 text-caption text-muted">{t.stale}</p> : null}
        {restart.status}
      </TableCell>
      {showDrift ? <TableCell className={FROM_MD}>{site.driftReason ? t.drift[site.driftReason] : t.noDrift}</TableCell> : null}
      {showRestarts ? <TableCell className={`${FROM_SM} ${FIGURE}`}>{site.restartCount ?? "—"}</TableCell> : null}
      <TableCell suppressHydrationWarning className={`${FROM_SM} ${FIGURE}`}>{site.observedAt ? formatZonedDate(site.observedAt, m.common.dateLocale) : t.never}</TableCell>
      <TableCell className={ACTIONS}>
        <RowActions label={format(t.actionsFor, { name: site.siteName })}>
          <RowActionsItem icon={ACTION_ICON.logs} href={`/admin/logs?source=site:${site.siteId}`}>
            {t.openLog}
          </RowActionsItem>
          {canOpenTerminal(site.observed) ? (
            <RowActionsItem icon={ACTION_ICON.terminal} href={`/admin/sites/${site.siteId}/terminal`}>
              {t.openTerminal}
            </RowActionsItem>
          ) : null}
          <RowActionsItem icon={ACTION_ICON.restart} disabled={restart.busy} onSelect={restart.start}>
            {t.restart.button}
          </RowActionsItem>
        </RowActions>
        {restart.dialog}
      </TableCell>
    </TableRow>
  );
}

/** The containers of the sites. The difference and the restart count show only when some site has one: a column of "None" and dashes says nothing. */
export function SitesTable({ sites, csrfToken }: { sites: Site[]; csrfToken: string }) {
  const t = useMessages().admin.health;
  const showDrift = sites.some((s) => s.driftReason !== null);
  const showRestarts = sites.some((s) => s.restartCount !== null);
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t.colSite}</TableHead>
          <TableHead className={FROM_MD}>{t.colOwner}</TableHead>
          <TableHead className={FROM_MD}>{t.colWanted}</TableHead>
          <TableHead>{t.colObserved}</TableHead>
          {showDrift ? <TableHead className={FROM_MD}>{t.colDrift}</TableHead> : null}
          {showRestarts ? <TableHead className={`${FROM_SM} text-right`}>{t.colRestarts}</TableHead> : null}
          <TableHead className={`${FROM_SM} text-right`}>{t.colSeen}</TableHead>
          <ActionsHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        {sites.map((s) => (
          <SiteRow key={s.siteId} site={s} csrfToken={csrfToken} showDrift={showDrift} showRestarts={showRestarts} />
        ))}
      </TableBody>
    </Table>
  );
}
