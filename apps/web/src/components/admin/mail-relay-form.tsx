"use client";

import { useEffect, useRef, useState } from "react";
import { MAIL_RELAY_PORTS, MailRelaySettingsInputSchema } from "@hosting-panel/contracts";
import type { MailFailureDto, MailRelaySettingsDto, MailTestResult } from "@hosting-panel/contracts";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Facts, type Fact } from "@/components/ui/facts";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/states";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useLocale, useMessages } from "@/i18n/provider";
import { startMailRelayPolling } from "@/lib/mail-relay-poll";

const EXAMPLE_HOST = "smtp.example.com"; // examples, not copy
const EXAMPLE_DOMAIN = "hotel.it";
const BASE = "/api/admin/mail-relay";
type FieldErrors = Partial<Record<"host" | "port" | "username" | "password" | "senderDomain", string>>;

/** The tone of a failed message: queued will be tried again, refused will not. */
const FAILURE_TONE: Record<MailFailureDto["status"], Tone> = { deferred: "warn", bounced: "down" };

/** A time in the person's own language, written the way the browser writes it. */
export function formatFailureTime(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

/**
 * A failure's time. The server writes it in its own time zone and the browser in the person's, so the two texts can
 * differ: the element whose only text is the date says so (`suppressHydrationWarning`), as the support banner does.
 */
export function FailureTime({ at, locale, className }: { at: string; locale: string; className?: string }) {
  return (
    <time dateTime={at} className={className} suppressHydrationWarning>
      {formatFailureTime(at, locale)}
    </time>
  );
}

export function MailRelayForm({
  csrfToken,
  initial,
  adminEmail,
}: {
  csrfToken: string;
  initial: MailRelaySettingsDto;
  adminEmail: string;
}) {
  const m = useMessages();
  const t = m.admin.mail;
  const locale = useLocale();
  const [data, setData] = useState(initial);
  const [gaveUp, setGaveUp] = useState(false);
  const [host, setHost] = useState(initial.host ?? "");
  const [port, setPort] = useState(initial.port ?? 587);
  const [username, setUsername] = useState(initial.username ?? "");
  const [password, setPassword] = useState(""); // write-only: never filled from the server
  const [senderDomain, setSenderDomain] = useState(initial.senderDomain ?? "");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "remove" | "test" | null>(null);
  const [removing, setRemoving] = useState(false);
  const seq = useRef(0); // bumped by every write, so a poll that started earlier cannot overwrite it
  const [to, setTo] = useState(adminEmail);
  const [testResult, setTestResult] = useState<(MailTestResult & { to: string }) | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    if (data.applied || gaveUp) return;
    return startMailRelayPolling({
      load: async () => {
        const started = seq.current;
        const res = await fetch(BASE, { cache: "no-store" });
        const body = await res.json().catch(() => null);
        if (started !== seq.current) return null;
        return res.ok && body?.data ? (body.data as MailRelaySettingsDto) : null;
      },
      onData: setData,
      onGiveUp: () => setGaveUp(true),
    });
  }, [data.applied, gaveUp]);

  const fieldText = (key: string): string | null => {
    const f = t.field as Record<string, string>;
    return Object.hasOwn(f, key) ? f[key]! : null;
  };

  async function call(method: string, url: string, body?: unknown) {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { res, json: await res.json().catch(() => null) };
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const input = { host: host.trim(), port, username, senderDomain: senderDomain.trim(), ...(password ? { password } : {}) };
    const errs: FieldErrors = {};
    const parsed = MailRelaySettingsInputSchema.safeParse(input);
    if (!parsed.success) {
      for (const i of parsed.error.issues) errs[i.path[0] as keyof FieldErrors] ??= i.message;
    }
    const unknown = Object.values(errs).some((k) => !fieldText(k!));
    if (!password && !data.passwordSet) errs.password = "password_required";
    setFieldErrors(errs);
    if (Object.keys(errs).length) {
      if (unknown) setError(m.errors.VALIDATION_ERROR);
      return;
    }
    seq.current++;
    setBusy("save");
    try {
      const { res, json } = await call("PATCH", BASE, input);
      if (res.ok && json?.data) {
        seq.current++;
        setData(json.data);
        setGaveUp(false);
        setPassword("");
        setNotice(t.saved);
        return;
      }
      const code: string = refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason);
      const details: { field?: string; message?: string }[] = json?.error?.details ?? [];
      const known = code === "VALIDATION_ERROR" ? details.filter((d) => d.message && fieldText(d.message)) : [];
      if (known.length) {
        setFieldErrors(Object.fromEntries(known.map((d) => [d.field ?? "host", d.message!])));
        setError(fieldText(known[0]!.message!));
      } else {
        setError(errorMessage(m, code));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    seq.current++;
    setBusy("remove");
    setError(null);
    setNotice(null);
    try {
      const { res, json } = await call("DELETE", BASE);
      if (res.ok && json?.data) {
        seq.current++;
        setData(json.data);
        setPassword("");
        setHost("");
        setUsername("");
        setSenderDomain("");
        setPort(587);
        setTestResult(null);
      } else {
        setError(errorMessage(m, refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason)));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(null);
      setRemoving(false);
    }
  }

  async function sendTest(e: React.FormEvent) {
    e.preventDefault();
    setBusy("test");
    const sentTo = to.trim();
    setTestResult(null);
    setTestError(null);
    try {
      const { res, json } = await call("POST", `${BASE}/test`, { to: sentTo });
      if (res.ok && json?.data) setTestResult({ ...json.data, to: sentTo });
      else {
        const code: string = refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason);
        const key = (json?.error?.details ?? []).map((d: { message?: string }) => d.message).find((k: string | undefined) => k && fieldText(k));
        // A timed-out send may still have gone out: say so instead of "failed".
        setTestError(code === "OPERATION_AMBIGUOUS" ? t.testAmbiguous : (code === "VALIDATION_ERROR" && key && fieldText(key)) || errorMessage(m, code));
      }
    } catch {
      setTestError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  const problemText = (p: MailFailureDto["problem"]) => format(t.problem[p], { host: data.host ?? "", port: data.port ?? "" });
  const running = data.relayRunning === null ? t.unknown : data.relayRunning ? t.running : t.notRunning;
  const err = (k: keyof FieldErrors) =>
    fieldErrors[k] ? (
      <p id={`mail-${k}-err`} className="text-caption text-down">
        {fieldText(fieldErrors[k]!)}
      </p>
    ) : null;
  const hint = "text-caption text-muted";
  const DeleteIcon = ACTION_ICON.delete;

  // What the server is doing at the top of the account panel: its state, and how many messages did not go out.
  const problems: Fact = { label: t.failuresTitle, value: data.failures.length };
  const facts: Fact[] = !data.configured
    ? [{ label: t.statusTitle, value: <StatusPill tone="idle">{t.notSetUp}</StatusPill>, context: t.notConfigured }]
    : data.applied
      ? [
          {
            label: t.statusTitle,
            value: <StatusPill tone={data.relayRunning === null ? "idle" : data.relayRunning ? "ok" : "down"}>{running}</StatusPill>,
            context: data.sentLast24h !== null ? format(t.sentLast24h, { count: data.sentLast24h }) : undefined,
          },
          problems,
        ]
      : [
          {
            label: t.statusTitle,
            value: <StatusPill tone={gaveUp ? "warn" : "busy"}>{gaveUp ? t.statusNotStarted : t.statusStarting}</StatusPill>,
            context: <span role="status">{gaveUp ? t.notStarted : t.starting}</span>,
          },
          problems,
        ];

  return (
    <div className="space-y-6">
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      <Panel
        title={t.settingsTitle}
        actions={
          data.configured ? (
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setRemoving(true)}>
              <DeleteIcon aria-hidden />
              {t.remove}
            </Button>
          ) : undefined
        }
      >
        <Facts items={facts} />
        <div className="border-t px-5 py-4">
          <form className="max-w-2xl space-y-4" onSubmit={save} noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="mail-host">{t.host}</Label>
              <Input id="mail-host" value={host} onChange={(e) => setHost(e.target.value)} autoComplete="off" placeholder={EXAMPLE_HOST} aria-invalid={!!fieldErrors.host} aria-describedby={fieldErrors.host ? "mail-host-err" : undefined} />
              {err("host")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mail-port">{t.port}</Label>
              <NativeSelect id="mail-port" wrapperClassName="max-w-xs" value={port} onChange={(e) => setPort(Number(e.target.value))}>
                {MAIL_RELAY_PORTS.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mail-user">{t.username}</Label>
              <Input id="mail-user" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" aria-invalid={!!fieldErrors.username} aria-describedby={fieldErrors.username ? "mail-username-err" : undefined} />
              {err("username")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mail-password">{t.password}</Label>
              <Input
                id="mail-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                placeholder={data.passwordSet ? t.passwordKeep : undefined}
                aria-invalid={!!fieldErrors.password}
                aria-describedby={fieldErrors.password ? "mail-password-hint mail-password-err" : "mail-password-hint"}
              />
              <p id="mail-password-hint" className={hint}>{format(t.passwordIs, { state: data.passwordSet ? t.passwordSet : t.passwordNotSet })}</p>
              {err("password")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mail-domain">{t.senderDomain}</Label>
              <Input id="mail-domain" value={senderDomain} onChange={(e) => setSenderDomain(e.target.value)} autoComplete="off" placeholder={EXAMPLE_DOMAIN} aria-invalid={!!fieldErrors.senderDomain} aria-describedby={fieldErrors.senderDomain ? "mail-senderDomain-err" : undefined} />
              <p className={hint}>{t.senderHint}</p>
              {err("senderDomain")}
              {senderDomain.trim() && <p className="text-body text-muted">{format(t.domainHint, { domain: senderDomain.trim() })}</p>}
            </div>
            <div className="flex justify-end">
              <Button type="submit" disabled={busy !== null}>
                {busy === "save" ? t.saving : t.save}
              </Button>
            </div>
          </form>
        </div>
      </Panel>

      <Panel title={t.testTitle}>
        <div className="px-5 py-4">
          <form className="max-w-2xl" onSubmit={sendTest}>
            <FieldRow>
              <FieldRowField label={t.testTo} htmlFor="mail-to">
                <Input id="mail-to" type="email" required value={to} onChange={(e) => setTo(e.target.value)} />
              </FieldRowField>
              <FieldRowActions>
                <Button type="submit" disabled={busy !== null || !data.applied}>
                  {busy === "test" ? t.testSending : t.testSend}
                </Button>
              </FieldRowActions>
            </FieldRow>
          </form>
          <div role="status" className="mt-3 space-y-1 text-body empty:mt-0">
            {testResult && (
              <>
                <p>{format(t.outcome[testResult.outcome], { to: testResult.to })}</p>
                {testResult.problem && <p>{problemText(testResult.problem)}</p>}
                {testResult.detail && <p className="font-mono text-caption text-muted">{testResult.detail}</p>}
              </>
            )}
            {testError && <p className="text-down">{testError}</p>}
          </div>
        </div>
      </Panel>

      <Panel title={t.failuresTitle}>
        {data.failures.length === 0 ? (
          <div className="p-5">
            <EmptyState title={t.noFailures} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="hidden sm:table-cell">{t.colWhen}</TableHead>
                <TableHead>{t.colTo}</TableHead>
                <TableHead>{t.colState}</TableHead>
                <TableHead className="hidden sm:table-cell">{t.colProblem}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.failures.map((f, i) => (
                <TableRow key={`${f.at}-${i}`} className="align-top">
                  <TableCell className="hidden whitespace-nowrap sm:table-cell">
                    <FailureTime at={f.at} locale={locale} />
                  </TableCell>
                  <TableCell className="break-all">
                    {f.recipient}
                    {/* The time stays with the recipient where the column of its own is hidden. */}
                    <FailureTime at={f.at} locale={locale} className="block text-caption text-muted sm:hidden" />
                  </TableCell>
                  <TableCell>
                    <StatusPill tone={FAILURE_TONE[f.status]}>{t.state[f.status]}</StatusPill>
                    {/* The problem stays with the state where the column of its own is hidden. */}
                    <div className="mt-1 sm:hidden">
                      <p className="text-caption text-muted">{problemText(f.problem)}</p>
                      {f.detail && <p className="font-mono text-caption text-muted">{f.detail}</p>}
                    </div>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    <p>{problemText(f.problem)}</p>
                    {f.detail && <p className="font-mono text-caption text-muted">{f.detail}</p>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Dialog open={removing} onOpenChange={(o) => !o && setRemoving(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t.removeTitle}</DialogTitle>
            <DialogDescription>{t.removeConfirm}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRemoving(false)}>
              {t.cancel}
            </Button>
            <Button type="button" variant="destructive" disabled={busy !== null} onClick={remove}>
              {busy === "remove" ? t.removing : t.remove}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
