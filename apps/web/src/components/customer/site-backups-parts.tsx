"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, CircleHelp, Clock, XCircle } from "lucide-react";
import type { SiteBackupPolicyDto } from "@hosting-panel/contracts";
import { saveSiteBackupPolicy } from "@/components/customer/site-backups-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import {
  bothChoiceIds,
  choiceLabels,
  labelledCopies,
  statusView,
  type BackupCopy,
  type StatusView,
} from "@/lib/backup-copies";
import { formatSize } from "@/lib/file-browser";

const STATUS_ICONS = {
  check: CheckCircle2,
  x: XCircle,
  clock: Clock,
  alert: AlertTriangle,
  help: CircleHelp,
} as const;

export function StatusIcon({ icon }: { icon: StatusView["icon"] }) {
  const Icon = STATUS_ICONS[icon];
  return <Icon aria-hidden="true" className="mr-1 h-3.5 w-3.5 shrink-0" />;
}

/** One line per copy: where, its state (text and icon), its size and, when it failed, what to do. */
export function CopiesList({ copies, t, locale }: { copies: BackupCopy[]; t: Messages["site"]["backups"]; locale: string }) {
  return (
    <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground" aria-label={t.copies.title}>
      {labelledCopies(t.target, copies).map((c) => {
        const view = statusView(c.status);
        const status = t.copies.status[view.textKey as keyof typeof t.copies.status];
        const text =
          c.sizeBytes === null
            ? format(t.copies.withoutSize, { label: c.label, status })
            : format(t.copies.withSize, { label: c.label, status, size: formatSize(c.sizeBytes, locale) });
        const problem = c.problem ? (Object.hasOwn(t.problem, c.problem) ? t.problem[c.problem] : t.problem.other) : null;
        return (
          <li key={c.targetId}>
            <span className="inline-flex items-center">
              <StatusIcon icon={view.icon} />
              {text}
            </span>
            {problem ? <span className="block pl-5 text-destructive">{problem}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Radio choice between the provider's default and one of the destinations the customer may use. */
export function BackupTargetChooser({
  policy,
  policyPath,
  csrfToken,
}: {
  policy: SiteBackupPolicyDto;
  policyPath: string;
  csrfToken: string;
}) {
  const t = useMessages().site.backups.target;
  const labels = choiceLabels(t, policy.choices);
  const both = bothChoiceIds(policy.choices);
  const initial =
    policy.inherited || policy.targetIds.length === 0
      ? "inherit"
      : policy.targetIds.length === 2 && both !== null && both.every((id) => policy.targetIds.includes(id))
        ? "both"
        : (policy.targetIds[0] ?? "inherit");
  const [saved, setSaved] = useState(initial);
  const [selected, setSelected] = useState(initial);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const selectedIds = selected === "inherit" ? [] : selected === "both" ? (both ?? []) : [selected];
  const hasLocal = policy.choices.some((c) => c.kind === "local" && selectedIds.includes(c.id));

  async function save() {
    setState("saving");
    const ok = await saveSiteBackupPolicy({
      policyPath,
      targetIds: selected === "inherit" ? null : selectedIds,
      csrfToken,
    });
    if (ok) setSaved(selected);
    setState(ok ? "saved" : "failed");
  }

  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <fieldset className="space-y-2" disabled={state === "saving"}>
          <legend className="text-sm font-medium">{t.title}</legend>
          <p className="text-xs text-muted-foreground">{t.intro}</p>
          {[
            { id: "inherit", label: t.inherit },
            ...policy.choices.map((c, i) => ({ id: c.id, label: labels[i] })),
            ...(both ? [{ id: "both", label: t.both }] : []),
          ].map((o) => (
            <label key={o.id} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="backup-target"
                value={o.id}
                checked={selected === o.id}
                onChange={() => {
                  setSelected(o.id);
                  setState("idle");
                }}
              />
              {o.label}
            </label>
          ))}
          {both ? <p className="text-xs text-muted-foreground">{t.bothHelp}</p> : null}
        </fieldset>
        {hasLocal ? (
          <Alert variant="warning">
            <AlertDescription>{t.localWarning}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex items-center gap-3">
          <Button type="button" size="sm" disabled={state === "saving" || selected === saved} onClick={() => void save()}>
            {state === "saving" ? t.saving : t.save}
          </Button>
          {state === "saved" ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t.saved}
            </p>
          ) : null}
          {state === "failed" ? (
            <p className="text-sm text-destructive" role="alert">
              {t.failed}
            </p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

