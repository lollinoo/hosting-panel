"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  APP_ROUTE_USERNAME_PATTERN,
  CERT_PROBLEMS,
  MAX_APP_STACK_DOMAINS,
  appRoutePasswordProblem,
  type AddAppStackDomainInput,
  type AppStackDetailDto,
  type AppStackDomainDto,
  type AppStackStatus,
  type UpdateAppStackDomainInput,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, Tag } from "@/components/ui/badge";
import type { Tone } from "@/components/ui/status-pill";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { AppStackDomainOptions } from "./app-stack-domain-options";
import { appStackRefusalText } from "./app-stack-view";
import { RoutePasswordSuggest, clearRoutePasswordField } from "./route-password-suggest";

/** The tone of an address: waiting for the panel to set it up is work in progress. */
export const DOMAIN_STATUS_TONE: Readonly<Record<AppStackDomainDto["status"], Tone>> = { pending: "busy", active: "ok", failed: "down" };
/** The tone of its certificate: none yet is at rest, one being requested is work in progress. */
export const CERTIFICATE_STATUS_TONE: Readonly<Record<AppStackDomainDto["certificateStatus"], Tone>> = {
  none: "idle",
  requested: "busy",
  active: "ok",
  failed: "down",
};

/** An address that answers to everyone: not on its way out, not a redirect, no password. The API's rule reads the same rows (#51). */
const opensToAll = (d: AppStackDomainDto) => !d.removing && d.redirectToDomainId === null && d.protection === null;
/** The user name offered for the password of a first address; the customer can change it. */
const SETUP_USERNAME = "setup";
const ADDRESS_POLL_MS = 8_000;
const ADDRESS_POLL_LIMIT_MS = 12 * 60_000;

/**
 * Web addresses: adding, removing and changing the options are synchronous, the answer is the whole list. `pending`
 * (ADR-0037): what is saved is not yet what the published routes hold, so no option is shown as active on its own. An
 * address being removed (issue #112) stays listed, with no button, until it stops answering; it takes no place in the limit.
 */
