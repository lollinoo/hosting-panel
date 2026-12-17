"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { BindManagedServiceRequestSchema, CreateManagedServiceRequestSchema, ENV_PREFIX_PATTERN, HA_TIERS, MANAGED_SERVICE_KINDS, MANAGED_SERVICE_NAME_PATTERN, type HaTier, type ManagedServiceDto, type ManagedServiceKind, type ManagedServiceStatus, type WorkloadManagedServiceBindingDto } from "@hosting-panel/contracts";
import { LoadError } from "@/components/shared/load-error";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Drawer } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";

const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

const AddIcon = ACTION_ICON.add;
const RotateIcon = ACTION_ICON.password;
const BindIcon = ACTION_ICON.add;

export const MANAGED_SERVICE_STATUS_TONE: Readonly<Record<ManagedServiceStatus, Tone>> = {
  ready: "ok",
  degraded: "warn",
  stopped: "idle",
  provisioning: "busy",
};

const DEFAULT_ENV_PREFIX: Readonly<Record<ManagedServiceKind, string>> = {
  "postgres-ha": "PG_MAIN",
  "mariadb-ha": "DB_MAIN",
  "s3-ha": "S3_MAIN",
  "valkey-ha": "VALKEY_MAIN",
};

export interface ManagedServicesClusterOption {
  id: string;
  name: string;
}

export interface ManagedServicesNodePoolOption {
  id: string;
  name: string;
}

export interface ManagedServicesPanelProps {
  orgId: string;
  stackId?: string;
  csrfToken: string;
  initialServices: ManagedServiceDto[];
  initialBindings?: WorkloadManagedServiceBindingDto[];
  clusters?: readonly ManagedServicesClusterOption[];
  nodePools?: readonly ManagedServicesNodePoolOption[];
  initialClusterId?: string;
  canUpdate?: boolean;
  readFailed?: boolean;
  bindingsReadFailed?: boolean;
}

type ApiErrorEnvelope = {
  error?: {
    code?: string;
    details?: Array<{ field?: string; reason?: string }>;
  };
} | null;

function resolveManagedErrorText(m: Messages, payload: unknown): string {
  const err = (payload as ApiErrorEnvelope)?.error;
  const code = refusalCode(err?.code, err?.details?.[0]?.reason);
  return code ? errorMessage(m, code) : m.errors.generic;
}

/**
 * Lists Tenant Managed Services with credential rotation via RowActions, optional
 * stack binding, and a Provision Managed Service Drawer.
 */
