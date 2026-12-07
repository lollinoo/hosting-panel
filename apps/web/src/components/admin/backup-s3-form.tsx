"use client";

import type { BackupSettingsDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import {
  backupFieldText,
  formatLocalHour,
  formatUtcHour,
  type BackupFieldErrors,
  type BackupFieldKey,
  type BackupFormDraft,
} from "@/components/admin/backup-settings-lib";

/** Confirmation dialog body when saving changes to endpoint, bucket, or prefix. */
export function ConfirmTargetChangeBody({
  busy,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useMessages().admin.backups;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t.save}</DialogTitle>
        <DialogDescription>{t.changeWarning}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
          {t.removeCancel}
        </Button>
        <Button type="button" disabled={busy} onClick={onConfirm}>
          {busy ? t.saving : t.save}
        </Button>
      </DialogFooter>
    </>
  );
}

/** Confirmation dialog body when removing the configured backup target. */
export function RemoveBackupTargetBody({
  busy,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useMessages().admin.backups;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t.removeTitle}</DialogTitle>
        <DialogDescription>{t.removeConfirm}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
          {t.removeCancel}
        </Button>
        <Button type="button" variant="destructive" disabled={busy} onClick={onConfirm}>
          {t.removeAction}
        </Button>
      </DialogFooter>
    </>
  );
}