export function AppStackDomains({
  orgId,
  stackId,
  csrfToken,
  initial,
  ingress,
  pathTargets,
  pending,
  canUpdate,
  firstRunInBrowser = false,
  readsAddress = false,
  watchCertificates = false,
  httpAddresses = [],
  status,
}: {
  orgId: string;
  stackId: string;
  csrfToken: string;
  initial: AppStackDomainDto[] | null;
  ingress: AppStackDetailDto["ingress"];
  pathTargets: AppStackDetailDto["pathTargets"];
  pending: boolean;
  watchCertificates?: boolean;
  httpAddresses?: AppStackDetailDto["httpAddresses"];
  /** The caller holds `app.update` on this application (`can.update` of its detail): without it the list is read and no address is added, changed or removed. */
  canUpdate: boolean;
  /**
   * The application opens its first-time setup in the browser to whoever arrives first (the built-in WordPress, #51,
   * ADR-0036 §8.11): until one of its addresses is open to everyone, a new address is added behind a password.
   */
  firstRunInBrowser?: boolean;
  /**
   * The template reads the application's own address (`readsAddress` of its detail, ADR-0036 §8.13): the list shows which
   * address is the main one, offers to choose it, and says where a change of it restarts the application.
   */
  readsAddress?: boolean;
  /**
   * The status the page shows. A stopped application that reads its address does not take a change of the main one (its
   * start reads the new value, and the API refuses until then, #380), so the page offers none and says to start it first.
   */
  status?: AppStackStatus;
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const t = m.apps.domains;
  const locale = useLocale();
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  // The password is read from its field when «Add» is pressed and never held in the page's state.
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const [rows, setRows] = useState<AppStackDomainDto[]>(initial ?? []);
  const [hostname, setHostname] = useState("");
  const [target, setTarget] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [protect, setProtect] = useState(false);
  const [username, setUsername] = useState(SETUP_USERNAME);
  // Counts the addresses added: the suggestion starts over with each one.
  const [suggestions, setSuggestions] = useState(0);
  // The field of the add form that the shown refusal is about, so that a screen reader reads it on that field.
  const [invalid, setInvalid] = useState<"username" | "password" | null>(null);
  // The address whose choice as the main one waits for its confirmation (it restarts the application).
  const [making, setMaking] = useState<string | null>(null);
  // router.refresh() keeps client state: take the fresh server rows.
  useEffect(() => {
    if (initial) setRows(initial);
  }, [initial]);
  const base = `${visitPath}/api/bff/orgs/${orgId}/app-stacks/${stackId}/domains`;
  const following = watchCertificates && rows.some((row) =>
    !row.removing &&
    (row.status === "pending" || (row.status === "active" && (row.certificateStatus === "none" || row.certificateStatus === "requested"))),
  );
  // The rows on screen, for the poll to compare its read with: it does not run again when they change.
  const shown = useRef(rows);
  shown.current = rows;
  // The page's latest word on its routes, which the poll reads on each tick: while they are being applied the page's own
  // parts (the options badge, the HTTP notice) wait for the end of that, which changes no address.
  const routesPending = useRef(pending);
  routesPending.current = pending;
  // The poll reads the list from the browser (#399): rendering the whole page every few seconds could end in its load
  // error card, which does not refresh and ends the poll. A failed read changes nothing and the next tick reads again;
  // the page is rendered again when an address or a certificate changed state, and after each read while its routes are
  // being applied (that end changes no address), for the parts of it that follow.
  useEffect(() => {
    if (!following || busy) return;
    const startedAt = Date.now();
    let reading = false;
    let ended = false;
    async function read() {
      reading = true;
      try {
        const res = await fetch(base, { cache: "no-store" });
        const body = await res.json().catch(() => null);
        if (ended || !res.ok || !Array.isArray(body?.data)) return;
        const next = body.data as AppStackDomainDto[];
        const before = shown.current;
        const changed =
          next.length !== before.length ||
          next.some((d) => {
            const was = before.find((x) => x.id === d.id);
            return !was || was.status !== d.status || was.certificateStatus !== d.certificateStatus;
          });
        shown.current = next;
        setRows(next);
        if (changed || routesPending.current) router.refresh();
      } catch {
        // The next tick reads again; what is on screen stays.
      } finally {
        reading = false;
      }
    }
    const timer = setInterval(() => {
      if (Date.now() - startedAt >= ADDRESS_POLL_LIMIT_MS) clearInterval(timer);
      else if (!reading) void read();
    }, ADDRESS_POLL_MS);
    return () => {
      ended = true;
      clearInterval(timer);
    };
  }, [following, busy, router, base]);

  const confirming = rows.find((d) => d.id === removing);
  const edited = rows.find((d) => d.id === editing);
  const choosing = rows.find((d) => d.id === making);
  // The address added now becomes the main one when there is none: the application then restarts with it.
  const firstMain = readsAddress && !rows.some((d) => d.isPrimary && !d.removing);
  // Where the main address cannot be changed now: no button for it, and the way out is told once (#380). Another address is not the main one, and is added and removed as always.
  const startFirst = canUpdate && readsAddress && status === "stopped";
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  const targetText = (componentKey: string, port: number) => format(m.apps.wizard.target, { component: componentKey, port });
  // Behind a password until an address is open to everyone: the box is checked and stays so, as the API would refuse otherwise.
  const mustProtect = firstRunInBrowser && !rows.some(opensToAll);
  const protecting = mustProtect || (firstRunInBrowser && protect);
  // The site is closed to visitors while every address is behind its password: whoever can open the options is told how to end it.
  const closed = mustProtect && canUpdate && rows.some((d) => !d.removing && d.protection !== null);

  if (initial === null && rows.length === 0) return <Panel title={m.apps.detail.section.domains}><p className="px-5 py-4 text-body text-muted">{m.apps.detail.sectionError}</p></Panel>;

  /** The answer of the API, or null when it refused (the refusal is shown). */
  async function send(
    name: string, method: string, url: string, body: object, uncertain?: string, mainChange = false,
  ): Promise<{ data?: unknown; applies?: unknown } | null> {
    setBusy(true);
    setError(null);
    setInvalid(null);
    setNotice(null);
    const sent = await keyedSend(keys.current, csrfToken, name, method, url, body);
    setBusy(false);
    if (!sent.ok) {
      // The web tier gave up (a timeout or a lost connection): the change may be stored and the server goes on with it, so
      // the list shows where it stands. The words are the links', which fit a list of addresses as well.
      const gaveUp = sent.code === "INTERNAL_ERROR" || sent.code === "OPERATION_AMBIGUOUS";
      if (gaveUp) router.refresh();
      // The plan's sentence for this reason speaks of applications and resources: here the limit is of addresses, and fixed.
      setError(
        gaveUp || (sent.code === "" && uncertain !== undefined)
          ? uncertain ?? m.apps.links.stillApplying
          : sent.reason === "STACK_QUOTA_EXCEEDED"
            ? format(t.limitReached, { max: MAX_APP_STACK_DOMAINS })
            : mainChange && sent.reason === "stopped"
              ? t.primary.startFirst
              : appStackRefusalText(m, sent.code, sent.reason, status),
      );
      return null;
    }
    const answer = (sent.data ?? {}) as { data?: unknown; applies?: unknown };
    if (Array.isArray(answer.data)) setRows(answer.data as AppStackDomainDto[]);
    router.refresh();
    return answer;
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const to = ingress[target];
    const h = hostname.trim().toLowerCase();
    if (busy || !to || !h) return;
    // A new address starts with compression on (ADR-0037 R4); «Opzioni» turns it off.
    const body: AddAppStackDomainInput = { hostname: h, componentKey: to.componentKey, port: to.port, compression: true };
    if (protecting) {
      // The same rules as the options form and the API, checked here because a refused body does not say which field is wrong.
      const user = username.trim();
      const password = passwordRef.current?.value ?? "";
      const why = password === "" ? null : appRoutePasswordProblem(password, user);
      const badUser = !APP_ROUTE_USERNAME_PATTERN.test(user);
      const problem = badUser
        ? t.options.problems.username
        : password === ""
          ? t.options.problems.passwordRequired
          : why === "length"
            ? t.options.problems.password
            : why === "weak"
              ? t.options.problems.weakPassword
              : null;
      if (problem !== null) {
        setError(problem);
        setInvalid(badUser ? "username" : "password");
        return;
      }
      body.protection = { username: user, password };
    }
    if (await send("add", "POST", base, body, undefined, firstMain)) {
      setHostname("");
      // A refusal keeps the password typed; only an address that was added empties the field, hides it again and
      // starts the suggestion over.
      clearRoutePasswordField(passwordRef.current);
      setSuggestions(suggestions + 1);
    }
  }

  function open(id: string) {
    setError(null);
    setInvalid(null);
    setNotice(null);
    setEditing(id);
  }

  // A refusal stays in the dialog, with what was typed (the password field too); success closes it.
  async function saveOptions(id: string, body: UpdateAppStackDomainInput) {
    if (busy) return;
    const answer = await send(`options:${id}`, "PATCH", `${base}/${id}`, body);
    if (answer) {
      setEditing(null);
      // Nothing of the application is published: the options take effect when it starts.
      setNotice(answer.applies === "at_start" ? t.options.savedAtStart : t.options.saved);
    }
  }

  // The options as they are, so that choosing the main address changes nothing else; the password stays as stored.
  async function makeMain(d: AppStackDomainDto) {
    if (busy) return;
    const body: UpdateAppStackDomainInput = {
      redirectToDomainId: null,
      compression: d.compression,
      protection: d.protection === null ? null : { username: d.protection.username },
      pathRoutes: d.pathRoutes,
      primary: true,
    };
    const answer = await send(`primary:${d.id}`, "PATCH", `${base}/${d.id}`, body, undefined, true);
    setMaking(null);
    if (answer) setNotice(format(t.primary.saved, { hostname: d.hostname }));
  }

  function certificateFailure(problem: string | null): string {
    const reason = CERT_PROBLEMS.find((entry) => entry === problem) ?? "other";
    if (reason === "caa_blocked") return m.site.domains.hint.caa_blocked;
    if (reason === "not_pointing") return t.certificateDnsHint;
    return m.site.domains.hintNoTime[reason];
  }

  async function check(id: string) {
    if (busy) return;
    await send(`check:${id}`, "POST", `${base}/${id}/check`, {}, t.checkFailed);
  }

  async function remove(id: string) {
    if (busy) return;
    await send(`remove:${id}`, "DELETE", `${base}/${id}`, {}, undefined, readsAddress && rows.find((d) => d.id === id)?.isPrimary === true);
    setRemoving(null);
  }

  const title = m.apps.detail.section.domains;
  const visible = rows.length > 0;
  const External = ACTION_ICON.external;
  return (
    <Panel title={title}>
      <div className="space-y-3 border-b px-5 py-4">
      {canUpdate && ingress.length > 0 && !(startFirst && firstMain) && rows.filter((d) => !d.removing).length < MAX_APP_STACK_DOMAINS && (
        <form onSubmit={add} className="space-y-3">
          <FieldRow columns={ingress.length > 1 ? "minmax(0,1fr) minmax(0,14rem) auto" : "minmax(0,1fr) auto"}>
            <FieldRowField label={m.apps.list.col.address} htmlFor="app-domain-hostname">
              <Input
                id="app-domain-hostname"
                value={hostname}
                onChange={(e) => setHostname(e.target.value)}
                inputMode="url"
                autoComplete="off"
                readOnly={busy}
                aria-describedby={firstMain ? "app-domain-hint app-domain-first-main" : "app-domain-hint"}
              />
            </FieldRowField>
            {ingress.length > 1 && (
              <FieldRowField label={m.apps.wizard.targetLabel} htmlFor="app-domain-target">
                <NativeSelect id="app-domain-target" value={target} onChange={(e) => setTarget(Number(e.target.value))}>
                  {ingress.map((to, i) => (
                    <option key={i} value={i}>
                      {targetText(to.componentKey, to.port)}
                    </option>
                  ))}
                </NativeSelect>
              </FieldRowField>
            )}
            <FieldRowActions>
              <Button type="submit" disabled={busy || hostname.trim() === ""}>
                {t.add}
              </Button>
            </FieldRowActions>
          </FieldRow>
          {firstRunInBrowser && (
            <div className="space-y-2 rounded-md border p-3">
              <div className="flex items-center gap-2">
                <input
                  id="app-domain-add-protect"
                  type="checkbox"
                  checked={protecting}
                  onChange={(e) => setProtect(e.target.checked)}
                  disabled={busy || mustProtect}
                  aria-describedby="app-domain-add-protect-note"
                />
                <Label htmlFor="app-domain-add-protect">{t.options.protect}</Label>
              </div>
              <p id="app-domain-add-protect-note" className="text-body text-muted">
                {mustProtect ? t.firstRun.why : t.options.protectHint}
              </p>
              {protecting && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="app-domain-add-username">{t.options.username}</Label>
                    <Input
                      id="app-domain-add-username"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={32}
                      readOnly={busy}
                      aria-invalid={invalid === "username" || undefined}
                      aria-describedby={invalid === "username" ? "app-domain-add-problem" : undefined}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="app-domain-add-password">{t.options.password}</Label>
                    <Input
                      id="app-domain-add-password"
                      ref={passwordRef}
                      type="password"
                      autoComplete="new-password"
                      spellCheck={false}
                      maxLength={128}
                      readOnly={busy}
                      aria-invalid={invalid === "password" || undefined}
                      aria-describedby={`app-domain-add-password-note${invalid === "password" ? " app-domain-add-problem" : ""}`}
                    />
                    <p id="app-domain-add-password-note" className="text-body text-muted">
                      {t.options.passwordNew}
                    </p>
                    <RoutePasswordSuggest
                      key={suggestions}
                      id="app-domain-add-password"
                      fieldRef={passwordRef}
                      busy={busy}
                      onSuggest={() => {
                        setError(null);
                        setInvalid(null);
                      }}
                    />
                  </div>
                  <p role="status" className="text-body font-medium sm:col-span-2">
                    {t.options.insecure}
                  </p>
                </div>
              )}
            </div>
          )}
        </form>
      )}
      {closed && (
        <p role="status" className="text-body font-medium">
          {format(t.firstRun.afterSetup, { options: t.options.open, protect: t.options.protect })}
        </p>
      )}
      <p id="app-domain-hint" className="text-body text-muted">
        {t.hint}
      </p>
      {readsAddress && <p className="text-body text-muted">{startFirst ? t.primary.startFirst : t.primary.hint}</p>}
      {firstMain && canUpdate && ingress.length > 0 && !startFirst && (
        <p id="app-domain-first-main" className="text-body text-muted">
          {t.primary.addFirst}
        </p>
      )}
      {notice && (
        <p role="status" className="text-body">
          {notice}
        </p>
      )}
      {error && !edited && (
        <Alert id="app-domain-add-problem" variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      </div>
      {!visible ? (
        <p className="px-5 py-4 text-body text-muted">{t.none}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.colAddress}</TableHead>
              <TableHead>{t.colState}</TableHead>
              <TableHead className="hidden text-right sm:table-cell">{t.colExpires}</TableHead>
              <TableHead className="w-12 text-right">
                <span className="sr-only">{t.colActions}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((d) => {
              const canMakeMain = canUpdate && readsAddress && !startFirst && !d.isPrimary && d.redirectToDomainId === null;
              const canRemove = canUpdate && !(startFirst && d.isPrimary);
              return (
                <TableRow key={d.id}>
                  <TableCell>
                    <div className="space-y-1">
                      <p className="font-medium">
                        {d.removing ? (
                          d.hostname
                        ) : (
                          <a
                            href={`${httpAddresses.includes(d.hostname) ? "http" : "https"}://${d.hostname}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 hover:underline"
                          >
                            {d.hostname}
                            <External aria-hidden className="size-3.5 text-muted-2" />
                            <span className="sr-only"> {m.site.opensNewTab}</span>
                          </a>
                        )}
                      </p>
                      {d.removing && <p className="text-muted">{t.removingHint}</p>}
                      {ingress.length > 1 && <p className="text-muted">{targetText(d.componentKey, d.port)}</p>}
                      {d.redirectToDomainId !== null && (
                        <p className="text-muted">
                          {format(t.options.summary.redirect, { hostname: rows.find((r) => r.id === d.redirectToDomainId)?.hostname ?? "" })}
                        </p>
                      )}
                      {!d.removing && d.certificateStatus !== "active" && httpAddresses.includes(d.hostname) && <p className="text-muted">{t.temporaryHttp}</p>}
                      {!d.removing && d.certificateStatus === "failed" && <p className="text-muted">{certificateFailure(d.certificateProblem)}</p>}
                      {!d.removing && d.certificateStatus === "active" && d.certificateExpiresAt && (
                        <p className="text-muted tabular-nums sm:hidden">
                          <time dateTime={d.certificateExpiresAt} suppressHydrationWarning>
                            {format(t.expires, { date: date.format(new Date(d.certificateExpiresAt)) })}
                          </time>
                        </p>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    {d.removing ? (
                      <Badge variant="busy">{t.removing}</Badge>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        {readsAddress && d.isPrimary && <Tag>{t.primary.badge}</Tag>}
                        <Badge variant={DOMAIN_STATUS_TONE[d.status]}>{t.status[d.status]}</Badge>
                        <Badge variant={CERTIFICATE_STATUS_TONE[d.certificateStatus]}>{t.certificate[d.certificateStatus]}</Badge>
                        {d.protection !== null && <Tag>{t.options.summary.protected}</Tag>}
                        {d.pathRoutes.length > 0 && <Tag>{format(t.options.summary.paths, { n: d.pathRoutes.length })}</Tag>}
                        {pending && (d.redirectToDomainId !== null || d.protection !== null || d.pathRoutes.length > 0) && (
                          <Badge variant="busy">{t.options.summary.pending}</Badge>
                        )}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {!d.removing && d.certificateStatus === "active" && d.certificateExpiresAt && (
                      <time dateTime={d.certificateExpiresAt} className="text-muted" suppressHydrationWarning>
                        {format(t.expires, { date: date.format(new Date(d.certificateExpiresAt)) })}
                      </time>
                    )}
                  </TableCell>
                  <TableCell className="w-12 text-right">
                    {!d.removing && (
                      <RowActions label={format(t.actionsFor, { hostname: d.hostname })}>
                        {canMakeMain && (
                          <RowActionsItem icon={ACTION_ICON.apply} disabled={busy} onSelect={() => setMaking(d.id)}>
                            {t.primary.make}
                          </RowActionsItem>
                        )}
                        {canUpdate && (
                          <RowActionsItem icon={ACTION_ICON.edit} disabled={busy} onSelect={() => open(d.id)}>
                            {t.options.open}
                          </RowActionsItem>
                        )}
                        <RowActionsItem icon={ACTION_ICON.refresh} disabled={busy} onSelect={() => check(d.id)}>
                          {t.check}
                        </RowActionsItem>
                        {canRemove && <RowActionsSeparator />}
                        {canRemove && (
                          <RowActionsItem icon={ACTION_ICON.delete} tone="destructive" disabled={busy} onSelect={() => setRemoving(d.id)}>
                            {t.remove}
                          </RowActionsItem>
                        )}
                      </RowActions>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {canUpdate && edited && (
        <AppStackDomainOptions
          key={edited.id}
          domain={edited}
          rows={rows}
          ingress={pathTargets}
          busy={busy}
          error={error}
          onSave={(body) => saveOptions(edited.id, body)}
          onClose={() => setEditing(null)}
        />
      )}
      {canUpdate && (
        <Dialog open={confirming !== undefined} onOpenChange={(o) => !o && !busy && setRemoving(null)}>
          <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
            <DialogHeader>
              <DialogTitle>{t.removeTitle}</DialogTitle>
              <DialogDescription>{format(t.removeBody, { hostname: confirming?.hostname ?? "" })}</DialogDescription>
            </DialogHeader>
            {readsAddress && confirming?.isPrimary && <p className="text-body">{t.primary.removeWarning}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setRemoving(null)}>
                {m.apps.actions.cancel}
              </Button>
              <Button type="button" variant="destructive" disabled={busy} onClick={() => confirming && remove(confirming.id)}>
                {t.remove}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {canUpdate && readsAddress && (
        <Dialog open={choosing !== undefined} onOpenChange={(o) => !o && !busy && setMaking(null)}>
          <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
            <DialogHeader>
              <DialogTitle>{t.primary.makeTitle}</DialogTitle>
              <DialogDescription>{format(t.primary.makeBody, { hostname: choosing?.hostname ?? "" })}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setMaking(null)}>
                {m.apps.actions.cancel}
              </Button>
              <Button type="button" disabled={busy} onClick={() => choosing && makeMain(choosing)}>
                {t.primary.make}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Panel>
  );
}
