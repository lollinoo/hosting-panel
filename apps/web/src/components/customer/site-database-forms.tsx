"use client";

import { useId, useState } from "react";
import {
  siteDatabaseFullName,
  type SiteDatabaseCreatedDto,
  type SiteDatabaseDto,
  type SiteDatabaseUserCreatedDto,
} from "@hosting-panel/contracts";
import { TempPasswordBody } from "@/components/admin/create-customer-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import {
  isValidDatabaseSuffix,
  postDatabaseName,
  resolveDatabaseFailureText,
  type DatabaseKind,
} from "@/components/customer/site-databases-api";

export interface AddDatabaseNameFormViewProps {
  kind: DatabaseKind;
  prefix: string;
  value: string;
  error: string | null;
  busy: boolean;
  errorInvalid?: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function AddDatabaseNameFormView({
  kind,
  prefix,
  value,
  error,
  busy,
  errorInvalid,
  onChange,
  onSubmit,
  onCancel,
}: AddDatabaseNameFormViewProps) {
  const m = useMessages();
  const uid = useId();
  const inputId = `${uid}-suffix`;
  const hintId = `${uid}-hint`;
  const previewId = `${uid}-preview`;
  const errorId = `${uid}-error`;

  const copy = kind === "database" ? m.site.database.databases.create : m.site.database.users.create;
  const isNameInvalid =
    errorInvalid ??
    ((value.length > 0 && !isValidDatabaseSuffix(value)) ||
      error === m.site.database.errors.VALIDATION_ERROR ||
      error === m.site.database.errors.ALREADY_EXISTS);
  const previewName = value ? siteDatabaseFullName(prefix, value) : `${prefix}_…`;
  const describedBy = error ? `${hintId} ${previewId} ${errorId}` : `${hintId} ${previewId}`;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="space-y-4"
      noValidate
    >
      <div className="space-y-1.5">
        <Label htmlFor={inputId}>{copy.label}</Label>
        <div className="flex h-8.5 items-stretch overflow-hidden rounded-md border border-input bg-surface focus-within:border-ring focus-within:ring-1 focus-within:ring-ring has-aria-invalid:border-down has-disabled:cursor-not-allowed has-disabled:opacity-50">
          <span className="inline-flex items-center border-r border-input bg-surface-2/50 px-3 font-mono text-caption text-muted select-none">
            {prefix}_
          </span>
          <Input
            id={inputId}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            disabled={busy}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-describedby={describedBy}
            aria-invalid={isNameInvalid ? "true" : undefined}
            className="h-full rounded-none border-0 font-mono shadow-none focus-visible:ring-0 disabled:opacity-100"
          />
        </div>
        <p id={hintId} className="text-caption text-muted">
          {copy.hint}
        </p>
        <p id={previewId} className="font-mono text-caption text-foreground">
          {format(copy.preview, { name: previewName })}
        </p>
        {error ? (
          <p id={errorId} role="alert" className="text-caption text-down">
            {error}
          </p>
        ) : null}
      </div>

      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {m.common.cancel}
        </Button>
        <Button type="submit" disabled={busy}>
          {busy ? copy.working : copy.submit}
        </Button>
      </div>
    </form>
  );
}

export function AddDatabaseNameForm({
  kind,
  prefix,
  basePath,
  csrfToken,
  onCreated,
  onUnresolved,
  onCancel,
}: {
  kind: DatabaseKind;
  prefix: string;
  basePath: string;
  csrfToken: string;
  onCreated: (created: SiteDatabaseCreatedDto | SiteDatabaseUserCreatedDto) => void;
  onUnresolved?: () => Promise<boolean>;
  onCancel: () => void;
}) {
  const m = useMessages();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [errorInvalid, setErrorInvalid] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async () => {
    const trimmed = value.trim();
    if (!isValidDatabaseSuffix(trimmed)) {
      setError(m.site.database.errors.VALIDATION_ERROR);
      setErrorInvalid(true);
      return;
    }
    setBusy(true);
    setError(null);
    setErrorInvalid(false);
    try {
      const res =
        kind === "database"
          ? await postDatabaseName(basePath, "database", trimmed, csrfToken)
          : await postDatabaseName(basePath, "user", trimmed, csrfToken);
      if (!res.ok) {
        setError(
          await resolveDatabaseFailureText(
            m,
            res.status,
            res.code,
            async () => (onUnresolved ? await onUnresolved() : true)
          )
        );
        setErrorInvalid(res.code === "VALIDATION_ERROR" || res.code === "ALREADY_EXISTS");
        return;
      }
      onCreated(res.data);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AddDatabaseNameFormView
      kind={kind}
      prefix={prefix}
      value={value}
      error={error}
      errorInvalid={errorInvalid}
      busy={busy}
      onChange={(next) => {
        setValue(next.toLowerCase());
        setError(null);
        setErrorInvalid(false);
      }}
      onSubmit={handleSubmit}
      onCancel={onCancel}
    />
  );
}

function ConfirmActionView({
  body,
  error,
  busy,
  confirmLabel,
  workingLabel,
  cancelLabel,
  destructive,
  onConfirm,
  onCancel,
}: {
  body: string;
  error: string | null;
  busy: boolean;
  confirmLabel: string;
  workingLabel: string;
  cancelLabel: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="space-y-4">
      <p className="text-body text-muted">{body}</p>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </Button>
        <Button
          type="button"
          variant={destructive ? "destructive" : "default"}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? workingLabel : confirmLabel}
        </Button>
      </div>
    </div>
  );
}

