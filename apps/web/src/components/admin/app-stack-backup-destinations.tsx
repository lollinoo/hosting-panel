"use client";

import { useRef, useState } from "react";
import type { AdminBackupTargetDto, AppStackBackupTargetsDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

const SELECT = "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm";

/** A destination that takes no backup: archived, switched off, or no longer in the server's list. */
function unusable(target: AdminBackupTargetDto | undefined): boolean {
  return !target || target.archivedAt !== null || !target.enabled;
}

/**
 * The destinations of one application (ADR-0038 K14): the default ones, or one or two of the server's own. Only the
 * ids travel; a choice that holds a destination archived or switched off since is kept and says so, never replaced.
 * A switched-off one can be saved again (the API accepts it); an archived one is listed so it can be read, but it
 * cannot be picked and no choice that names it is sent: the API refuses it as "not found", which says nothing.
 */
export function AppStackBackupDestinations(p: {
  stackId: string;
  csrfToken: string;
  /** The stored choice, in priority order; null = the default destinations. */
  saved: AppStackBackupTargetsDto["targetIds"];
  targets: AdminBackupTargetDto[];
}) {
  const m = useMessages();
  const d = m.admin.appStack.destinations;
  const kinds = m.admin.backups.targets.kind;
  const keys = useRef<Record<string, string>>({});
  const byId = new Map(p.targets.map((x) => [x.id, x]));
  const [saved, setSaved] = useState(p.saved);
  const [mode, setMode] = useState<"default" | "chosen">(p.saved === null ? "default" : "chosen");
  // An id the server no longer lists has no option to show, so it starts empty: the administrator picks again.
  const listed = (index: number) => (p.saved?.[index] !== undefined && byId.has(p.saved[index]!) ? p.saved[index]! : "");
  const [first, setFirst] = useState(() => listed(0));
  const [second, setSecond] = useState(() => listed(1));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // What can be picked: the live, enabled destinations, and the ones the stored choice already holds.
  const held = new Set(saved ?? []);
  const choices = p.targets.filter((x) => (x.archivedAt === null && x.enabled) || held.has(x.id));
  const label = (x: AdminBackupTargetDto) =>
    format(x.archivedAt !== null ? d.optionArchived : !x.enabled ? d.optionDisabled : m.admin.backups.policy.option, { name: x.name, kind: kinds[x.kind] });

  const lost = (saved ?? []).filter((id) => unusable(byId.get(id)));
  const warning = saved === null || lost.length === 0 ? null : lost.length === saved.length ? d.unusableAll : d.unusableSome;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (mode === "chosen" && first === "") return setNotice({ ok: false, text: d.required });
    if (mode === "chosen" && first === second) return setNotice({ ok: false, text: d.distinct });
    const archived = mode === "chosen" ? [first, second].map((id) => byId.get(id)).find((x) => x !== undefined && x.archivedAt !== null) : undefined;
    if (archived) return setNotice({ ok: false, text: format(d.archivedChosen, { name: archived.name }) });
    const targetIds = mode === "default" ? null : second === "" ? [first] : [first, second];
    if (JSON.stringify(targetIds) === JSON.stringify(saved)) return setNotice({ ok: true, text: m.admin.backups.policy.unchanged });
    setBusy(true);
    setNotice(null);
    const sent = await keyedSend(keys.current, p.csrfToken, "backup-targets", "PUT", `/api/admin/app-stacks/${p.stackId}/backup-targets`, { targetIds });
    setBusy(false);
    if (!sent.ok) return setNotice({ ok: false, text: sent.code ? errorMessage(m, sent.code) : m.errors.generic });
    const next = (sent.data as { data?: AppStackBackupTargetsDto } | null)?.data;
    if (next) setSaved(next.targetIds);
    setNotice({ ok: true, text: d.saved });
  }

  const select = (id: string, text: string, value: string, set: (v: string) => void, empty: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{text}</Label>
      <select id={id} value={value} onChange={(e) => set(e.target.value)} className={SELECT}>
        <option value="">{empty}</option>
        {choices.map((x) => (
          <option key={x.id} value={x.id} disabled={x.archivedAt !== null}>
            {label(x)}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>{d.title}</CardTitle>
        <CardDescription>{d.hint}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="sr-only">{d.title}</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="destinations-mode" value="default" checked={mode === "default"} onChange={() => setMode("default")} />
              <span>{d.useDefault}</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="destinations-mode" value="chosen" checked={mode === "chosen"} onChange={() => setMode("chosen")} />
              <span>{d.useChosen}</span>
            </label>
          </fieldset>
          {mode === "chosen" && (
            <div className="space-y-3">
              {select("destinations-first", d.first, first, setFirst, d.choose)}
              {select("destinations-second", d.second, second, setSecond, d.none)}
              <p className="text-xs text-muted-foreground">{d.chosenHint}</p>
            </div>
          )}
          {warning && (
            <Alert variant="warning">
              <AlertDescription>{warning}</AlertDescription>
            </Alert>
          )}
          <p className="text-xs text-muted-foreground">{d.retention}</p>
          {notice && (
            <Alert variant={notice.ok ? "default" : "destructive"} role={notice.ok ? "status" : "alert"}>
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          )}
          <Button type="submit" disabled={busy}>
            {busy ? m.admin.backups.policy.saving : m.admin.backups.policy.save}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
