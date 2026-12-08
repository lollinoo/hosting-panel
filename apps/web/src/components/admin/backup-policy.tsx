"use client";

import { useRef, useState } from "react";
import { MAX_BACKUP_POLICY_TARGETS, type AdminBackupTargetDto, type BackupPolicyDto } from "@hosting-panel/contracts";
import { formatLocalHour, formatUtcHour } from "@/components/admin/backup-settings-lib";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/states";
import { errorMessage, format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

const BASE = "/api/admin/backup-policies";

export interface PolicyDraft {
  scheduleHourUtc?: number;
  retentionDays?: number;
  targetIds: string[];
}

export interface PolicyPatch {
  scheduleHourUtc?: number;
  retentionDays?: number;
  targetIds?: string[];
}

/** The PATCH body: only what differs from the saved policy. */
export function policyPatch(saved: BackupPolicyDto, draft: PolicyDraft): PolicyPatch {
  const patch: PolicyPatch = {};
  if (draft.scheduleHourUtc !== undefined && draft.scheduleHourUtc !== saved.scheduleHourUtc) patch.scheduleHourUtc = draft.scheduleHourUtc;
  if (draft.retentionDays !== undefined && draft.retentionDays !== saved.retentionDays) patch.retentionDays = draft.retentionDays;
  const savedIds = saved.targets.map((x) => x.targetId);
  if (draft.targetIds.join() !== savedIds.join()) patch.targetIds = draft.targetIds;
  return patch;
}

/** The text of a refused save: a ticked destination that is no longer usable gets its own sentence, any other refusal reads by its code. */
export function policyErrorText(m: Messages, sent: { code: string; message?: string; field?: string }): string {
  if (sent.code === "VALIDATION_ERROR" && sent.field === "targetIds" && sent.message === "target_unavailable") {
    return m.admin.backups.policy.targetUnavailable;
  }
  return sent.code ? errorMessage(m, sent.code) : m.errors.generic;
}

/** Ticks or clears a destination; a third one is refused. The order is the order they were ticked. */
export function toggleTarget(ids: string[], id: string): string[] {
  if (ids.includes(id)) return ids.filter((x) => x !== id);
  return ids.length >= MAX_BACKUP_POLICY_TARGETS ? ids : [...ids, id];
}

/** Destinations an administrator can pick: live and enabled, plus the ones the policy already uses. */
function choicesFor(targets: AdminBackupTargetDto[], policy: BackupPolicyDto): AdminBackupTargetDto[] {
  const used = new Set(policy.targets.map((x) => x.targetId));
  return targets.filter((x) => !x.archivedAt && (x.enabled || used.has(x.id)));
}

/** One panel: optional hour and retention, and up to two destinations. */
function PolicyPanel(p: {
  scope: "default" | "panel";
  csrfToken: string;
  policy: BackupPolicyDto;
  targets: AdminBackupTargetDto[];
  /** Hour and days stay read-only on the panel's own copy. */
  editable: boolean;
  utcHour: number;
}) {
  const m = useMessages();
  const locale = useLocale();
  const t = m.admin.backups;
  const c = p.scope === "default" ? t.policy.sites : t.policy.panel;
  const keys = useRef<Record<string, string>>({});
  const [saved, setSaved] = useState(p.policy);
  const [hour, setHour] = useState(p.policy.scheduleHourUtc ?? p.utcHour);
  const [days, setDays] = useState(String(p.policy.retentionDays));
  const [targetIds, setTargetIds] = useState(() => [...p.policy.targets].sort((a, b) => a.priority - b.priority).map((x) => x.targetId));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const choices = choicesFor(p.targets, saved);
  const chosenLocal = choices.some((x) => targetIds.includes(x.id) && x.kind === "local");
  const id = `policy-${p.scope}`;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const retentionDays = Number(days);
    if (p.editable && !(Number.isInteger(retentionDays) && retentionDays >= 1 && retentionDays <= 365)) {
      return setNotice({ ok: false, text: t.field.retention_days_invalid });
    }
    if (targetIds.length === 0) return setNotice({ ok: false, text: t.policy.targetRequired });
    const patch = policyPatch(saved, {
      ...(p.editable ? { scheduleHourUtc: hour, retentionDays } : {}),
      targetIds,
    });
    if (Object.keys(patch).length === 0) return setNotice({ ok: true, text: t.policy.unchanged });
    setBusy(true);
    setNotice(null);
    const sent = await keyedSend(keys.current, p.csrfToken, id, "PATCH", `${BASE}/${p.scope}`, patch);
    setBusy(false);
    if (!sent.ok) return setNotice({ ok: false, text: policyErrorText(m, sent) });
    const next = (sent.data as { data?: BackupPolicyDto } | null)?.data;
    if (next) setSaved(next);
    setNotice({ ok: true, text: t.policy.saved });
  }

  return (
    <Panel title={c.title} description={c.hint}>
      <form onSubmit={save} className="max-w-2xl space-y-4 px-5 py-4">
        {p.editable ? (
          <>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-hour`}>{t.policy.sites.hour}</Label>
              <NativeSelect id={`${id}-hour`} wrapperClassName="max-w-md" value={hour} onChange={(e) => setHour(Number(e.target.value))}>
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {format(t.hourOption, { utc: formatUtcHour(h), local: formatLocalHour(h, locale) })}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-days`}>{t.policy.sites.retention}</Label>
              <Input id={`${id}-days`} type="number" inputMode="numeric" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} />
              <p className="text-caption text-muted">{t.retentionHint}</p>
            </div>
          </>
        ) : (
          <p className="text-body">{format(t.policy.panel.schedule, { utc: formatUtcHour(p.utcHour), days: saved.retentionDays })}</p>
        )}
        <fieldset className="space-y-2">
          <legend className="mb-1.5 text-label font-medium text-text-2">{c.destination}</legend>
          {choices.map((x) => {
            const checked = targetIds.includes(x.id);
            return (
              <label key={x.id} className="flex items-center gap-2 text-body">
                <input
                  type="checkbox"
                  name={`${id}-target`}
                  value={x.id}
                  checked={checked}
                  disabled={!checked && targetIds.length >= MAX_BACKUP_POLICY_TARGETS}
                  onChange={() => setTargetIds((ids) => toggleTarget(ids, x.id))}
                />
                <span>{format(x.enabled ? t.policy.option : t.policy.optionDisabled, { name: x.name, kind: t.targets.kind[x.kind] })}</span>
              </label>
            );
          })}
          <p className="text-caption text-muted">{t.policy.destinationsHint}</p>
        </fieldset>
        {chosenLocal && (
          <Alert role="note">
            <AlertDescription>{t.localWarning}</AlertDescription>
          </Alert>
        )}
        {notice && (
          <Alert variant={notice.ok ? "default" : "destructive"} role={notice.ok ? "status" : "alert"}>
            <AlertDescription>{notice.text}</AlertDescription>
          </Alert>
        )}
        <div className="flex justify-end">
          <Button type="submit" disabled={busy}>
            {busy ? t.policy.saving : t.policy.save}
          </Button>
        </div>
      </form>
    </Panel>
  );
}

/** The Policy tab: the sites default (hour, retention, destination) and the panel copy's destination. */
export function BackupPolicyForm({
  csrfToken,
  siteDefault,
  panel,
  targets,
}: {
  csrfToken: string;
  siteDefault: BackupPolicyDto;
  panel: BackupPolicyDto;
  targets: AdminBackupTargetDto[];
}) {
  const t = useMessages().admin.backups;
  if (!targets.some((x) => !x.archivedAt)) return <EmptyState title={t.policy.noTargets} />;
  const utcHour = siteDefault.scheduleHourUtc ?? 0;
  return (
    <div className="space-y-6">
      <p className="text-body text-muted">{t.policy.intro}</p>
      <PolicyPanel scope="default" csrfToken={csrfToken} policy={siteDefault} targets={targets} editable utcHour={utcHour} />
      <PolicyPanel scope="panel" csrfToken={csrfToken} policy={panel} targets={targets} editable={false} utcHour={utcHour} />
    </div>
  );
}
