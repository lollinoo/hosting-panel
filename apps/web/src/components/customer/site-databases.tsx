"use client";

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
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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

export * from "@/components/customer/site-databases-api";
export * from "@/components/customer/site-database-forms";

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
  const m = useMessages();
  const locale = useLocale();
  const resolvedBasePath =
    basePath ?? `/api/bff/orgs/${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(siteId)}`;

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
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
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

  return (
    <div className="space-y-6">
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>{m.site.database.intro}</p>
        <p>{format(m.site.database.prefixNote, { prefix: state.prefix })}</p>
        <p>{m.site.database.primaryNote}</p>
      </div>

      {pageError ? (
        <Alert variant="destructive">
          <AlertDescription>{pageError}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <div className="space-y-1">
            <CardTitle className="text-base">{m.site.database.databases.heading}</CardTitle>
            <p className="text-xs text-muted-foreground">
              {format(m.site.database.databases.count, {
                count: extraDbCount,
                max: state.limits.databases,
              })}
            </p>
          </div>
          <Button
            ref={addDbBtnRef}
            type="button"
            onClick={() => openModal({ kind: "addDatabase" })}
            disabled={atDbLimit}
          >
            {m.site.database.databases.add}
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {atDbLimit ? (
            <p className="text-xs text-muted-foreground">
              {format(m.site.database.databases.limit, { max: state.limits.databases })}
            </p>
          ) : null}
          {state.databases.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m.site.database.databases.empty}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{m.site.database.name}</TableHead>
                  <TableHead>{m.site.database.databases.size}</TableHead>
                  <TableHead className="text-right">{m.site.database.actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.databases.map((db) => (
                  <TableRow key={db.name}>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="font-mono text-xs">{db.name}</code>
                        {db.primary ? (
                          <Tag>{m.site.database.primaryBadge}</Tag>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {formatSize(db.sizeBytes, locale)}
                    </TableCell>
                    <TableCell className="text-right">
                      {db.primary ? (
                        <span aria-hidden="true" className="text-xs text-muted-foreground">
                          —
                        </span>
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => openModal({ kind: "deleteDatabase", databaseName: db.name })}
                        >
                          {m.site.database.databases.remove.action}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <div className="space-y-1">
            <CardTitle className="text-base">{m.site.database.users.heading}</CardTitle>
            <p className="text-xs text-muted-foreground">
              {format(m.site.database.users.count, {
                count: extraUserCount,
                max: state.limits.users,
              })}
            </p>
          </div>
          <Button
            ref={addUserBtnRef}
            type="button"
            onClick={() => openModal({ kind: "addUser" })}
            disabled={atUserLimit}
          >
            {m.site.database.users.add}
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {atUserLimit ? (
            <p className="text-xs text-muted-foreground">
              {format(m.site.database.users.limit, { max: state.limits.users })}
            </p>
          ) : null}
          {state.users.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m.site.database.users.empty}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{m.site.database.name}</TableHead>
                  <TableHead>{m.site.database.users.access}</TableHead>
                  <TableHead className="text-right">{m.site.database.actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.users.map((u: SiteDatabaseUserDto) => (
                  <TableRow key={u.name}>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="font-mono text-xs">{u.name}</code>
                        {u.primary ? (
                          <Tag>{m.site.database.primaryBadge}</Tag>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      {u.databases.length === 0 ? (
                        <span className="text-xs text-muted-foreground">
                          {m.site.database.users.noAccess}
                        </span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {u.databases.map((dbName) => (
                            <code
                              key={dbName}
                              className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs"
                            >
                              {dbName}
                            </code>
                          ))}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {u.primary ? (
                        <span aria-hidden="true" className="text-xs text-muted-foreground">
                          —
                        </span>
                      ) : (
                        <div className="flex flex-wrap justify-end gap-1">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              openModal({
                                kind: "grants",
                                userName: u.name,
                                selected: [...u.databases],
                              })
                            }
                          >
                            {m.site.database.users.grants.action}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => openModal({ kind: "resetPassword", userName: u.name })}
                          >
                            {m.site.database.users.reset.action}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => openModal({ kind: "deleteUser", userName: u.name })}
                          >
                            {m.site.database.users.remove.action}
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{m.site.database.phpmyadmin.heading}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">{m.site.database.phpmyadmin.body}</p>
          <div className="rounded-md border border-amber-300/60 bg-amber-50/60 px-3 py-2 text-xs text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100">
            {m.site.database.phpmyadmin.warning}
          </div>
          <p className="text-xs text-muted-foreground">{m.site.database.phpmyadmin.importNote}</p>
          {state.phpMyAdminAvailable ? (
            <div>
              <Button type="button" onClick={handleOpenPhpMyAdmin} disabled={pmaBusy}>
                {pmaBusy ? m.site.database.phpmyadmin.opening : m.site.database.phpmyadmin.open}
                <span className="sr-only"> {m.site.opensNewTab}</span>
              </Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {m.site.database.phpmyadmin.unavailable}
            </p>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={modal !== null}
        onOpenChange={guardDialogClose(
          () => modalBusy,
          (open) => {
            if (!open) closeModal();
          }
        )}
      >
        <DialogContent>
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
