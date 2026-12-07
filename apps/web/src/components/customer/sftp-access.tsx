"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  SITE_SFTP_MAX_USERS,
  type SiteSftpDto,
  type SiteSftpPasswordResetDto,
  type SiteSftpUserCreatedDto,
  type SiteSftpUserDto,
} from "@hosting-panel/contracts";
import { TempPasswordBody } from "@/components/admin/create-customer-dialog";
import { guardDialogClose } from "@/components/customer/file-dialogs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { CopyValue } from "@/components/app-stacks/copy-value";
import { Facts } from "@/components/ui/facts";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatDate } from "@/lib/file-browser";

const SFTP_SHORT_NAME_RE = /^[a-z0-9]{1,16}$/;

/** Validates the customer-chosen short suffix for a site SFTP user name. */
export function isValidSftpName(name: string): boolean {
  return SFTP_SHORT_NAME_RE.test(name);
}

/** Maps an SFTP API error code to plain customer-facing copy. */
export function sftpErrorText(m: Messages, code: string): string {
  const sftpErrors = m.site.files.sftp.errors as Record<string, string>;
  if (Object.hasOwn(sftpErrors, code)) return sftpErrors[code]!;
  if (code === "NOT_SUPPORTED") return m.site.files.sftp.unavailable;
  if (code === "OPERATION_AMBIGUOUS") return m.site.files.errors.OPERATION_AMBIGUOUS;
  if (code === "UNAUTHENTICATED") return m.site.files.errors.UNAUTHENTICATED;
  return errorMessage(m, code);
}

/** Builds the request body expected by POST /sftp/users. */
export function createSftpUserBody(name: string): { name: string } {
  return { name };
}

/** Sends the create SFTP user request with the CSRF header and schema-valid body. */
export function postSftpUser(basePath: string, csrfToken: string, name: string): Promise<Response> {
  return fetch(`${basePath}/users`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify(createSftpUserBody(name)),
  });
}

export interface AddSftpUserError {
  message: string;
  fieldInvalid: boolean;
}

/** Maps an add-user error code to its message and whether the name input caused it. */
export function toAddSftpUserError(m: Messages, code: string): AddSftpUserError {
  return {
    message: sftpErrorText(m, code),
    fieldInvalid: code === "VALIDATION_ERROR" || code === "ALREADY_EXISTS",
  };
}

export async function readErrorCode(res: Response): Promise<string> {
  if (res.status === 502 || res.status === 504) return "OPERATION_AMBIGUOUS";
  const json = (await res.json().catch(() => null)) as { error?: { code?: string; details?: { reason?: string }[] } } | null;
  return refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason);
}

type SftpDialog =
  | { kind: "add" }
  | { kind: "reset"; user: SiteSftpUserDto }
  | { kind: "delete"; user: SiteSftpUserDto }
  | { kind: "shownOnce"; title: string; username: string; password: string }
  | null;

export interface AddSftpUserFormProps {
  onSubmit: (name: string) => Promise<AddSftpUserError | null>;
  onCancel: () => void;
}

export interface AddSftpUserFormViewProps {
  name: string;
  busy: boolean;
  error: string | null;
  errorInvalid?: boolean;
  inputId: string;
  hintId: string;
  errorId: string;
  onNameChange: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onCancel: () => void;
}

/** Pure view for AddSftpUserForm so tests can verify input accessibility states directly. */
export function AddSftpUserFormView({
  name,
  busy,
  error,
  errorInvalid,
  inputId,
  hintId,
  errorId,
  onNameChange,
  onSubmit,
  onCancel,
}: AddSftpUserFormViewProps) {
  const t = useMessages().site.files.sftp;
  const cancelLabel = useMessages().site.files.cancel;
  const invalid = Boolean(errorInvalid) || (name.length > 0 && !isValidSftpName(name));
  const describedBy = error ? `${hintId} ${errorId}` : hintId;

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t.create.title}</DialogTitle>
        <DialogDescription className="sr-only">{t.create.hint}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor={inputId}>{t.create.label}</Label>
        <Input
          id={inputId}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={describedBy}
          value={name}
          onChange={(e) => onNameChange(e.target.value.toLowerCase())}
          autoComplete="off"
          autoFocus
        />
        <p id={hintId} className="text-caption text-muted">
          {t.create.hint}
        </p>
      </div>
      {error && (
        <Alert id={errorId} variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </Button>
        <Button type="submit" disabled={busy || name.length === 0}>
          {busy ? t.create.working : t.create.submit}
        </Button>
      </div>
    </form>
  );
}

