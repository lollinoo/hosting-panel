import Link from "next/link";
import { redirect } from "next/navigation";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminOsPackages, fetchServerAdminUpdates } from "@/lib/server-api";
import { formatZonedDate } from "@/lib/admin-alerts";
import { restartWarning } from "@/lib/admin-restart";
import { JOB_FOLLOW_MS, canUpdatePanel, packageGroups } from "@/lib/admin-updates";
import { pageTitle } from "@/lib/page-title";
import { cn } from "@/lib/utils";
import { ConfirmAction } from "@/components/admin/confirm-action";
import { ConfirmRowCells } from "@/components/admin/confirm-row-cells";
import { SiteLogs } from "@/components/customer/site-logs";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { Facts } from "@/components/ui/facts";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { StatusPill } from "@/components/ui/status-pill";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Toolbar } from "@/components/ui/toolbar";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.updates.title);

const Refresh = ACTION_ICON.refresh;
const Download = ACTION_ICON.download;
const Logs = ACTION_ICON.logs;

/** Below `sm` a table keeps its name and its state; the owner joins at `sm`, the PHP version and the installed version at `md`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

/**
 * The classes of a panel's action, in its header or its toolbar, and its progress line: the line takes no room until it has a
 * sentence, sits under the button, and wraps at 24 rem, so a long sentence does not push the other buttons around.
 */
const HEADER_ACTION = "space-y-0 self-start max-w-sm [&>p:not(:empty)]:mt-1";

/** The head and the cell of a table's actions column: the head is for a screen reader only, the cell is as wide as the dots. */
const ACTIONS_COLUMN = "w-12 text-right";