export function DeleteDatabaseForm({
  databaseName,
  error,
  busy,
  onConfirm,
  onCancel,
}: {
  databaseName: string;
  error: string | null;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  return (
    <ConfirmActionView
      body={format(m.site.database.databases.remove.body, { name: databaseName })}
      error={error}
      busy={busy}
      confirmLabel={m.site.database.databases.remove.confirm}
      workingLabel={m.site.database.databases.remove.working}
      cancelLabel={m.common.cancel}
      destructive
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export function DeleteDatabaseUserForm({
  userName,
  error,
  busy,
  onConfirm,
  onCancel,
}: {
  userName: string;
  error: string | null;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  return (
    <ConfirmActionView
      body={format(m.site.database.users.remove.body, { name: userName })}
      error={error}
      busy={busy}
      confirmLabel={m.site.database.users.remove.confirm}
      workingLabel={m.site.database.users.remove.working}
      cancelLabel={m.common.cancel}
      destructive
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export function ResetDatabasePasswordForm({
  userName: _userName,
  error,
  busy,
  onConfirm,
  onCancel,
}: {
  userName: string;
  error: string | null;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  return (
    <ConfirmActionView
      body={m.site.database.users.reset.body}
      error={error}
      busy={busy}
      confirmLabel={m.site.database.users.reset.confirm}
      workingLabel={m.site.database.users.reset.working}
      cancelLabel={m.common.cancel}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export function DatabasePasswordResult({
  userName,
  temporaryPassword,
  onDone,
}: {
  userName: string;
  temporaryPassword: string;
  onDone: () => void;
}) {
  const m = useMessages();
  return (
    <div className="space-y-4">
      <TempPasswordBody
        password={temporaryPassword}
        who={userName}
        t={m.site.database.users.created}
      />
      <div className="flex justify-end">
        <Button type="button" onClick={onDone}>
          {m.site.database.users.created.done}
        </Button>
      </div>
    </div>
  );
}

export function DatabaseAccessForm({
  userName,
  databases,
  selected,
  error,
  busy,
  onToggle,
  onSubmit,
  onCancel,
}: {
  userName: string;
  databases: readonly SiteDatabaseDto[];
  selected: readonly string[];
  error: string | null;
  busy: boolean;
  onToggle: (databaseName: string, checked: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  const selectedSet = new Set(selected);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="space-y-4"
    >
      <fieldset disabled={busy} className="space-y-2.5">
        <legend className="text-label font-medium text-text-2">
          {format(m.site.database.users.grants.hint, { name: userName })}
        </legend>
        {databases.length === 0 ? (
          <p className="text-body text-muted">{m.site.database.users.grants.noDatabases}</p>
        ) : (
          <div className="max-h-64 space-y-2 overflow-y-auto rounded-md border p-3">
            {databases.map((db) => {
              const checked = selectedSet.has(db.name);
              return (
                <label
                  key={db.name}
                  className="flex cursor-pointer items-center gap-2.5 text-body"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => onToggle(db.name, e.target.checked)}
                    className="h-4 w-4 rounded border-input"
                  />
                  <span className="font-mono text-caption">{db.name}</span>
                  {db.primary ? (
                    <Tag>{m.site.database.primaryBadge}</Tag>
                  ) : null}
                </label>
              );
            })}
          </div>
        )}
      </fieldset>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {m.common.cancel}
        </Button>
        <Button type="submit" disabled={busy || databases.length === 0}>
          {busy ? m.site.database.users.grants.working : m.site.database.users.grants.save}
        </Button>
      </div>
    </form>
  );
}
