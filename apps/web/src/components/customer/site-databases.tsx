"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useCallback, useRef, useState } from "react";
import type {
  SiteDatabaseCreatedDto,
  SiteDatabasePasswordResetDto,
  SiteDatabasesDto,
  SiteDatabaseUserCreatedDto,
  SiteDatabaseUserDto,
} from "@hosting-panel/contracts";
import { guardDialogClose } from "@/components/customer/file-dialogs";
import {
  AddDatabaseNameForm,
  DatabaseAccessForm,
  DatabasePasswordResult,
  DeleteDatabaseForm,
  DeleteDatabaseUserForm,
  ResetDatabasePasswordForm,
} from "@/components/customer/site-database-forms";
import {
  diffDatabaseAccess,
  fetchSiteDatabasesState,
  openPhpMyAdmin,
  requestJson,
  resolveDatabaseFailureText,
  setDatabaseAccess,
} from "@/components/customer/site-databases-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyValue } from "@/components/app-stacks/copy-value";
import { ACTION_ICON } from "@/components/ui/action-icons";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatSize } from "@/lib/file-browser";

export {
  PHPMYADMIN_OPEN_TIMEOUT_MS,
  databaseErrorText,
  diffDatabaseAccess,
  fetchSiteDatabasesState,
  isValidDatabaseSuffix,
  openPhpMyAdmin,
  postDatabaseName,
  requestJson,
  resolveDatabaseFailureText,
  setDatabaseAccess,
  toAddDatabaseNameError,
} from "@/components/customer/site-databases-api";
export type {
  DatabaseKind,
  DatabaseRequestResult,
  PhpMyAdminWindowHandle,
} from "@/components/customer/site-databases-api";
export {
  AddDatabaseNameForm,
  AddDatabaseNameFormView,
  DatabaseAccessForm,
  DatabasePasswordResult,
  DeleteDatabaseForm,
  DeleteDatabaseUserForm,
  ResetDatabasePasswordForm,
} from "@/components/customer/site-database-forms";
export type {
  AddDatabaseNameFormViewProps,
} from "@/components/customer/site-database-forms";

type ModalState =
  | { kind: "addDatabase" }
  | { kind: "addUser" }
  | { kind: "deleteDatabase"; databaseName: string }
  | { kind: "deleteUser"; userName: string }
  | { kind: "resetPassword"; userName: string }
  | { kind: "grants"; userName: string; selected: string[] }
  | { kind: "password"; title: string; userName: string; temporaryPassword: string };

export interface SiteDatabasesProps {
  siteId?: string;
  orgId?: string;
  basePath?: string;
  initial: SiteDatabasesDto;
  csrfToken: string;
}