/** The administrator's Updates page: the panel, its containers, the sites behind and the system's packages. */
export default async function AdminUpdatesPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, u, p] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminUpdates(), fetchServerAdminOsPackages()]);
  const t = m.admin.updates;
  const h = m.admin.health;
  const csrf = session.csrfToken;
  const time = (iso: string) => formatZonedDate(iso, m.common.dateLocale);
  const groups = p ? packageGroups(p) : null;
  // A table draws its actions column only when a row has a menu: a column of empty cells is a gap the table has to carry.
  const hasMenu = (c: NonNullable<typeof u>["components"][number]) => (c.expected !== false && c.imageCurrent === false) || !!c.runningOperationId;
  const componentsMenu = !!u && u.components.some(hasMenu);
  const sitesMenu = !!u && u.sites.some((s) => !s.stopped);
  const pkgTable = (rows: NonNullable<typeof groups>["main"]) => (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t.packages.colName}</TableHead>
          <TableHead className={FROM_SM}>{t.packages.colInstalled}</TableHead>
          <TableHead>{t.packages.colNew}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((x) => (
          <TableRow key={x.name}>
            <TableCell>
              {x.name}
              {x.origin === "security" ? <StatusPill tone="warn" className="ml-2">{t.packages.security}</StatusPill> : null}
            </TableCell>
            <TableCell className={cn("text-muted", FROM_SM)}>{x.installedVersion}</TableCell>
            <TableCell>{x.newVersion}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  const pkgFollow = (done: string) => ({ ms: JOB_FOLLOW_MS, running: t.packages.running, done, failed: t.packages.failed, unknown: t.packages.unknown });

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />

      {!u ? (
        <Alert variant="down" role="alert"><AlertDescription>{t.loadFailed}</AlertDescription></Alert>
      ) : (
        <>
          <Panel
            title={t.panel.title}
            actions={
              <>
                <ConfirmAction csrfToken={csrf} name="updates:check" url="/api/admin/updates/panel/check" label={t.panel.check}
                  icon={<Refresh aria-hidden />} size="default" className={HEADER_ACTION}
                  errors="updates" disabled={!!u.panel.running} />
                {/* A known end reloads the whole page at once, so done and failed keep the running sentence. */}
                {canUpdatePanel(u) || u.panel.running ? (
                  <ConfirmAction csrfToken={csrf} name="updates:panel" url="/api/admin/updates/panel/apply" label={t.panel.update}
                    icon={<Download aria-hidden />} size="default" className={HEADER_ACTION}
                    variant="default" errors="updates" runningOperationId={u.panel.running?.operationId ?? null}
                    dialog={{ title: format(t.panel.updateTitle, { latest: u.panel.check.latestVersion ?? "" }), body: t.panel.updateFacts, confirm: t.panel.confirm }}
                    follow={{ ms: JOB_FOLLOW_MS, reload: true, running: t.panel.running, done: t.panel.running, failed: t.panel.running, unknown: t.panel.unknown }} />
                ) : null}
              </>
            }
          >
            <Facts
              items={[
                { label: t.panel.factInstalled, value: u.panel.installedVersion ?? t.panel.noValue },
                { label: t.panel.factLatest, value: u.panel.check.latestVersion ?? t.panel.noValue, context: t.panel.states[u.panel.check.state] },
                { label: t.panel.factChecked, value: u.panel.check.checkedAt ? time(u.panel.check.checkedAt) : t.panel.never },
              ]}
            />
            <div className="space-y-3 border-t px-5 py-4">
              {u.panel.last ? (
                <p className="text-body text-foreground">
                  {format(t.panel.results[u.panel.last.result === "succeeded" ? "updated" : u.panel.last.result], { time: u.panel.last.endedAt ? time(u.panel.last.endedAt) : "" })}
                </p>
              ) : null}
              <SiteLogs url="/api/admin/logs/hp-panel-update?tail=50" admin journal heading={t.panel.linesTitle} />
            </div>
          </Panel>

          <Panel title={t.components.title} description={t.pins}>
            <p className="px-5 py-4 text-body text-muted">{t.pinsNewer}</p>
            <div className="border-t">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.components.colComponent}</TableHead>
                    <TableHead>{t.components.colState}</TableHead>
                    {componentsMenu ? <TableHead className={ACTIONS_COLUMN}><span className="sr-only">{h.colActions}</span></TableHead> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {u.components.map((c) => {
                    const name = h.components[c.component];
                    const state = c.expected === false ? <StatusPill tone="idle">{h.states.not_in_use}</StatusPill>
                      : c.imageCurrent === true ? <StatusPill tone="ok">{t.components.current}</StatusPill>
                      : c.imageCurrent === false ? <StatusPill tone="warn">{t.components.behind}</StatusPill>
                      : <StatusPill tone="idle">{t.components.unknown}</StatusPill>;
                    return (
                      <TableRow key={c.component}>
                        <TableCell>{name}</TableCell>
                        {hasMenu(c) ? (
                          <ConfirmRowCells state={state} menuLabel={format(t.actionsFor, { name })} label={t.components.apply} icon="apply"
                            csrfToken={csrf} name={`updates:component:${c.component}`} url={`/api/admin/updates/components/${c.component}/apply`}
                            errors="updates" runningOperationId={c.runningOperationId}
                            dialog={{ title: format(t.components.applyTitle, { name }), body: `${restartWarning(m, { kind: "part", component: c.component })} ${t.components.applyExtra}`, confirm: t.components.apply }}
                            follow={{ ms: JOB_FOLLOW_MS, running: t.components.running, done: format(t.components.done, { name }), failed: format(t.components.failed, { name }), unknown: format(t.components.unknown2, { name }) }} />
                        ) : (
                          <>
                            <TableCell>{state}</TableCell>
                            {componentsMenu ? <TableCell className={ACTIONS_COLUMN} /> : null}
                          </>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </Panel>

          <Panel title={t.sites.title} description={t.sites.intro}>
            {u.sites.length === 0 ? (
              <div className="p-4">
                <EmptyState title={t.sites.none} />
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.sites.colSite}</TableHead>
                    <TableHead className={FROM_SM}>{t.sites.colOwner}</TableHead>
                    <TableHead className={FROM_MD}>{t.sites.colPhp}</TableHead>
                    <TableHead>{t.sites.colState}</TableHead>
                    {sitesMenu ? <TableHead className={ACTIONS_COLUMN}><span className="sr-only">{h.colActions}</span></TableHead> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {u.sites.map((s) => {
                    const name = s.siteName;
                    return (
                      <TableRow key={s.siteId}>
                        <TableCell>{name}</TableCell>
                        <TableCell className={cn("text-muted", FROM_SM)}>{s.organizationName ?? h.unassigned}</TableCell>
                        <TableCell className={cn("text-muted", FROM_MD)}>{s.phpVersion}</TableCell>
                        {s.stopped ? (
                          <>
                            <TableCell>
                              <div className="flex flex-col items-start gap-1">
                                <StatusPill tone="idle">{t.sites.stoppedState}</StatusPill>
                                <p className="text-caption text-muted">{t.sites.stopped}</p>
                              </div>
                            </TableCell>
                            {sitesMenu ? <TableCell className={ACTIONS_COLUMN} /> : null}
                          </>
                        ) : (
                          <ConfirmRowCells state={<StatusPill tone="warn">{t.sites.behind}</StatusPill>} menuLabel={format(t.actionsFor, { name })} label={t.sites.update} icon="download"
                            csrfToken={csrf} name={`updates:site:${s.siteId}`} url={`/api/admin/sites/${s.siteId}/image-update`} errors="updates"
                            dialog={{ title: format(t.sites.updateTitle, { name }), body: format(t.sites.updateBody, { name, php: s.phpVersion }), confirm: t.sites.update }}
                            follow={{ ms: JOB_FOLLOW_MS, running: t.sites.running, done: format(t.sites.done, { name }), failed: format(t.sites.failed, { name }), unknown: format(t.sites.unknown, { name }) }} />
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
            {u.sites.length < u.sitesTotal ? (
              <p className="border-t px-5 py-3 text-caption text-muted">{format(t.sites.more, { count: u.sitesTotal - u.sites.length })}</p>
            ) : null}
          </Panel>
        </>
      )}

      <Panel
        title={t.packages.title}
        description={p && groups ? (p.packages.length ? format(t.packages.count, { count: p.packages.length, security: groups.security.length }) : t.packages.none) : undefined}
      >
        {!p || !groups ? (
          <div className="p-5">
            <Alert variant="warn" role="alert"><AlertDescription>{t.packages.unreadable}</AlertDescription></Alert>
          </div>
        ) : (
          <>
            {/* Three controls do not fit a panel's header (two at most), so they are the body's first line, the primary one last. */}
            <div className="space-y-3 p-5">
              <Toolbar>
                <ConfirmAction csrfToken={csrf} name="updates:os-refresh" url="/api/admin/os-packages/refresh" label={t.packages.check}
                  icon={<Refresh aria-hidden />} size="default" className={HEADER_ACTION} errors="updates"
                  disabled={p.running?.job === "os_upgrade"} runningOperationId={p.running?.job === "os_refresh" ? p.running.operationId : null}
                  follow={pkgFollow(t.packages.refreshDone)} />
                <Link href="/admin/logs?source=hp-os-upgrade" className={cn(buttonVariants({ variant: "outline" }), "self-start")}>
                  <Logs aria-hidden />
                  {t.packages.logLink}
                </Link>
                {(p.canUpgrade && groups.security.length !== 0) || p.running?.job === "os_upgrade" ? (
                  <ConfirmAction csrfToken={csrf} name="updates:os-upgrade" url="/api/admin/os-packages/upgrade" label={t.packages.install} variant="default"
                    icon={<Download aria-hidden />} size="default" className={HEADER_ACTION}
                    errors="updates" disabled={p.running?.job === "os_refresh"} runningOperationId={p.running?.job === "os_upgrade" ? p.running.operationId : null}
                    dialog={{ title: t.packages.installTitle, body: t.packages.installBody, confirm: t.packages.confirm }}
                    follow={pkgFollow(t.packages.installDone)} />
                ) : null}
              </Toolbar>
              <p className="text-body text-muted">{p.listsReadAt ? format(t.packages.listsAt, { time: time(p.listsReadAt) }) : t.packages.listsNever}</p>
              {p.rebootRequired ? <Alert variant="warn" role="alert"><AlertDescription>{t.packages.reboot}</AlertDescription></Alert> : null}
              {!p.canUpgrade ? <p className="text-body text-muted">{t.packages.cannotUpgrade}</p> : null}
            </div>
            {groups.main.length ? <div className="border-t">{pkgTable(groups.main)}</div> : null}
          </>
        )}
      </Panel>

      {groups && groups.other.length ? (
        <Panel title={t.packages.otherTitle} description={t.packages.otherIntro}>
          {pkgTable(groups.other)}
        </Panel>
      ) : null}
    </div>
  );
}