export function AddSftpUserForm({ onSubmit, onCancel }: AddSftpUserFormProps) {
  const t = useMessages().site.files.sftp;
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AddSftpUserError | null>(null);

  function handleNameChange(value: string) {
    setName(value);
    setError(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!isValidSftpName(name)) {
      setError({ message: t.errors.VALIDATION_ERROR, fieldInvalid: true });
      return;
    }
    setBusy(true);
    setError(null);
    const err = await onSubmit(name);
    if (err !== null) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <AddSftpUserFormView
      name={name}
      busy={busy}
      error={error?.message ?? null}
      errorInvalid={error?.fieldInvalid ?? false}
      inputId={inputId}
      hintId={hintId}
      errorId={errorId}
      onNameChange={handleNameChange}
      onSubmit={handleSubmit}
      onCancel={onCancel}
    />
  );
}

export interface ResetSftpPasswordFormProps {
  username: string;
  onConfirm: () => Promise<string | null>;
  onCancel: () => void;
}

export function ResetSftpPasswordForm({
  username,
  onConfirm,
  onCancel,
}: ResetSftpPasswordFormProps) {
  const t = useMessages().site.files.sftp;
  const cancelLabel = useMessages().site.files.cancel;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    const msg = await onConfirm();
    if (msg !== null) {
      setError(msg);
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle>{format(t.reset.title, { name: username })}</DialogTitle>
        <DialogDescription>{t.reset.body}</DialogDescription>
      </DialogHeader>
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </Button>
        <Button type="button" onClick={handleConfirm} disabled={busy}>
          {busy ? t.reset.working : t.reset.confirm}
        </Button>
      </div>
    </div>
  );
}

export interface DeleteSftpUserFormProps {
  username: string;
  onConfirm: () => Promise<string | null>;
  onCancel: () => void;
}

export function DeleteSftpUserForm({
  username,
  onConfirm,
  onCancel,
}: DeleteSftpUserFormProps) {
  const t = useMessages().site.files.sftp;
  const cancelLabel = useMessages().site.files.cancel;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    const msg = await onConfirm();
    if (msg !== null) {
      setError(msg);
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle>{format(t.remove.title, { name: username })}</DialogTitle>
        <DialogDescription>{format(t.remove.body, { name: username })}</DialogDescription>
      </DialogHeader>
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </Button>
        <Button type="button" variant="destructive" onClick={handleConfirm} disabled={busy}>
          {busy ? t.remove.working : t.remove.confirm}
        </Button>
      </div>
    </div>
  );
}

export interface SftpPasswordResultProps {
  title: string;
  username: string;
  password: string;
  onDone: () => void;
}

export function SftpPasswordResult({
  title,
  username,
  password,
  onDone,
}: SftpPasswordResultProps) {
  const t = useMessages().site.files.sftp.created;

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="font-mono text-foreground">{username}</DialogDescription>
      </DialogHeader>
      <TempPasswordBody password={password} who={username} t={t} />
      <div className="flex justify-end">
        <Button type="button" onClick={onDone}>
          {t.done}
        </Button>
      </div>
    </div>
  );
}