export function SiteDatabases({ siteId = "", orgId = "", basePath, initial, csrfToken }: SiteDatabasesProps) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const locale = useLocale();
  const resolvedBasePath =
    basePath ?? `${visitPath}/api/bff/orgs/${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(siteId)}`;

  const [state, setState] = useState<SiteDatabasesDto>(initial);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalBusy, setModalBusy] = useState(false);
  const [pmaBusy, setPmaBusy] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const addDbBtnRef = useRef<HTMLButtonElement | null>(null);
  const addUserBtnRef = useRef<HTMLButtonElement | null>(null);

  const extraDbCount = state.databases.filter((d) => !d.primary).length;
  const extraUserCount = state.users.filter((u) => !u.primary).length;
  const atDbLimit = extraDbCount >= state.limits.databases;
  const atUserLimit = extraUserCount >= state.limits.users;

  const restoreFocus = useCallback((fallback?: HTMLElement | null) => {
    const target = returnFocusRef.current?.isConnected ? returnFocusRef.current : fallback;
    returnFocusRef.current = null;
    if (target) {
      requestAnimationFrame(() => target.focus());
    }
  }, []);

  const openModal = useCallback((next: ModalState) => {
    // A menu item is gone once the menu closes: the row's own trigger gets focus back (returnFocusToRowActions).
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      !document.activeElement.closest('[role="menu"]')
    ) {
      returnFocusRef.current = document.activeElement;
    }
    setModalError(null);
    setModal(next);
  }, []);

  const closeModal = useCallback(
    (fallback?: HTMLElement | null) => {
      setModal(null);
      setModalError(null);
      restoreFocus(fallback);
    },
    [restoreFocus]
  );

  const refreshState = useCallback(async (): Promise<boolean> => {
    const next = await fetchSiteDatabasesState(resolvedBasePath);
    if (!next) {
      return false;
    }
    setState(next);
    return true;
  }, [resolvedBasePath]);

  const handleOpenPhpMyAdmin = async () => {
    if (pmaBusy) return;
    setPageError(null);
    // Open the new window synchronously inside the click so popup blockers allow it.
    const win = window.open("", "_blank");
    if (!win) {
      setPageError(m.site.database.phpmyadmin.popupBlocked);
      return;
    }
    setPmaBusy(true);
    try {
      const result = await openPhpMyAdmin(resolvedBasePath, csrfToken, win);
      if (!result.ok) {
        setPageError(
          await resolveDatabaseFailureText(m, result.status, result.code, refreshState)
        );
      }
    } finally {
      setPmaBusy(false);
    }
  };

  const handleDeleteDatabase = async (databaseName: string) => {
    setModalBusy(true);
    setModalError(null);
    try {
      const res = await requestJson<void>(
        `${resolvedBasePath}/databases/${encodeURIComponent(databaseName)}`,
        {
          method: "DELETE",
          headers: { "X-CSRF-Token": csrfToken },
        }
      );
      if (!res.ok) {
        setModalError(await resolveDatabaseFailureText(m, res.status, res.code, refreshState));
        return;
      }
      setState((prev) => ({
        ...prev,
        databases: prev.databases.filter((d) => d.name !== databaseName),
        users: prev.users.map((u) => ({
          ...u,
          databases: u.databases.filter((d) => d !== databaseName),
        })),
      }));
      closeModal(addDbBtnRef.current);
    } finally {
      setModalBusy(false);
    }
  };

  const handleDeleteUser = async (userName: string) => {
    setModalBusy(true);
    setModalError(null);
    try {
      const res = await requestJson<void>(
        `${resolvedBasePath}/database-users/${encodeURIComponent(userName)}`,
        {
          method: "DELETE",
          headers: { "X-CSRF-Token": csrfToken },
        }
      );
      if (!res.ok) {
        setModalError(await resolveDatabaseFailureText(m, res.status, res.code, refreshState));
        return;
      }
      setState((prev) => ({
        ...prev,
        users: prev.users.filter((u) => u.name !== userName),
      }));
      closeModal(addUserBtnRef.current);
    } finally {
      setModalBusy(false);
    }
  };

  const handleResetPassword = async (userName: string) => {
    setModalBusy(true);
    setModalError(null);
    try {
      const res = await requestJson<SiteDatabasePasswordResetDto>(
        `${resolvedBasePath}/database-users/${encodeURIComponent(userName)}/reset-password`,
        {
          method: "POST",
          headers: { "X-CSRF-Token": csrfToken },
        }
      );
      if (!res.ok) {
        setModalError(await resolveDatabaseFailureText(m, res.status, res.code, refreshState));
        return;
      }
      setModal({
        kind: "password",
        title: m.site.database.users.reset.doneTitle,
        userName,
        temporaryPassword: res.data.temporaryPassword,
      });
    } finally {
      setModalBusy(false);
    }
  };

  const handleSaveGrants = async (userName: string, selected: readonly string[]) => {
    const existing = state.users.find((u) => u.name === userName);
    if (!existing) {
      closeModal(addUserBtnRef.current);
      return;
    }
    const { toGrant, toRevoke } = diffDatabaseAccess(existing.databases, selected);
    if (toGrant.length === 0 && toRevoke.length === 0) {
      closeModal();
      return;
    }

    setModalBusy(true);
    setModalError(null);
    let appliedCount = 0;
    try {
      const steps: Array<{ db: string; grant: boolean }> = [
        ...toGrant.map((db) => ({ db, grant: true })),
        ...toRevoke.map((db) => ({ db, grant: false })),
      ];
      for (const step of steps) {
        const res = await setDatabaseAccess(
          resolvedBasePath,
          userName,
          step.db,
          step.grant,
          csrfToken
        );
        if (!res.ok) {
          const prefixText = appliedCount > 0 ? m.site.database.users.grants.partial : undefined;
          setModalError(
            await resolveDatabaseFailureText(m, res.status, res.code, refreshState, prefixText)
          );
          return;
        }
        appliedCount += 1;
      }
      const order = new Set(selected);
      const nextDatabases = state.databases.map((d) => d.name).filter((name) => order.has(name));
      setState((prev) => ({
        ...prev,
        users: prev.users.map((u) => (u.name === userName ? { ...u, databases: nextDatabases } : u)),
      }));
      closeModal();
    } finally {
      setModalBusy(false);
    }
  };

  const primaryDb = state.databases.find((d) => d.primary);
  const primaryUser = state.users.find((u) => u.primary);
  const databaseActions = state.databases.some((d) => !d.primary);
  const userActions = state.users.some((u) => !u.primary);
  const connection = m.site.database.connection;

  return (
    <div className="space-y-6">
      {pageError ? (
        <Alert variant="destructive">
          <AlertDescription>{pageError}</AlertDescription>
        </Alert>
      ) : null}

      {primaryDb || primaryUser ? (
        <Panel title={connection.heading} description={connection.description}>
          <p className="border-b px-5 py-3 text-caption text-muted">{m.site.database.primaryNote}</p>
          <Facts
            items={[
              ...(primaryDb
                ? [
                    {
                      label: connection.database,
                      value: (
                        <span className="flex flex-wrap items-center gap-2">
                          <code className="font-mono text-body">{primaryDb.name}</code>
                          <CopyValue value={primaryDb.name} label={connection.database} />
                        </span>
                      ),
                    },
                  ]
                : []),
              ...(primaryUser
                ? [
                    {
                      label: connection.user,
                      value: (
                        <span className="flex flex-wrap items-center gap-2">
                          <code className="font-mono text-body">{primaryUser.name}</code>
                          <CopyValue value={primaryUser.name} label={connection.user} />
                        </span>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </Panel>
      ) : null}

      <Panel
        title={m.site.database.databases.heading}
        description={format(m.site.database.databases.count, {
          count: extraDbCount,
          max: state.limits.databases,
        })}
        actions={
          <Button
            ref={addDbBtnRef}
            type="button"
            onClick={() => openModal({ kind: "addDatabase" })}
            disabled={atDbLimit}
          >
            <ACTION_ICON.add aria-hidden />
            {m.site.database.databases.add}
          </Button>
        }
      >
        <div className="space-y-1 border-b px-5 py-3 text-caption text-muted">
          <p>{m.site.database.intro}</p>
          <p>{format(m.site.database.prefixNote, { prefix: state.prefix })}</p>
          {atDbLimit ? <p>{format(m.site.database.databases.limit, { max: state.limits.databases })}</p> : null}
        </div>
        {state.databases.length === 0 ? (
          <div className="p-5">
            <EmptyState title={m.site.database.databases.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{m.site.database.name}</TableHead>
                <TableHead className="text-right">{m.site.database.databases.size}</TableHead>
                {databaseActions ? (
                  <TableHead className="w-12 text-right">
                    <span className="sr-only">{m.site.database.actions}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.databases.map((db) => (
                <TableRow key={db.name}>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="font-mono text-caption">{db.name}</code>
                      {db.primary ? <Tag>{m.site.database.primaryBadge}</Tag> : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums text-muted">
                    {formatSize(db.sizeBytes, locale)}
                  </TableCell>
                  {databaseActions ? (
                    <TableCell className="w-12 text-right">
                      {db.primary ? null : (
                        <RowActions label={format(m.site.database.databases.actionsFor, { name: db.name })}>
                          <RowActionsItem
                            icon={ACTION_ICON.delete}
                            tone="destructive"
                            onSelect={() => openModal({ kind: "deleteDatabase", databaseName: db.name })}
                          >
                            {m.site.database.databases.remove.action}
                          </RowActionsItem>
                        </RowActions>
                      )}
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Panel
        title={m.site.database.users.heading}
        description={format(m.site.database.users.count, {
          count: extraUserCount,
          max: state.limits.users,
        })}
        actions={
          <Button
            ref={addUserBtnRef}
            type="button"
            onClick={() => openModal({ kind: "addUser" })}
            disabled={atUserLimit}
          >
            <ACTION_ICON.add aria-hidden />
            {m.site.database.users.add}
          </Button>
        }
      >
        {atUserLimit ? (
          <p className="px-5 py-3 text-caption text-muted">
            {format(m.site.database.users.limit, { max: state.limits.users })}
          </p>
        ) : null}
        {state.users.length === 0 ? (
          <div className="p-5">
            <EmptyState title={m.site.database.users.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{m.site.database.name}</TableHead>
                <TableHead className="hidden sm:table-cell">{m.site.database.users.access}</TableHead>
                {userActions ? (
                  <TableHead className="w-12 text-right">
                    <span className="sr-only">{m.site.database.actions}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.users.map((u: SiteDatabaseUserDto) => (
                <TableRow key={u.name}>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="font-mono text-caption">{u.name}</code>
                      {u.primary ? <Tag>{m.site.database.primaryBadge}</Tag> : null}
                    </div>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {u.databases.length === 0 ? (
                      <span className="text-caption text-muted">{m.site.database.users.noAccess}</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {u.databases.map((dbName) => (
                          <code key={dbName} className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-caption">
                            {dbName}
                          </code>
                        ))}
                      </div>
                    )}
                  </TableCell>
                  {userActions ? (
                    <TableCell className="w-12 text-right">
                      {u.primary ? null : (
                        <RowActions label={format(m.site.database.users.actionsFor, { name: u.name })}>
                          <RowActionsItem
                            icon={ACTION_ICON.database}
                            onSelect={() =>
                              openModal({
                                kind: "grants",
                                userName: u.name,
                                selected: [...u.databases],
                              })
                            }
                          >
                            {m.site.database.users.grants.action}
                          </RowActionsItem>
                          <RowActionsItem
                            icon={ACTION_ICON.password}
                            onSelect={() => openModal({ kind: "resetPassword", userName: u.name })}
                          >
                            {m.site.database.users.reset.action}
                          </RowActionsItem>
                          <RowActionsSeparator />
                          <RowActionsItem
                            icon={ACTION_ICON.delete}
                            tone="destructive"
                            onSelect={() => openModal({ kind: "deleteUser", userName: u.name })}
                          >
                            {m.site.database.users.remove.action}
                          </RowActionsItem>
                        </RowActions>
                      )}
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Panel
        title={m.site.database.phpmyadmin.heading}
        actions={
          state.phpMyAdminAvailable ? (
            <Button type="button" onClick={handleOpenPhpMyAdmin} disabled={pmaBusy}>
              <ACTION_ICON.external aria-hidden />
              {pmaBusy ? m.site.database.phpmyadmin.opening : m.site.database.phpmyadmin.open}
              <span className="sr-only"> {m.site.opensNewTab}</span>
            </Button>
          ) : null
        }
      >
        <div className="space-y-3 px-5 py-4">
          <p className="text-body text-muted">{m.site.database.phpmyadmin.body}</p>
          <Alert variant="warn">
            <AlertDescription>{m.site.database.phpmyadmin.warning}</AlertDescription>
          </Alert>
          <p className="text-caption text-muted">{m.site.database.phpmyadmin.importNote}</p>
          {state.phpMyAdminAvailable ? null : (
            <p className="text-body text-muted">{m.site.database.phpmyadmin.unavailable}</p>
          )}
        </div>
      </Panel>

      <Dialog
        open={modal !== null}
        onOpenChange={guardDialogClose(
          () => modalBusy,
          (open) => {
            if (!open) closeModal();
          }
        )}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          {modal?.kind === "addDatabase" ? (
            <>
              <DialogHeader>
                <DialogTitle>{m.site.database.databases.create.title}</DialogTitle>
                <DialogDescription className="sr-only">
                  {m.site.database.databases.create.hint}
                </DialogDescription>
              </DialogHeader>
              <AddDatabaseNameForm
                kind="database"
                prefix={state.prefix}
                basePath={resolvedBasePath}
                csrfToken={csrfToken}
                onCreated={(created) => {
                  const createdDb = created as SiteDatabaseCreatedDto;
                  setState((prev) => ({
                    ...prev,
                    databases: [...prev.databases, createdDb.database],
                  }));
                  closeModal();
                }}
                onUnresolved={refreshState}
                onCancel={() => closeModal()}
              />
            </>
          ) : null}

          {modal?.kind === "addUser" ? (
            <>
              <DialogHeader>
                <DialogTitle>{m.site.database.users.create.title}</DialogTitle>
                <DialogDescription className="sr-only">
                  {m.site.database.users.create.hint}
                </DialogDescription>
              </DialogHeader>
              <AddDatabaseNameForm
                kind="user"
                prefix={state.prefix}
                basePath={resolvedBasePath}
                csrfToken={csrfToken}
                onCreated={(created) => {
                  const createdUser = created as SiteDatabaseUserCreatedDto;
                  setState((prev) => ({
                    ...prev,
                    users: [...prev.users, createdUser.user],
                  }));
                  setModal({
                    kind: "password",
                    title: m.site.database.users.created.title,
                    userName: createdUser.user.name,
                    temporaryPassword: createdUser.temporaryPassword,
                  });
                }}
                onUnresolved={refreshState}
                onCancel={() => closeModal()}
              />
            </>
          ) : null}

          {modal?.kind === "deleteDatabase" ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {format(m.site.database.databases.remove.title, { name: modal.databaseName })}
                </DialogTitle>
                <DialogDescription className="sr-only">
                  {format(m.site.database.databases.remove.body, { name: modal.databaseName })}
                </DialogDescription>
              </DialogHeader>
              <DeleteDatabaseForm
                databaseName={modal.databaseName}
                error={modalError}
                busy={modalBusy}
                onConfirm={() => handleDeleteDatabase(modal.databaseName)}
                onCancel={() => closeModal()}
              />
            </>
          ) : null}

          {modal?.kind === "deleteUser" ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {format(m.site.database.users.remove.title, { name: modal.userName })}
                </DialogTitle>
                <DialogDescription className="sr-only">
                  {format(m.site.database.users.remove.body, { name: modal.userName })}
                </DialogDescription>
              </DialogHeader>
              <DeleteDatabaseUserForm
                userName={modal.userName}
                error={modalError}
                busy={modalBusy}
                onConfirm={() => handleDeleteUser(modal.userName)}
                onCancel={() => closeModal()}
              />
            </>
          ) : null}

          {modal?.kind === "resetPassword" ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {format(m.site.database.users.reset.title, { name: modal.userName })}
                </DialogTitle>
                <DialogDescription className="sr-only">
                  {m.site.database.users.reset.body}
                </DialogDescription>
              </DialogHeader>
              <ResetDatabasePasswordForm
                userName={modal.userName}
                error={modalError}
                busy={modalBusy}
                onConfirm={() => handleResetPassword(modal.userName)}
                onCancel={() => closeModal()}
              />
            </>
          ) : null}

          {modal?.kind === "grants" ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {format(m.site.database.users.grants.title, { name: modal.userName })}
                </DialogTitle>
                <DialogDescription className="sr-only">
                  {format(m.site.database.users.grants.hint, { name: modal.userName })}
                </DialogDescription>
              </DialogHeader>
              <DatabaseAccessForm
                userName={modal.userName}
                databases={state.databases}
                selected={modal.selected}
                error={modalError}
                busy={modalBusy}
                onToggle={(dbName, checked) =>
                  setModal((prev) => {
                    if (!prev || prev.kind !== "grants") return prev;
                    const next = checked
                      ? prev.selected.includes(dbName)
                        ? prev.selected
                        : [...prev.selected, dbName]
                      : prev.selected.filter((d) => d !== dbName);
                    return { ...prev, selected: next };
                  })
                }
                onSubmit={() => handleSaveGrants(modal.userName, modal.selected)}
                onCancel={() => closeModal()}
              />
            </>
          ) : null}

          {modal?.kind === "password" ? (
            <>
              <DialogHeader>
                <DialogTitle>{modal.title}</DialogTitle>
                <DialogDescription className="sr-only">
                  {m.site.database.users.created.tempOnce}
                </DialogDescription>
              </DialogHeader>
              <DatabasePasswordResult
                userName={modal.userName}
                temporaryPassword={modal.temporaryPassword}
                onDone={() => closeModal()}
              />
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
