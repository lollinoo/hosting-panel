"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  APP_STACK_PROCESS_MARK_PATTERN,
  APP_STACK_SECRET_MIN_LENGTH,
  SetAppStackSecretInputSchema,
  type AppStackDetailDto,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { LocalTime } from "@/components/shared/local-time";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appStackRefusalText, appStackSecretRefusalText } from "./app-stack-view";
import { RoutePasswordSuggest } from "./route-password-suggest";

/** Private values are write-only: a row says whether one is set; the typed value lives only in the field until it is stored or the dialog closes. */
export function AppStackSecrets({
  orgId,
  stackId,
  csrfToken,
  secrets,
  canUpdate,
  database = false,
  suggest = false,
}: {
  orgId: string;
  stackId: string;
  csrfToken: string;
  secrets: AppStackDetailDto["secretParameters"];
  /** The caller holds `app.update` on this application (`can.update` of its detail): without it the list is read and no value can be replaced. */
  canUpdate: boolean;
  /** The application is a database (`isDatabase` of its detail): it keeps the password it was created with, whatever is stored here. */
  database?: boolean;
  /** The application is a database that was never installed: its first install takes the value, so the dialog can suggest one (#68). */
  suggest?: boolean;
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const t = m.apps.secrets;
  const locale = useLocale();
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const row = secrets.find((s) => s.key === editing);

  if (secrets.length === 0) return null;

  function open(key: string) {
    setFieldError(null);
    setError(null);
    setNotice(null);
    setEditing(key);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!row || busy) return;
    const value = inputRef.current?.value ?? "";
    if (!value) return setFieldError(m.apps.wizard.required);
    // The server refuses such a value with no reason a page can show: say it here (ADR-0041).
    if (APP_STACK_PROCESS_MARK_PATTERN.test(value)) return setFieldError(m.apps.wizard.valueReserved);
    // The proxy refuses a shorter value with no reason either; the log reader could not mask it (BUG-43).
    if (value.length < APP_STACK_SECRET_MIN_LENGTH) return setFieldError(appStackRefusalText(m, "VALIDATION_ERROR", "value_too_short"));
    setBusy(true);
    setFieldError(null);
    setError(null);
    const sent = await keyedSend(keys.current, csrfToken, `secret:${row.key}`, "POST", `${visitPath}/api/bff/orgs/${orgId}/app-stacks/${stackId}/secrets`, {
      parameterKey: row.key,
      value,
    });
    setBusy(false);
    // The value leaves its field once it is stored or refused as a value; any other refusal (busy, rate limit, a lost
    // reply) keeps it, so the next send carries what was typed.
    const valueRefused = !sent.ok && (sent.field === "value" || sent.reason === "value_too_long" || sent.reason === "value_too_short");
    if ((sent.ok || valueRefused) && inputRef.current) inputRef.current.value = "";
    if (sent.ok) {
      setEditing(null);
      setNotice(database ? t.replacedDatabase : t.replaced);
      router.refresh();
    } else if (sent.reason === "value_too_long" || sent.reason === "value_too_short") setFieldError(appStackSecretRefusalText(m, sent));
    else setError(appStackRefusalText(m, sent.code, sent.reason));
  }

  const withMenu = canUpdate;
  return (
    <Panel title={t.title}>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colName}</TableHead>
            <TableHead>{t.colState}</TableHead>
            <TableHead className="hidden text-right sm:table-cell">{t.colChanged}</TableHead>
            {withMenu && (
              <TableHead className="w-12 text-right">
                <span className="sr-only">{t.colActions}</span>
              </TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {secrets.map((s) => (
            <TableRow key={s.key}>
              <TableCell>
                <div className="space-y-1">
                  <span className="font-medium">{s.label}</span>
                  {s.required && <span className="ml-2 text-muted">{t.required}</span>}
                  {s.forUpgradeVersion !== undefined && <p className="text-muted">{format(t.forUpgrade, { n: s.forUpgradeVersion })}</p>}
                </div>
              </TableCell>
              <TableCell>
                <Badge variant={s.isSet ? "ok" : "warn"}>{s.isSet ? t.set : t.unset}</Badge>
              </TableCell>
              <TableCell className="hidden text-right tabular-nums sm:table-cell">
                {(s.version !== null || s.setAt) && (
                  <span className="inline-flex flex-wrap justify-end gap-x-3 text-muted">
                    {s.version !== null && <span>{format(m.apps.catalog.version, { n: s.version })}</span>}
                    {s.setAt && <LocalTime iso={s.setAt} locale={locale} />}
                  </span>
                )}
              </TableCell>
              {withMenu && (
                <TableCell className="w-12 text-right">
                  <RowActions label={format(t.actionsFor, { label: s.label })}>
                    <RowActionsItem icon={ACTION_ICON.edit} onSelect={() => open(s.key)}>
                      {s.isSet ? t.replace : t.setNow}
                    </RowActionsItem>
                  </RowActions>
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {notice && (
        <p role="status" className="border-t border-border-soft px-5 py-3 text-body">
          {notice}
        </p>
      )}
      {canUpdate && (
        <Dialog open={row !== undefined} onOpenChange={(o) => !o && !busy && setEditing(null)}>
          <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
            {row && (
              <form onSubmit={submit} className="space-y-4">
                <DialogHeader>
                  <DialogTitle>{format(t.replaceNamed, { label: row.label })}</DialogTitle>
                </DialogHeader>
                <div className="space-y-1.5">
                  <Label htmlFor="app-secret-value">{format(t.newValue, { label: row.label })}</Label>
                  <Input
                    id="app-secret-value"
                    ref={inputRef}
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    maxLength={SetAppStackSecretInputSchema.shape.value.maxLength ?? undefined}
                    readOnly={busy}
                    aria-describedby={database ? "app-secret-value-note app-secret-database-note" : "app-secret-value-note"}
                    aria-invalid={fieldError !== null || undefined}
                  />
                  {suggest && (
                    <RoutePasswordSuggest
                      id="app-secret-value"
                      fieldRef={inputRef}
                      busy={busy}
                      suggestedText={m.apps.wizard.databaseSecretSuggested}
                      // A suggested password replaces the one that was refused, so the refusal goes with it.
                      onSuggest={() => setFieldError(null)}
                    />
                  )}
                  <p id="app-secret-value-note" className="text-body text-muted">
                    {t.writeOnly}
                  </p>
                  {database && (
                    <p id="app-secret-database-note" className="text-body text-muted">
                      {t.databaseNote}
                    </p>
                  )}
                  {fieldError && (
                    <p role="alert" className="text-body text-down">
                      {fieldError}
                    </p>
                  )}
                </div>
                {error && (
                  <Alert variant="destructive" role="alert">
                    <AlertDescription>{error}</AlertDescription>
                  </Alert>
                )}
                <DialogFooter>
                  <Button type="button" variant="outline" disabled={busy} onClick={() => setEditing(null)}>
                    {m.apps.actions.cancel}
                  </Button>
                  <Button type="submit" disabled={busy}>
                    {busy ? t.saving : t.save}
                  </Button>
                </DialogFooter>
              </form>
            )}
          </DialogContent>
        </Dialog>
      )}
    </Panel>
  );
}
