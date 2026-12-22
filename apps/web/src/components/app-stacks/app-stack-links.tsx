"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useEffect, useRef, useState } from "react";
import Link from "@/components/customer/visit-path";
import { useRouter } from "next/navigation";
import {
  AppStackLinksDtoSchema,
  MAX_APP_STACK_LINKS_PER_APPLICATION,
  MAX_APP_STACK_LINKS_PER_DATABASE,
  type AppStackLinkConnectionDto,
  type AppStackLinkDto,
  type AppStackLinksDto,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Facts, type Fact } from "@/components/ui/facts";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActions, RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Tone } from "@/components/ui/status-pill";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appHref, appStackRefusalText } from "./app-stack-view";
import { CopyValue } from "./copy-value";

/** An active link is in use; one still being made or being taken away is the panel working on it. */
const tone = (s: AppStackLinkDto["state"]): Tone => (s === "active" ? "ok" : "busy");

/**
 * What the customer types into the application: the name the database answers at and its port, and, when the template
 * names them, the database and the user to use, each with a button that copies it (#68). The password is never here: it
 * is the one the customer set at the install, and the panel cannot show it.
 */
function connectionFacts(connection: AppStackLinkConnectionDto, t: Messages["apps"]["links"]): Fact[] {
  const value = (v: string | number, copy: boolean, label: string) => (
    <span className="flex flex-wrap items-center gap-2 text-body font-normal">
      <code className="select-all font-mono">{v}</code>
      {copy && <CopyValue value={String(v)} label={label} />}
    </span>
  );
  return [
    { label: t.host, value: value(connection.host, true, t.host) },
    { label: t.port, value: value(connection.port, true, t.port) },
    ...(connection.database === null ? [] : [{ label: t.database, value: value(connection.database, true, t.database) }]),
    ...(connection.user === null ? [] : [{ label: t.user, value: value(connection.user, true, t.user) }]),
  ];
}