export function ManagedServicesPanel({
  orgId,
  stackId,
  csrfToken,
  initialServices,
  initialBindings = [],
  clusters = [],
  nodePools = [],
  initialClusterId,
  canUpdate = true,
  readFailed = false,
  bindingsReadFailed = false,
}: ManagedServicesPanelProps) {
  const m = useMessages();
  const router = useRouter();
  const t = m.apps.managedServices;
  const baseId = React.useId();

  const [entries, setEntries] = React.useState<ManagedServiceDto[]>(initialServices);
  const [bindings, setBindings] = React.useState<WorkloadManagedServiceBindingDto[]>(initialBindings);

  React.useEffect(() => {
    setEntries(initialServices);
  }, [initialServices]);

  React.useEffect(() => {
    setBindings(initialBindings);
  }, [initialBindings]);

  const defaultClusterId = initialClusterId ?? clusters[0]?.id ?? entries[0]?.clusterId ?? "cluster_default";

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [clusterId, setClusterId] = React.useState(defaultClusterId);
  const [nodePoolId, setNodePoolId] = React.useState("");
  const [kind, setKind] = React.useState<ManagedServiceKind>("postgres-ha");
  const [name, setName] = React.useState("");
  const [haTier, setHaTier] = React.useState<HaTier>("warm-failover");

  const [busy, setBusy] = React.useState<"provision" | "rotate" | "bind" | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [listNotice, setListNotice] = React.useState<{ tone: "ok" | "down"; text: string } | null>(null);

  const [rotatingEntry, setRotatingEntry] = React.useState<ManagedServiceDto | null>(null);
  const [rotateError, setRotateError] = React.useState<string | null>(null);

  const [bindingEntry, setBindingEntry] = React.useState<ManagedServiceDto | null>(null);
  const [envPrefix, setEnvPrefix] = React.useState("PG_MAIN");
  const [bindError, setBindError] = React.useState<string | null>(null);

  const keys = React.useRef<KeptKeys>({});
  const orgBase = `/api/bff/orgs/${encodeURIComponent(orgId)}/managed-services`;

  const bindingById = React.useMemo(() => {
    const map = new Map<string, WorkloadManagedServiceBindingDto>();
    for (const b of bindings) {
      map.set(b.managedServiceId, b);
    }
    return map;
  }, [bindings]);

  const hasRowActions = canUpdate && entries.length > 0;

  function openProvisionDrawer() {
    setFormError(null);
    setClusterId((prev) => prev || defaultClusterId);
    setNodePoolId("");
    setKind("postgres-ha");
    setName("");
    setHaTier("warm-failover");
    setDrawerOpen(true);
  }

  function closeProvisionDrawer() {
    if (busy === "provision") return;
    setDrawerOpen(false);
    setFormError(null);
  }

  function openBindDialog(entry: ManagedServiceDto) {
    setBindError(null);
    setEnvPrefix(DEFAULT_ENV_PREFIX[entry.kind]);
    setBindingEntry(entry);
  }

  async function handleProvision(ev: React.FormEvent) {
    ev.preventDefault();
    setFormError(null);
    setListNotice(null);

    const cleanCluster = clusterId.trim();
    if (!cleanCluster) {
      setFormError(t.clusterRequired);
      return;
    }

    const cleanName = name.trim().toLowerCase();
    if (!MANAGED_SERVICE_NAME_PATTERN.test(cleanName)) {
      setFormError(t.nameInvalid);
      return;
    }

    const cleanPool = nodePoolId.trim();
    const candidate = {
      clusterId: cleanCluster,
      ...(cleanPool ? { nodePoolId: cleanPool } : {}),
      kind,
      name: cleanName,
      haTier,
    };

    const parsed = CreateManagedServiceRequestSchema.safeParse(candidate);
    if (!parsed.success) {
      setFormError(m.errors.VALIDATION_ERROR);
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    const slot = `managed:provision:${cleanName}`;
    setBusy("provision");
    try {
      const res = await fetch(orgBase, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, slot, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: ManagedServiceDto } | ApiErrorEnvelope;
      if (!res.ok || !(json && "data" in json && json.data)) {
        setFormError(resolveManagedErrorText(m, json));
        return;
      }

      const created = json.data;
      setEntries((prev) => [...prev.filter((item) => item.id !== created.id), created].sort((a, b) => a.name.localeCompare(b.name)));
      setDrawerOpen(false);
      setListNotice({
        tone: "ok",
        text: format(t.provisionedNotice, { name: created.name, kind: t.kinds[created.kind] }),
      });
      router.refresh();
    } catch {
      setFormError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmRotate() {
    if (!rotatingEntry) return;
    setRotateError(null);
    setListNotice(null);

    const target = rotatingEntry;
    const slot = `managed:rotate:${target.id}`;
    const body = "{}";
    setBusy("rotate");
    try {
      const res = await fetch(`${orgBase}/${encodeURIComponent(target.id)}/rotate-credentials`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, slot, body),
        },
        body,
      });
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: ManagedServiceDto } | ApiErrorEnvelope;
      if (!res.ok) {
        setRotateError(resolveManagedErrorText(m, json));
        return;
      }

      const updated = json && "data" in json && json.data ? json.data : undefined;
      const nextVersion = updated?.credentialVersion ?? target.credentialVersion + 1;
      setEntries((prev) =>
        prev.map((item) =>
          item.id === target.id
            ? updated ?? { ...item, credentialVersion: nextVersion }
            : item,
        ),
      );
      setRotatingEntry(null);
      setListNotice({
        tone: "ok",
        text: format(t.rotatedNotice, { name: target.name, version: nextVersion }),
      });
      router.refresh();
    } catch {
      setRotateError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmBind(ev: React.FormEvent) {
    ev.preventDefault();
    if (!stackId || !bindingEntry) return;
    setBindError(null);
    setListNotice(null);

    const cleanPrefix = envPrefix.trim();
    if (!ENV_PREFIX_PATTERN.test(cleanPrefix)) {
      setBindError(t.envPrefixInvalid);
      return;
    }

    const parsed = BindManagedServiceRequestSchema.safeParse({
      managedServiceId: bindingEntry.id,
      envPrefix: cleanPrefix,
    });
    if (!parsed.success) {
      setBindError(t.envPrefixInvalid);
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    const slot = `managed:bind:${stackId}:${bindingEntry.id}`;
    setBusy("bind");
    try {
      const res = await fetch(
        `/api/bff/orgs/${encodeURIComponent(orgId)}/app-stacks/${encodeURIComponent(stackId)}/managed-services`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken,
            "Idempotency-Key": keyFor(keys.current, slot, sentBody),
          },
          body: sentBody,
        },
      );
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as
        | { data?: WorkloadManagedServiceBindingDto }
        | ApiErrorEnvelope;
      if (!res.ok || !(json && "data" in json && json.data)) {
        setBindError(resolveManagedErrorText(m, json));
        return;
      }

      const bound = json.data;
      setBindings((prev) => [...prev.filter((b) => b.managedServiceId !== bound.managedServiceId), bound]);
      setBindingEntry(null);
      setListNotice({
        tone: "ok",
        text: format(t.boundNotice, { name: bindingEntry.name, prefix: bound.envPrefix }),
      });
      router.refresh();
    } catch {
      setBindError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  const clusterInputId = `${baseId}-cluster`;
  const poolInputId = `${baseId}-pool`;
  const kindInputId = `${baseId}-kind`;
  const nameInputId = `${baseId}-name`;
  const nameHintId = `${baseId}-name-hint`;
  const haTierInputId = `${baseId}-tier`;
  const envPrefixInputId = `${baseId}-env-prefix`;
  const envPrefixHintId = `${baseId}-env-prefix-hint`;

  return (
    <>
      <Panel
        title={m.apps.detail.section.managedServices}
        description={t.description}
        actions={
          canUpdate && !readFailed ? (
            <Button type="button" variant="outline" onClick={openProvisionDrawer}>
              <AddIcon aria-hidden="true" />
              {t.provision}
            </Button>
          ) : undefined
        }
      >
        {readFailed ? (
          <div className="p-5">
            <LoadError m={m} />
          </div>
        ) : (
          <div>
            {bindingsReadFailed && stackId ? (
              <div className="border-b px-5 py-3">
                <Alert variant="warn" role="status">
                  <AlertDescription>{t.bindingsLoadError}</AlertDescription>
                </Alert>
              </div>
            ) : null}

            {listNotice ? (
              <div className="border-b px-5 py-3">
                <Alert variant={listNotice.tone} role={listNotice.tone === "down" ? "alert" : "status"}>
                  <AlertDescription>{listNotice.text}</AlertDescription>
                </Alert>
              </div>
            ) : null}

            {entries.length === 0 ? (
              <div className="p-5">
                <EmptyState title={t.emptyTitle} body={t.emptyBody} />
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.colName}</TableHead>
                    <TableHead className={FROM_SM}>{t.colKind}</TableHead>
                    <TableHead className={FROM_MD}>{t.colEndpoint}</TableHead>
                    <TableHead className={`${FROM_MD} text-right tabular-nums`}>{t.colCredentials}</TableHead>
                    <TableHead>{t.colStatus}</TableHead>
                    {hasRowActions ? (
                      <TableHead className="w-12 text-right">
                        <span className="sr-only">{t.colActions}</span>
                      </TableHead>
                    ) : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((item) => {
                    const binding = bindingById.get(item.id);
                    return (
                      <TableRow key={item.id}>
                        <TableCell>
                          <div className="min-w-0">
                            <div className="font-medium text-foreground">{item.name}</div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                              <Tag>{m.apps.ha.tiers[item.haTier]}</Tag>
                              {binding ? (
                                <Tag className="font-mono">
                                  {format(t.boundBadge, { prefix: binding.envPrefix })}
                                </Tag>
                              ) : null}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className={FROM_SM}>
                          <Tag>{t.kinds[item.kind]}</Tag>
                        </TableCell>
                        <TableCell className={FROM_MD}>
                          <span className="font-mono text-caption text-foreground">
                            {`${item.endpointHost}:${item.endpointPort}`}
                          </span>
                        </TableCell>
                        <TableCell className={`${FROM_MD} text-right font-mono tabular-nums`}>
                          {`v${item.credentialVersion}`}
                        </TableCell>
                        <TableCell>
                          <StatusPill tone={MANAGED_SERVICE_STATUS_TONE[item.status]}>
                            {t.statuses[item.status]}
                          </StatusPill>
                        </TableCell>
                        {hasRowActions ? (
                          <TableCell className="w-12 text-right">
                            <RowActions label={format(t.actionsFor, { name: item.name })}>
                              <RowActionsItem
                                icon={RotateIcon}
                                disabled={busy !== null}
                                onSelect={() => {
                                  setRotateError(null);
                                  setRotatingEntry(item);
                                }}
                              >
                                {t.rotateCredentials}
                              </RowActionsItem>
                              {stackId && !binding ? (
                                <RowActionsItem
                                  icon={BindIcon}
                                  disabled={busy !== null}
                                  onSelect={() => openBindDialog(item)}
                                >
                                  {t.bindToApp}
                                </RowActionsItem>
                              ) : null}
                            </RowActions>
                          </TableCell>
                        ) : null}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </div>
        )}
      </Panel>

      <Drawer
        open={drawerOpen}
        onOpenChange={(open) => {
          if (!open) closeProvisionDrawer();
          else setDrawerOpen(true);
        }}
        title={t.drawerTitle}
        description={t.drawerDescription}
      >
        <form onSubmit={handleProvision} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={clusterInputId}>{t.clusterLabel}</Label>
            {clusters.length > 0 ? (
              <NativeSelect
                id={clusterInputId}
                value={clusterId}
                onChange={(ev) => setClusterId(ev.target.value)}
                disabled={busy !== null}
              >
                {clusters.map((cluster) => (
                  <option key={cluster.id} value={cluster.id}>
                    {cluster.name}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                id={clusterInputId}
                value={clusterId}
                onChange={(ev) => setClusterId(ev.target.value)}
                placeholder={t.clusterPlaceholder}
                className="font-mono"
                maxLength={128}
                disabled={busy !== null}
              />
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={poolInputId}>{t.nodePoolLabel}</Label>
            {nodePools.length > 0 ? (
              <NativeSelect
                id={poolInputId}
                value={nodePoolId}
                onChange={(ev) => setNodePoolId(ev.target.value)}
                disabled={busy !== null}
              >
                <option value="">{t.nodePoolAuto}</option>
                {nodePools.map((pool) => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                id={poolInputId}
                value={nodePoolId}
                onChange={(ev) => setNodePoolId(ev.target.value)}
                placeholder={t.nodePoolPlaceholder}
                className="font-mono"
                maxLength={128}
                disabled={busy !== null}
              />
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={kindInputId}>{t.kindLabel}</Label>
            <NativeSelect
              id={kindInputId}
              value={kind}
              onChange={(ev) => setKind(ev.target.value as ManagedServiceKind)}
              disabled={busy !== null}
            >
              {MANAGED_SERVICE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t.kinds[k]}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={nameInputId}>{t.nameLabel}</Label>
            <Input
              id={nameInputId}
              value={name}
              onChange={(ev) => setName(ev.target.value)}
              aria-describedby={nameHintId}
              className="font-mono"
              maxLength={63}
              disabled={busy !== null}
            />
            <p id={nameHintId} className="text-caption text-muted">
              {t.nameHint}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={haTierInputId}>{t.haTierLabel}</Label>
            <NativeSelect
              id={haTierInputId}
              value={haTier}
              onChange={(ev) => setHaTier(ev.target.value as HaTier)}
              disabled={busy !== null}
            >
              {HA_TIERS.map((tier) => (
                <option key={tier} value={tier}>
                  {m.apps.ha.tiers[tier]}
                </option>
              ))}
            </NativeSelect>
          </div>

          {formError ? (
            <Alert variant="down" role="alert">
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button type="button" variant="outline" disabled={busy !== null} onClick={closeProvisionDrawer}>
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={busy !== null}>
              {busy === "provision" ? t.provisioning : t.provisionSubmit}
            </Button>
          </div>
        </form>
      </Drawer>

      <Dialog
        open={rotatingEntry !== null}
        onOpenChange={(open) => {
          if (!open && busy !== "rotate") {
            setRotatingEntry(null);
            setRotateError(null);
          }
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>{rotatingEntry ? format(t.rotateTitle, { name: rotatingEntry.name }) : ""}</DialogTitle>
            <DialogDescription>{t.rotateBody}</DialogDescription>
          </DialogHeader>

          {rotateError ? (
            <Alert variant="down" role="alert">
              <AlertDescription>{rotateError}</AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy === "rotate"}
              onClick={() => {
                setRotatingEntry(null);
                setRotateError(null);
              }}
            >
              {m.common.cancel}
            </Button>
            <Button type="button" disabled={busy === "rotate"} onClick={handleConfirmRotate}>
              {busy === "rotate" ? t.rotating : t.rotateConfirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={bindingEntry !== null}
        onOpenChange={(open) => {
          if (!open && busy !== "bind") {
            setBindingEntry(null);
            setBindError(null);
          }
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <form onSubmit={handleConfirmBind} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{bindingEntry ? format(t.bindTitle, { name: bindingEntry.name }) : ""}</DialogTitle>
              <DialogDescription>{t.bindBody}</DialogDescription>
            </DialogHeader>

            <div className="space-y-1.5">
              <Label htmlFor={envPrefixInputId}>{t.envPrefixLabel}</Label>
              <Input
                id={envPrefixInputId}
                value={envPrefix}
                onChange={(ev) => setEnvPrefix(ev.target.value.toUpperCase())}
                aria-describedby={envPrefixHintId}
                className="font-mono"
                maxLength={25}
                disabled={busy === "bind"}
              />
              <p id={envPrefixHintId} className="text-caption text-muted">
                {t.envPrefixHint}
              </p>
            </div>

            {bindError ? (
              <Alert variant="down" role="alert">
                <AlertDescription>{bindError}</AlertDescription>
              </Alert>
            ) : null}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy === "bind"}
                onClick={() => {
                  setBindingEntry(null);
                  setBindError(null);
                }}
              >
                {m.common.cancel}
              </Button>
              <Button type="submit" disabled={busy === "bind"}>
                {busy === "bind" ? t.binding : t.bindConfirm}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