/** The S3 destination's form: connection, schedule, retention, save and remove. The state and the requests are the page's. */
export function BackupS3Form({
  data,
  draft,
  fieldErrors,
  busy,
  targetChanged,
  onChange,
  onSubmit,
  onRemove,
}: {
  data: BackupSettingsDto;
  draft: BackupFormDraft;
  fieldErrors: BackupFieldErrors;
  busy: "save" | "remove" | "test" | null;
  targetChanged: boolean;
  onChange: (patch: Partial<BackupFormDraft>) => void;
  onSubmit: (e: React.FormEvent) => void;
  onRemove: () => void;
}) {
  const t = useMessages().admin.backups;
  const locale = useLocale();
  const DeleteIcon = ACTION_ICON.delete;

  const fieldErrorNode = (key: BackupFieldKey) => {
    const msgKey = fieldErrors[key];
    if (!msgKey) return null;
    const text = backupFieldText(t, msgKey);
    if (!text) return null;
    return (
      <p id={`backup-${key}-err`} className="text-caption text-down">
        {text}
      </p>
    );
  };

  return (
    <Panel
      title={t.s3Title}
      actions={
        data.configured ? (
          <Button type="button" variant="outline" disabled={busy !== null} onClick={onRemove}>
            <DeleteIcon aria-hidden />
            {t.removeButton}
          </Button>
        ) : undefined
      }
    >
      <div className="px-5 py-4">
        <form className="max-w-2xl space-y-4" onSubmit={onSubmit} noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="backup-endpoint">{t.endpoint}</Label>
            <Input
              id="backup-endpoint"
              value={draft.endpoint}
              onChange={(e) => onChange({ endpoint: e.target.value })}
              autoComplete="off"
              aria-invalid={!!fieldErrors.endpoint}
              aria-describedby={
                fieldErrors.endpoint
                  ? "backup-endpoint-hint backup-endpoint-err"
                  : "backup-endpoint-hint"
              }
            />
            <p id="backup-endpoint-hint" className="text-caption text-muted">
              {t.endpointHint}
            </p>
            {fieldErrorNode("endpoint")}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-region">{t.region}</Label>
            <Input
              id="backup-region"
              value={draft.region}
              onChange={(e) => onChange({ region: e.target.value })}
              autoComplete="off"
              aria-invalid={!!fieldErrors.region}
              aria-describedby={
                fieldErrors.region
                  ? "backup-region-hint backup-region-err"
                  : "backup-region-hint"
              }
            />
            <p id="backup-region-hint" className="text-caption text-muted">
              {t.regionHint}
            </p>
            {fieldErrorNode("region")}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-bucket">{t.bucket}</Label>
            <Input
              id="backup-bucket"
              value={draft.bucket}
              onChange={(e) => onChange({ bucket: e.target.value })}
              autoComplete="off"
              aria-invalid={!!fieldErrors.bucket}
              aria-describedby={fieldErrors.bucket ? "backup-bucket-err" : undefined}
            />
            {fieldErrorNode("bucket")}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-prefix">{t.prefix}</Label>
            <Input
              id="backup-prefix"
              value={draft.prefix}
              onChange={(e) => onChange({ prefix: e.target.value })}
              autoComplete="off"
              aria-invalid={!!fieldErrors.prefix}
              aria-describedby={
                fieldErrors.prefix
                  ? "backup-prefix-hint backup-prefix-err"
                  : "backup-prefix-hint"
              }
            />
            <p id="backup-prefix-hint" className="text-caption text-muted">
              {t.prefixHint}
            </p>
            {fieldErrorNode("prefix")}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-access-key">{t.accessKeyId}</Label>
            <Input
              id="backup-access-key"
              value={draft.accessKeyId}
              onChange={(e) => onChange({ accessKeyId: e.target.value })}
              autoComplete="off"
              aria-invalid={!!fieldErrors.accessKeyId}
              aria-describedby={fieldErrors.accessKeyId ? "backup-accessKeyId-err" : undefined}
            />
            {fieldErrorNode("accessKeyId")}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-secret">{t.secretAccessKey}</Label>
            <Input
              id="backup-secret"
              type="password"
              value={draft.secretAccessKey}
              onChange={(e) => onChange({ secretAccessKey: e.target.value })}
              autoComplete="new-password"
              placeholder={data.secretAccessKeySet ? t.secretKeep : undefined}
              aria-invalid={!!fieldErrors.secretAccessKey}
              aria-describedby={
                fieldErrors.secretAccessKey
                  ? "backup-secret-hint backup-secretAccessKey-err"
                  : "backup-secret-hint"
              }
            />
            <p id="backup-secret-hint" className="text-caption text-muted">
              {format(t.secretIs, {
                state: data.secretAccessKeySet ? t.secretSet : t.secretNotSet,
              })}
            </p>
            {fieldErrorNode("secretAccessKey")}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-hour">{t.hour}</Label>
            <NativeSelect
              id="backup-hour"
              wrapperClassName="max-w-md"
              value={draft.scheduleHourUtc}
              onChange={(e) => onChange({ scheduleHourUtc: Number(e.target.value) })}
              aria-invalid={!!fieldErrors.scheduleHourUtc}
              aria-describedby={
                fieldErrors.scheduleHourUtc ? "backup-scheduleHourUtc-err" : undefined
              }
            >
              {Array.from({ length: 24 }, (_, hour) => (
                <option key={hour} value={hour}>
                  {format(t.hourOption, {
                    utc: formatUtcHour(hour),
                    local: formatLocalHour(hour, locale),
                  })}
                </option>
              ))}
            </NativeSelect>
            {fieldErrorNode("scheduleHourUtc")}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-retention">{t.retention}</Label>
            <Input
              id="backup-retention"
              type="number"
              min={1}
              max={365}
              step={1}
              value={draft.retentionInput}
              onChange={(e) => onChange({ retentionInput: e.target.value })}
              aria-invalid={!!fieldErrors.retentionDays}
              aria-describedby={
                fieldErrors.retentionDays
                  ? "backup-retention-hint backup-retentionDays-err"
                  : "backup-retention-hint"
              }
            />
            <p id="backup-retention-hint" className="text-caption text-muted">
              {t.retentionHint}
            </p>
            {fieldErrorNode("retentionDays")}
          </div>

          {targetChanged && (
            <Alert variant="warning" role="status">
              <AlertDescription>{t.changeWarning}</AlertDescription>
            </Alert>
          )}

          <div className="flex justify-end">
            <Button type="submit" disabled={busy !== null}>
              {busy === "save" ? t.saving : t.save}
            </Button>
          </div>
        </form>
      </div>
    </Panel>
  );
}