/** Customer view of site SFTP connection details, user list, and one-time credentials. */
export function SftpAccess({
  basePath,
  csrfToken,
  initial,
}: {
  basePath: string;
  csrfToken: string;
  initial: SiteSftpDto;
}) {
  const m = useMessages();
  const t = m.site.files.sftp;
  const locale = useLocale();
  const [sftp, setSftp] = useState<SiteSftpDto>(initial);
  const [dialog, setDialog] = useState<SftpDialog>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const addBtnRef = useRef<HTMLButtonElement | null>(null);
  const usersHeadingRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function refreshState() {
    try {
      const res = await fetch(basePath, { cache: "no-store" });
      if (!res.ok || !mountedRef.current) return;
      const json = (await res.json().catch(() => null)) as { data?: SiteSftpDto } | null;
      if (json?.data && mountedRef.current) {
        setSftp(json.data);
      }
    } catch {
      // Background reconciliation failed cleanly; existing view remains intact.
    }
  }

  async function handleAddUser(name: string): Promise<AddSftpUserError | null> {
    busyRef.current = true;
    try {
      const res = await postSftpUser(basePath, csrfToken, name);
      if (!res.ok) {
        const code = await readErrorCode(res);
        if (res.status === 502 || res.status === 504) void refreshState();
        return toAddSftpUserError(m, code);
      }
      const json = (await res.json().catch(() => null)) as { data?: SiteSftpUserCreatedDto } | null;
      if (!json?.data) {
        return toAddSftpUserError(m, "INTERNAL_ERROR");
      }
      if (!mountedRef.current) return null;
      const created = json.data;
      setSftp((prev) => ({
        ...prev,
        users: [...prev.users, created.user],
      }));
      setDialog({
        kind: "shownOnce",
        title: t.created.title,
        username: created.user.username,
        password: created.temporaryPassword,
      });
      return null;
    } catch {
      return { message: errorMessage(m, "NETWORK_ERROR"), fieldInvalid: false };
    } finally {
      busyRef.current = false;
    }
  }

  async function handleResetPassword(user: SiteSftpUserDto): Promise<string | null> {
    busyRef.current = true;
    try {
      const res = await fetch(`${basePath}/users/${encodeURIComponent(user.id)}/reset-password`, {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
      });
      if (!res.ok) {
        const code = await readErrorCode(res);
        if (res.status === 502 || res.status === 504) void refreshState();
        return sftpErrorText(m, code);
      }
      const json = (await res.json().catch(() => null)) as { data?: SiteSftpPasswordResetDto } | null;
      if (!json?.data) {
        return sftpErrorText(m, "INTERNAL_ERROR");
      }
      if (!mountedRef.current) return null;
      const nowIso = new Date().toISOString();
      setSftp((prev) => ({
        ...prev,
        users: prev.users.map((u) => (u.id === user.id ? { ...u, passwordChangedAt: nowIso } : u)),
      }));
      setDialog({
        kind: "shownOnce",
        title: t.reset.doneTitle,
        username: user.username,
        password: json.data.temporaryPassword,
      });
      return null;
    } catch {
      return errorMessage(m, "NETWORK_ERROR");
    } finally {
      busyRef.current = false;
    }
  }

  async function handleDeleteUser(user: SiteSftpUserDto): Promise<string | null> {
    busyRef.current = true;
    try {
      const res = await fetch(`${basePath}/users/${encodeURIComponent(user.id)}`, {
        method: "DELETE",
        headers: { "X-CSRF-Token": csrfToken },
      });
      if (!res.ok) {
        const code = await readErrorCode(res);
        if (res.status === 502 || res.status === 504) void refreshState();
        return sftpErrorText(m, code);
      }
      if (!mountedRef.current) return null;
      setSftp((prev) => ({
        ...prev,
        users: prev.users.filter((u) => u.id !== user.id),
      }));
      setDialog(null);
      return null;
    } catch {
      return errorMessage(m, "NETWORK_ERROR");
    } finally {
      busyRef.current = false;
    }
  }

  if (!sftp.available) {
    return (
      <div className="space-y-4">
        <p className="text-body text-muted">{t.intro}</p>
        <Alert role="status">
          <AlertDescription>{t.unavailable}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const atLimit = sftp.users.length >= SITE_SFTP_MAX_USERS;
  const hasDetails = sftp.host !== null && sftp.port !== null;
  const value = (text: string, what: string) => (
    <span className="flex flex-wrap items-center gap-2">
      <span className="select-all break-all font-mono text-body font-normal">{text}</span>
      <CopyValue value={text} label={what} />
    </span>
  );

  return (
    <div className="space-y-6">
      <p className="text-body text-muted">{t.intro}</p>

      <Panel title={t.details}>
        {hasDetails ? (
          <Facts
            items={[
              { label: t.protocol, value: "SFTP" },
              { label: t.host, value: value(sftp.host!, t.host) },
              { label: t.port, value: value(String(sftp.port!), t.port) },
            ]}
          />
        ) : null}
        <div className="space-y-3 px-5 py-4">
          {!hasDetails && (
            <p role="status" className="text-body text-muted">
              {t.detailsUnavailable}
            </p>
          )}
          <p className="text-caption text-muted">{t.usernameHint}</p>
          {sftp.hostKeyFingerprint !== null && (
            <details className="rounded-md border bg-surface-2 p-3 text-body">
              <summary className="cursor-pointer font-medium">{t.fingerprintTitle}</summary>
              <p className="mt-2 text-muted">{t.fingerprintBody}</p>
              <code className="mt-2 block select-all break-all font-mono text-caption">{sftp.hostKeyFingerprint}</code>
            </details>
          )}
        </div>
      </Panel>

      <Panel
        title={<span ref={usersHeadingRef} tabIndex={-1} className="outline-none">{t.users}</span>}
        description={format(t.count, { count: sftp.users.length, max: SITE_SFTP_MAX_USERS })}
        actions={
          <Button
            ref={addBtnRef}
            type="button"
            disabled={atLimit}
            onClick={(e) => {
              triggerRef.current = e.currentTarget;
              setDialog({ kind: "add" });
            }}
          >
            <ACTION_ICON.add aria-hidden />
            {t.add}
          </Button>
        }
      >
        {atLimit && (
          <p role="status" className="px-5 py-4 text-body text-muted">
            {format(t.limit, { max: SITE_SFTP_MAX_USERS })}
          </p>
        )}

        {sftp.users.length === 0 ? (
          <div className="px-5 py-4">
            <EmptyState title={t.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.name}</TableHead>
                <TableHead className="hidden text-right sm:table-cell">{t.createdAt}</TableHead>
                <TableHead className="hidden text-right sm:table-cell">{t.passwordChanged}</TableHead>
                <TableHead className="w-12 text-right">
                  <span className="sr-only">{t.actions}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sftp.users.map((user) => (
                <TableRow key={user.id}>
                  <TableCell className="font-mono">{user.username}</TableCell>
                  <TableCell className="hidden text-right tabular-nums text-muted sm:table-cell">{formatDate(user.createdAt, locale)}</TableCell>
                  <TableCell className="hidden text-right tabular-nums text-muted sm:table-cell">{formatDate(user.passwordChangedAt, locale)}</TableCell>
                  <TableCell className="w-12 text-right">
                    <RowActions label={format(t.actionsFor, { name: user.username })}>
                      <RowActionsItem icon={ACTION_ICON.password} onSelect={() => setDialog({ kind: "reset", user })}>
                        {t.reset.action}
                      </RowActionsItem>
                      <RowActionsSeparator />
                      <RowActionsItem icon={ACTION_ICON.delete} tone="destructive" onSelect={() => setDialog({ kind: "delete", user })}>
                        {t.remove.action}
                      </RowActionsItem>
                    </RowActions>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Dialog
        open={dialog !== null}
        onOpenChange={guardDialogClose(
          () => busyRef.current,
          (open) => {
            if (!open) setDialog(null);
          },
        )}
      >
        <DialogContent
          onCloseAutoFocus={(e) => {
            // A dialog a row's menu opened sends focus back to that row's three dots.
            if (!triggerRef.current) {
              returnFocusToRowActions(e);
              if (e.defaultPrevented) return;
            }
            e.preventDefault();
            const target = triggerRef.current;
            if (target && target.isConnected && !target.disabled) {
              target.focus();
            } else if (
              addBtnRef.current &&
              addBtnRef.current.isConnected &&
              !addBtnRef.current.disabled
            ) {
              addBtnRef.current.focus();
            } else {
              usersHeadingRef.current?.focus();
            }
            triggerRef.current = null;
          }}
        >
          {dialog?.kind === "add" && (
            <AddSftpUserForm onSubmit={handleAddUser} onCancel={() => setDialog(null)} />
          )}
          {dialog?.kind === "reset" && (
            <ResetSftpPasswordForm
              username={dialog.user.username}
              onConfirm={() => handleResetPassword(dialog.user)}
              onCancel={() => setDialog(null)}
            />
          )}
          {dialog?.kind === "delete" && (
            <DeleteSftpUserForm
              username={dialog.user.username}
              onConfirm={() => handleDeleteUser(dialog.user)}
              onCancel={() => setDialog(null)}
            />
          )}
          {dialog?.kind === "shownOnce" && (
            <SftpPasswordResult
              title={dialog.title}
              username={dialog.username}
              password={dialog.password}
              onDone={() => setDialog(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
