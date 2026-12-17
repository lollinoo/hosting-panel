"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  NODE_ROLES,
  type ClusterDto,
  type FaultDomainDto,
  type NodeEnrollmentCreatedDto,
  type NodeEnrollmentDto,
  type NodeRole,
} from "@hosting-panel/contracts";
import { LoadError } from "@/components/shared/load-error";
import { LocalTime } from "@/components/shared/local-time";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Drawer } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import {
  RowActions,
  RowActionsItem,
  forgetRowActionsOpener,
  returnFocusToRowActions,
} from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { StatusPill } from "@/components/ui/status-pill";
import { ChipToggle } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { enrollmentStatusView, nodeRoleLabel } from "@/lib/host-status";

const BASE = "/api/admin/nodes";
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";
const TTL_OPTIONS = ["15", "60", "240", "1440"] as const;

const AddIcon = ACTION_ICON.add;
const CopyIcon = ACTION_ICON.copy;
const RevokeIcon = ACTION_ICON.disable;

export function slugifyTopologyName(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function buildEnrollCommand(controlPlaneUrl: string, token: string): string {
  const base = controlPlaneUrl.trim().replace(/\/+$/, "");
  return `enroll-worker.sh --control-plane-url ${base} --token ${token}`;
}

export function resolveEnrollErrorText(m: Messages, payload: unknown): string {
  const err = (payload as { error?: { code?: string; details?: { reason?: string }[] } } | null)?.error;
  const code = refusalCode(err?.code, err?.details?.[0]?.reason);
  return code ? errorMessage(m, code) : m.errors.generic;
}

export interface NodeEnrollmentPanelProps {
  csrfToken: string;
  initialClusters: ClusterDto[];
  initialFaultDomains: FaultDomainDto[];
  initialEnrollments: NodeEnrollmentDto[];
  enrollmentsReadFailed?: boolean;
  topologyReadFailed?: boolean;
  controlPlaneUrl?: string;
}

export function NodeEnrollmentPanel({
  csrfToken,
  initialClusters,
  initialFaultDomains,
  initialEnrollments,
  enrollmentsReadFailed = false,
  topologyReadFailed = false,
  controlPlaneUrl,
}: NodeEnrollmentPanelProps) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const t = m.admin.hosts;
  const e = t.enrollments;

  const [clusters] = React.useState<ClusterDto[]>(initialClusters);
  const [faultDomains, setFaultDomains] = React.useState<FaultDomainDto[]>(initialFaultDomains);
  const [enrollments, setEnrollments] = React.useState<NodeEnrollmentDto[]>(initialEnrollments);
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const [clusterId, setClusterId] = React.useState<string>(initialClusters[0]?.id ?? "");
  const [faultDomainId, setFaultDomainId] = React.useState<string>(
    () =>
      initialFaultDomains.find((fd) => fd.clusterId === (initialClusters[0]?.id ?? ""))?.id ??
      initialFaultDomains[0]?.id ??
      "",
  );
  const [showNewFd, setShowNewFd] = React.useState<boolean>(false);
  const [fdName, setFdName] = React.useState("");
  const [fdSlug, setFdSlug] = React.useState("");
  const [fdSlugEdited, setFdSlugEdited] = React.useState(false);
  const [fdProvider, setFdProvider] = React.useState("");

  const [label, setLabel] = React.useState("");
  const [roles, setRoles] = React.useState<NodeRole[]>(["worker"]);
  const [ttlMinutes, setTtlMinutes] = React.useState<string>("60");
  const [busy, setBusy] = React.useState<"createFd" | "createEnrollment" | "revoke" | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [fdNotice, setFdNotice] = React.useState<string | null>(null);
  const [listNotice, setListNotice] = React.useState<{ tone: "ok" | "error"; text: string } | null>(null);

  // Strictly transient in-memory one-time state; wiped on close and never persisted across reloads.
  const [createdEnrollment, setCreatedEnrollment] = React.useState<{
    command: string;
    enrollment: NodeEnrollmentDto;
  } | null>(null);
  const [copyState, setCopyState] = React.useState<"idle" | "copied" | "failed">("idle");

  const [revoking, setRevoking] = React.useState<NodeEnrollmentDto | null>(null);
  const [revokeError, setRevokeError] = React.useState<string | null>(null);

  const clusterFaultDomains = React.useMemo(
    () => faultDomains.filter((fd) => !clusterId || fd.clusterId === clusterId),
    [faultDomains, clusterId],
  );
  const fdById = React.useMemo(() => new Map(faultDomains.map((fd) => [fd.id, fd])), [faultDomains]);

  function openDrawer() {
    setFormError(null);
    setFdNotice(null);
    setCopyState("idle");
    setCreatedEnrollment(null);
    setShowNewFd(clusterFaultDomains.length === 0);
    setDrawerOpen(true);
  }

  function closeDrawer() {
    setDrawerOpen(false);
    setCreatedEnrollment(null);
    setCopyState("idle");
    setFormError(null);
    setFdNotice(null);
  }

  function handleClusterChange(nextClusterId: string) {
    setClusterId(nextClusterId);
    const firstFd = faultDomains.find((fd) => fd.clusterId === nextClusterId);
    setFaultDomainId(firstFd?.id ?? "");
    setShowNewFd(!firstFd);
  }

  function handleFdNameChange(next: string) {
    setFdName(next);
    if (!fdSlugEdited) {
      setFdSlug(slugifyTopologyName(next));
    }
  }

  function toggleRole(role: NodeRole) {
    setRoles((prev) => (prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role]));
  }

  async function handleCreateFaultDomain() {
    setFormError(null);
    setFdNotice(null);
    const name = fdName.trim();
    const slug = fdSlug.trim();
    const providerLabel = fdProvider.trim();
    if (!clusterId) {
      setFormError(e.noClusters);
      return;
    }
    if (!name || !slug || !providerLabel) {
      setFormError(e.fdRequired);
      return;
    }

    setBusy("createFd");
    try {
      const res = await fetch(`${BASE}/fault-domains`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ clusterId, name, slug, providerLabel }),
      });
      const json = (await res.json().catch(() => null)) as { data?: FaultDomainDto } | null;
      if (!res.ok || !json?.data) {
        setFormError(resolveEnrollErrorText(m, json));
        return;
      }
      const created = json.data;
      setFaultDomains((prev) => [...prev, created]);
      setFaultDomainId(created.id);
      setFdName("");
      setFdSlug("");
      setFdSlugEdited(false);
      setFdProvider("");
      setShowNewFd(false);
      setFdNotice(e.fdCreated);
    } catch {
      setFormError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleCreateEnrollment(ev: React.FormEvent) {
    ev.preventDefault();
    setFormError(null);
    setFdNotice(null);
    if (!clusterId) {
      setFormError(e.noClusters);
      return;
    }
    if (!faultDomainId) {
      setFormError(e.faultDomainRequired);
      return;
    }
    const cleanLabel = label.trim();
    if (!cleanLabel) {
      setFormError(e.labelRequired);
      return;
    }
    if (roles.length === 0) {
      setFormError(e.rolesRequired);
      return;
    }

    setBusy("createEnrollment");
    try {
      const res = await fetch(`${BASE}/enrollments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          clusterId,
          faultDomainId,
          label: cleanLabel,
          intendedRoles: roles,
          ttlMinutes: Number(ttlMinutes),
        }),
      });
      const json = (await res.json().catch(() => null)) as { data?: NodeEnrollmentCreatedDto } | null;
      if (!res.ok || !json?.data?.enrollment || typeof json.data.enrollmentToken !== "string") {
        setFormError(resolveEnrollErrorText(m, json));
        return;
      }

      const origin =
        controlPlaneUrl ??
        (typeof window !== "undefined" && window.location?.origin
          ? window.location.origin
          : "https://control-plane.example.com");
      const command = buildEnrollCommand(origin, json.data.enrollmentToken);
      setEnrollments((prev) => [json.data!.enrollment, ...prev]);
      setCreatedEnrollment({ command, enrollment: json.data.enrollment });
      setCopyState("idle");
      setLabel("");
      setRoles(["worker"]);
      router.refresh();
    } catch {
      setFormError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleCopyCommand() {
    if (!createdEnrollment) return;
    try {
      await navigator.clipboard.writeText(createdEnrollment.command);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }

  async function handleConfirmRevoke() {
    if (!revoking) return;
    setRevokeError(null);
    setListNotice(null);
    setBusy("revoke");
    try {
      const res = await fetch(`${BASE}/enrollments/${encodeURIComponent(revoking.id)}`, {
        method: "DELETE",
        headers: {
          "X-CSRF-Token": csrfToken,
        },
      });
      const json = (await res.json().catch(() => null)) as { data?: NodeEnrollmentDto } | null;
      if (!res.ok) {
        setRevokeError(resolveEnrollErrorText(m, json));
        return;
      }
      const updated = json?.data ?? { ...revoking, status: "revoked" as const };
      setEnrollments((prev) => prev.map((item) => (item.id === revoking.id ? updated : item)));
      forgetRowActionsOpener();
      setRevoking(null);
      setListNotice({ tone: "ok", text: e.revokedNotice });
      router.refresh();
    } catch {
      setRevokeError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  const enrollmentWords = { statuses: e.statuses, unknown: t.unknown };
  const hasPending = enrollments.some((item) => item.status === "pending");

  return (
    <>
      <Panel
        title={e.title}
        description={e.hint}
        actions={
          <Button type="button" onClick={openDrawer}>
            <AddIcon aria-hidden />
            {e.addNode}
          </Button>
        }
      >
        {listNotice ? (
          <div className="border-b px-5 py-3">
            <Alert variant={listNotice.tone === "error" ? "destructive" : "default"} role={listNotice.tone === "error" ? "alert" : "status"}>
              <AlertDescription>{listNotice.text}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {enrollmentsReadFailed ? (
          <div className="p-4">
            <LoadError m={m} />
          </div>
        ) : enrollments.length === 0 ? (
          <div className="p-4">
            <EmptyState title={e.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{e.colLabel}</TableHead>
                <TableHead className={FROM_SM}>{e.colFaultDomain}</TableHead>
                <TableHead className={FROM_MD}>{e.colRoles}</TableHead>
                <TableHead>{e.colStatus}</TableHead>
                <TableHead className={`${FROM_MD} text-right tabular-nums`}>{e.colExpires}</TableHead>
                {hasPending ? (
                  <TableHead className="w-12 text-right">
                    <span className="sr-only">{t.colActions}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {enrollments.map((item) => {
                const status = enrollmentStatusView(enrollmentWords, item.status);
                const fd = fdById.get(item.faultDomainId);
                return (
                  <TableRow key={item.id}>
                    <TableCell>
                      <div className="font-medium text-foreground">{item.label}</div>
                      <div className="font-mono text-caption text-muted">{item.id}</div>
                    </TableCell>
                    <TableCell className={FROM_SM}>
                      {fd ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span>{fd.name}</span>
                          <Tag>{fd.providerLabel}</Tag>
                        </div>
                      ) : (
                        <span className="font-mono text-caption text-muted">{item.faultDomainId}</span>
                      )}
                    </TableCell>
                    <TableCell className={FROM_MD}>
                      <div className="flex flex-wrap gap-1">
                        {item.intendedRoles.map((role) => (
                          <Tag key={role}>{nodeRoleLabel(t, role)}</Tag>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={status.tone}>{status.label}</StatusPill>
                    </TableCell>
                    <TableCell className={`${FROM_MD} text-right font-mono text-muted tabular-nums`}>
                      <LocalTime iso={item.expiresAt} locale={locale} />
                    </TableCell>
                    {hasPending ? (
                      <TableCell className="w-12 text-right">
                        {item.status === "pending" ? (
                          <RowActions label={format(e.actionsFor, { label: item.label })}>
                            <RowActionsItem
                              icon={RevokeIcon}
                              tone="destructive"
                              disabled={busy !== null}
                              onSelect={() => {
                                setRevokeError(null);
                                setRevoking(item);
                              }}
                            >
                              {e.revoke}
                            </RowActionsItem>
                          </RowActions>
                        ) : null}
                      </TableCell>
                    ) : null}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Drawer
        open={drawerOpen}
        onOpenChange={(next) => {
          if (!next) closeDrawer();
          else setDrawerOpen(true);
        }}
        title={e.drawerTitle}
        description={e.drawerDesc}
        className="max-w-2xl"
      >
        {createdEnrollment ? (
          <div className="space-y-4">
            <Alert variant="warn" role="status">
              <AlertDescription>{e.commandNotice}</AlertDescription>
            </Alert>

            <div className="space-y-2">
              <p className="text-label font-medium text-text-2">{e.commandTitle}</p>
              <pre
                data-testid="enrollment-command"
                className="overflow-x-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-caption text-foreground select-all"
              >
                {createdEnrollment.command}
              </pre>
              <div className="flex flex-wrap items-center gap-3">
                <Button type="button" variant="outline" onClick={handleCopyCommand}>
                  <CopyIcon aria-hidden />
                  {e.copyCommand}
                </Button>
                <span
                  role="status"
                  className={copyState === "failed" ? "text-caption text-down" : "text-caption text-muted"}
                >
                  {copyState === "copied" ? e.copied : copyState === "failed" ? e.copyUnavailable : ""}
                </span>
              </div>
            </div>

            <div className="rounded-md border border-border bg-surface-2 p-4 space-y-2 text-body">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{e.nodeLabel}</span>
                <span className="font-medium text-foreground">{createdEnrollment.enrollment.label}</span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{e.faultDomainLabel}</span>
                <span className="text-foreground">
                  {fdById.get(createdEnrollment.enrollment.faultDomainId)?.name ??
                    createdEnrollment.enrollment.faultDomainId}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{e.rolesLegend}</span>
                <div className="flex flex-wrap gap-1">
                  {createdEnrollment.enrollment.intendedRoles.map((role) => (
                    <Tag key={role}>{nodeRoleLabel(t, role)}</Tag>
                  ))}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{e.colExpires}</span>
                <span className="font-mono text-caption text-muted">
                  <LocalTime iso={createdEnrollment.enrollment.expiresAt} locale={locale} />
                </span>
              </div>
            </div>

            <div className="flex justify-end border-t border-border pt-4">
              <Button type="button" onClick={closeDrawer}>
                {e.done}
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCreateEnrollment} className="space-y-5" noValidate>
            {topologyReadFailed ? <LoadError m={m} /> : null}

            {!topologyReadFailed && clusters.length === 0 ? (
              <Alert variant="warn" role="status">
                <AlertDescription>{e.noClusters}</AlertDescription>
              </Alert>
            ) : clusters.length > 1 ? (
              <div className="space-y-1.5">
                <Label htmlFor="node-enroll-cluster">{e.clusterLabel}</Label>
                <NativeSelect
                  id="node-enroll-cluster"
                  value={clusterId}
                  onChange={(ev) => handleClusterChange(ev.target.value)}
                  disabled={busy !== null}
                >
                  {clusters.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.wireguardCidr})
                    </option>
                  ))}
                </NativeSelect>
              </div>
            ) : null}

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="node-enroll-fault-domain">{e.faultDomainLabel}</Label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy !== null || clusters.length === 0}
                  onClick={() => {
                    setFormError(null);
                    setShowNewFd((prev) => !prev);
                  }}
                >
                  <AddIcon aria-hidden />
                  {showNewFd ? e.cancelNewFaultDomain : e.newFaultDomain}
                </Button>
              </div>

              {clusterFaultDomains.length > 0 ? (
                <NativeSelect
                  id="node-enroll-fault-domain"
                  value={faultDomainId}
                  onChange={(ev) => setFaultDomainId(ev.target.value)}
                  disabled={busy !== null}
                >
                  {clusterFaultDomains.map((fd) => (
                    <option key={fd.id} value={fd.id}>
                      {fd.name} ({fd.providerLabel})
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <p className="text-caption text-muted">{e.faultDomainEmpty}</p>
              )}

              {fdNotice ? (
                <p role="status" className="text-caption text-ok">
                  {fdNotice}
                </p>
              ) : null}

              {showNewFd ? (
                <div className="space-y-3 rounded-md border border-border bg-surface-2 p-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="node-fd-name">{e.fdNameLabel}</Label>
                    <Input
                      id="node-fd-name"
                      value={fdName}
                      onChange={(ev) => handleFdNameChange(ev.target.value)}
                      placeholder={e.fdNamePlaceholder}
                      disabled={busy !== null}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="node-fd-slug">{e.fdSlugLabel}</Label>
                    <Input
                      id="node-fd-slug"
                      aria-describedby="node-fd-slug-hint"
                      value={fdSlug}
                      onChange={(ev) => {
                        setFdSlugEdited(true);
                        setFdSlug(ev.target.value);
                      }}
                      className="font-mono"
                      disabled={busy !== null}
                    />
                    <p id="node-fd-slug-hint" className="text-caption text-muted">{e.fdSlugHint}</p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="node-fd-provider">{e.fdProviderLabel}</Label>
                    <Input
                      id="node-fd-provider"
                      value={fdProvider}
                      onChange={(ev) => setFdProvider(ev.target.value)}
                      placeholder={e.fdProviderPlaceholder}
                      disabled={busy !== null}
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={handleCreateFaultDomain}
                    >
                      {busy === "createFd" ? e.creatingFaultDomain : e.createFaultDomain}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="node-enroll-label">{e.nodeLabel}</Label>
              <Input
                id="node-enroll-label"
                aria-describedby="node-enroll-label-hint"
                value={label}
                onChange={(ev) => setLabel(ev.target.value)}
                placeholder={e.nodeLabelPlaceholder}
                maxLength={120}
                disabled={busy !== null}
              />
              <p id="node-enroll-label-hint" className="text-caption text-muted">{e.nodeLabelHint}</p>
            </div>

            <fieldset className="space-y-2.5">
              <legend className="text-label font-medium text-text-2">{e.rolesLegend}</legend>
              <div className="flex flex-wrap gap-2">
                {NODE_ROLES.map((role) => (
                  <ChipToggle
                    key={role}
                    selected={roles.includes(role)}
                    disabled={busy !== null}
                    onToggle={() => toggleRole(role)}
                  >
                    {nodeRoleLabel(t, role)}
                  </ChipToggle>
                ))}
              </div>
              <p className="text-caption text-muted">{e.rolesHint}</p>
            </fieldset>

            <div className="space-y-1.5">
              <Label htmlFor="node-enroll-ttl">{e.ttlLabel}</Label>
              <NativeSelect
                id="node-enroll-ttl"
                wrapperClassName="max-w-xs"
                value={ttlMinutes}
                onChange={(ev) => setTtlMinutes(ev.target.value)}
                disabled={busy !== null}
              >
                {TTL_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {e.ttlOptions[opt]}
                  </option>
                ))}
              </NativeSelect>
            </div>

            {formError ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
              <Button type="button" variant="outline" disabled={busy !== null} onClick={closeDrawer}>
                {m.common.cancel}
              </Button>
              <Button type="submit" disabled={busy !== null || clusters.length === 0}>
                {busy === "createEnrollment" ? e.generating : e.generate}
              </Button>
            </div>
          </form>
        )}
      </Drawer>

      <Dialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open && busy !== "revoke") {
            setRevoking(null);
            setRevokeError(null);
          }
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>{revoking ? format(e.revokeTitle, { label: revoking.label }) : ""}</DialogTitle>
            <DialogDescription>{e.revokeBody}</DialogDescription>
          </DialogHeader>
          {revokeError ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{revokeError}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy === "revoke"}
              onClick={() => {
                setRevoking(null);
                setRevokeError(null);
              }}
            >
              {m.common.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy === "revoke"}
              onClick={handleConfirmRevoke}
            >
              {busy === "revoke" ? e.revoking : e.revokeConfirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