function Address({ connection, t, owner }: { connection: AppStackLinkConnectionDto | null; t: Messages["apps"]["links"]; owner?: string }) {
  if (connection === null) return <p className="text-muted">{t.noAddress}</p>;
  const names = [
    { label: t.database, value: connection.database },
    { label: t.user, value: connection.user },
  ];
  return (
    <dl className="flex flex-wrap gap-x-6 gap-y-1">
      <div className="flex gap-2">
        <dt className="text-muted">{t.host}</dt>
        <dd>
          <code className="select-all font-mono">{connection.host}</code>
        </dd>
      </div>
      <div className="flex gap-2">
        <dt className="text-muted">{t.port}</dt>
        <dd>
          <code className="select-all font-mono">{connection.port}</code>
        </dd>
      </div>
      {names.map(({ label, value }) =>
        value === null ? null : (
          <div key={label} className="flex flex-wrap items-center gap-2">
            <dt className="text-muted">{label}</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <code className="select-all font-mono">{value}</code>
              <CopyValue value={value} label={label} owner={owner} />
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}

/**
 * A database shows where it is reached and the applications that use it; any other application shows the databases it
 * uses and connects one more. Connecting and disconnecting are synchronous and the answer is the whole section.
 * It names the database and the user to type into the application, never a password: that is the one set at the install.
 */
export function AppStackLinks({
  orgId,
  stackId,
  csrfToken,
  initial,
  canUpdate,
}: {
  orgId: string;
  stackId: string;
  csrfToken: string;
  initial: AppStackLinksDto | null;
  /** The caller holds `app.update` on this application (`can.update` of its detail): without it the list is read and nothing is connected or disconnected. */
  canUpdate: boolean;
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const t = m.apps.links;
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const [data, setData] = useState<AppStackLinksDto | null>(initial);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  // router.refresh() keeps client state: take the fresh server answer.
  useEffect(() => {
    if (initial) setData(initial);
  }, [initial]);
  const base = `${visitPath}/api/bff/orgs/${orgId}/app-stacks/${stackId}/links`;

  if (initial === null || data === null) return <p className="px-5 py-4 text-body text-muted">{m.apps.detail.sectionError}</p>;

  const { links, candidates } = data;
  const isDatabase = data.role === "database";
  const confirming = links.find((l) => l.id === removing);
  const chosen = candidates.some((c) => c.stackId === choice) ? choice : (candidates[0]?.stackId ?? "");

  async function send(name: string, method: string, url: string, body: object): Promise<boolean> {
    setBusy(true);
    setError(null);
    const sent = await keyedSend(keys.current, csrfToken, name, method, url, body);
    setBusy(false);
    if (!sent.ok) {
      // The web tier gave up (a timeout or a lost connection): the change may be stored and the server goes on with it, so
      // the list shows where it stands. A link that is already there is refreshed too, but its own sentence is the true one.
      const gaveUp = sent.code === "INTERNAL_ERROR" || sent.code === "OPERATION_AMBIGUOUS";
      if (gaveUp || sent.reason === "link_exists") router.refresh();
      // The plan's sentence for this reason speaks of applications and resources: here the limit is of links.
      setError(
        gaveUp
          ? t.stillApplying
          : sent.reason === "STACK_QUOTA_EXCEEDED"
            ? format(t.limitReached, { databases: MAX_APP_STACK_LINKS_PER_APPLICATION, applications: MAX_APP_STACK_LINKS_PER_DATABASE })
            : appStackRefusalText(m, sent.code, sent.reason),
      );
      return false;
    }
    const answered = AppStackLinksDtoSchema.safeParse((sent.data as { data?: unknown } | null)?.data);
    if (answered.success) setData(answered.data);
    router.refresh();
    return true;
  }

  async function connect(e: React.FormEvent) {
    e.preventDefault();
    if (busy || chosen === "") return;
    if (await send(`connect:${chosen}`, "POST", base, { databaseStackId: chosen })) setChoice("");
  }

  async function disconnect(id: string) {
    if (busy) return;
    await send(`disconnect:${id}`, "DELETE", `${base}/${id}`, {});
    setRemoving(null);
  }

  const withMenu = canUpdate && links.some((l) => l.state !== "removing");
  const rows = (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{isDatabase ? t.colApplication : t.colName}</TableHead>
          <TableHead>{t.colState}</TableHead>
          {withMenu && (
            <TableHead className="w-12 text-right">
              <span className="sr-only">{t.colActions}</span>
            </TableHead>
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {links.map((l) => (
          <TableRow key={l.id}>
            <TableCell>
              <div className="space-y-1">
                <p className="font-medium">
                  <Link href={appHref("stack", isDatabase ? l.applicationStackId : l.databaseStackId)} className="underline-offset-4 hover:underline">
                    {isDatabase ? l.applicationName : l.databaseName}
                  </Link>
                </p>
                {!isDatabase && (
                  <>
                    <p className="text-muted">{l.databaseKind}</p>
                    <Address connection={l.connection} t={t} owner={l.databaseName} />
                  </>
                )}
              </div>
            </TableCell>
            <TableCell>
              <Badge variant={tone(l.state)}>{t.state[l.state]}</Badge>
            </TableCell>
            {withMenu && (
              <TableCell className="w-12 text-right">
                {l.state !== "removing" && (
                  <RowActions label={format(t.actionsFor, { name: isDatabase ? l.applicationName : l.databaseName })}>
                    <RowActionsItem icon={ACTION_ICON.unlink} tone="destructive" disabled={busy} onSelect={() => setRemoving(l.id)}>
                      {t.disconnect}
                    </RowActionsItem>
                  </RowActions>
                )}
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  const note = "px-5 py-3 text-body text-muted";

  return (
    <div className="divide-y divide-border-soft">
      {isDatabase ? (
        <>
          <div className="space-y-2 py-1">
            <h3 className="px-5 pt-3 text-body font-medium">{t.addressTitle}</h3>
            {data.connection === null ? (
              <p className={note}>{t.notLinkable}</p>
            ) : (
              <>
                <Facts items={connectionFacts(data.connection, t)} />
                <p className={note}>{data.connection.database === null && data.connection.user === null ? t.addressHintNoNames : t.addressHint}</p>
              </>
            )}
          </div>
          <div className="space-y-2 pt-3">
            <h3 className="px-5 text-body font-medium">{t.usedByTitle}</h3>
            {links.length === 0 ? <p className={note}>{t.usedByNone}</p> : rows}
            {canUpdate && <p className={note}>{t.usedByHint}</p>}
          </div>
        </>
      ) : !data.acceptsLinks ? (
        <>
          {links.length === 0 ? <p className={note}>{t.notAcceptedNone}</p> : rows}
          {links.length > 0 && <p className={note}>{t.notAccepted}</p>}
        </>
      ) : (
        <>
          {links.length === 0 ? <p className={note}>{t.none}</p> : rows}
          {!canUpdate ? null : links.length >= data.limit ? (
            <p className={note}>{format(t.limit, { n: data.limit })}</p>
          ) : candidates.length === 0 ? (
            <p className={note}>
              {t.noCandidates}{" "}
              <Link href="/apps/new" className="underline">
                {t.catalog}
              </Link>
            </p>
          ) : (
            <form onSubmit={connect} className="px-5 py-4">
              <FieldRow columns="minmax(0,24rem) auto">
                <FieldRowField label={t.choose} htmlFor="app-link-database">
                  <NativeSelect id="app-link-database" value={chosen} onChange={(e) => setChoice(e.target.value)} disabled={busy} aria-describedby="app-link-hint">
                    {candidates.map((c) => (
                      <option key={c.stackId} value={c.stackId}>
                        {format(t.candidate, { name: c.name, kind: c.kind })}
                      </option>
                    ))}
                  </NativeSelect>
                </FieldRowField>
                <FieldRowActions>
                  <Button type="submit" disabled={busy}>
                    {t.connect}
                  </Button>
                </FieldRowActions>
              </FieldRow>
            </form>
          )}
          <p id="app-link-hint" className={note}>
            {t.connectHint}
          </p>
        </>
      )}
      {links.some((l) => l.state === "pending") && <p className={note}>{t.pendingHint}</p>}
      {error && (
        <div className="px-5 py-3">
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      )}
      {canUpdate && (
        <Dialog open={confirming !== undefined} onOpenChange={(o) => !o && !busy && setRemoving(null)}>
          <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
            <DialogHeader>
              <DialogTitle>{t.disconnectTitle}</DialogTitle>
              <DialogDescription>
                {format(t.disconnectBody, { application: confirming?.applicationName ?? "", database: confirming?.databaseName ?? "" })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setRemoving(null)}>
                {m.apps.actions.cancel}
              </Button>
              <Button type="button" variant="destructive" disabled={busy} onClick={() => confirming && disconnect(confirming.id)}>
                {t.disconnect}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
