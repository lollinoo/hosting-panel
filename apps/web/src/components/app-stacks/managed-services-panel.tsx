"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import * as React from "react";
import { useRouter } from "next/navigation";
import {
  BindManagedServiceRequestSchema,
  CreateManagedServiceRequestSchema,
  ENV_PREFIX_PATTERN,
  HA_TIERS,
  MANAGED_SERVICE_KINDS,
  MANAGED_SERVICE_MODES,
  MANAGED_SERVICE_NAME_PATTERN,
  RotateManagedServiceCredentialsRequestSchema,
  type HaTier,
  type ManagedServiceDto,
  type ManagedServiceKind,
  type ManagedServiceMode,
  type ManagedServiceStatus,
  type WorkloadManagedServiceBindingDto,
} from "@hosting-panel/contracts";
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
import { ToggleSwitch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import { randomUuid } from "@/lib/random-uuid";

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

const DEFAULT_EXTERNAL_PORT: Readonly<Record<ManagedServiceKind, string>> = {
  "mariadb-ha": "3306",
  "postgres-ha": "5432",
  "s3-ha": "443",
  "valkey-ha": "6379",
};

function isDatabaseKind(kind: ManagedServiceKind): boolean {
  return kind === "mariadb-ha" || kind === "postgres-ha";
}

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
  const visitPath = useVisitPath();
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
  const [mode, setMode] = React.useState<ManagedServiceMode>("managed");
  const [name, setName] = React.useState("");
  const [haTier, setHaTier] = React.useState<HaTier>("warm-failover");

  const [extHost, setExtHost] = React.useState("");
  const [extPort, setExtPort] = React.useState(DEFAULT_EXTERNAL_PORT["postgres-ha"]);
  const [extDatabaseName, setExtDatabaseName] = React.useState("");
  const [extUsername, setExtUsername] = React.useState("");
  const [extPassword, setExtPassword] = React.useState("");
  const [extTlsRequired, setExtTlsRequired] = React.useState(true);
  const [extBucket, setExtBucket] = React.useState("");
  const [extRegion, setExtRegion] = React.useState("");
  const [extEndpointUrl, setExtEndpointUrl] = React.useState("");
  const [extForcePathStyle, setExtForcePathStyle] = React.useState(false);
  const [extAccessKeyId, setExtAccessKeyId] = React.useState("");
  const [extSecretKey, setExtSecretKey] = React.useState("");

  const [busy, setBusy] = React.useState<"provision" | "rotate" | "bind" | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [listNotice, setListNotice] = React.useState<{ tone: "ok" | "down"; text: string } | null>(null);

  const [rotatingEntry, setRotatingEntry] = React.useState<ManagedServiceDto | null>(null);
  const [rotateUsername, setRotateUsername] = React.useState("");
  const [rotatePassword, setRotatePassword] = React.useState("");
  const [rotateAccessKeyId, setRotateAccessKeyId] = React.useState("");
  const [rotateSecretKey, setRotateSecretKey] = React.useState("");
  const [rotateError, setRotateError] = React.useState<string | null>(null);

  const [bindingEntry, setBindingEntry] = React.useState<ManagedServiceDto | null>(null);
  const [envPrefix, setEnvPrefix] = React.useState("PG_MAIN");
  const [bindError, setBindError] = React.useState<string | null>(null);

  const keys = React.useRef<KeptKeys>({});
  // Synchronous mirror prevents duplicate mutations on rapid double-clicks.
  const busyRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const orgBase = `${visitPath}/api/bff/orgs/${encodeURIComponent(orgId)}/managed-services`;

  const bindingById = React.useMemo(() => {
    const map = new Map<string, WorkloadManagedServiceBindingDto>();
    for (const b of bindings) {
      map.set(b.managedServiceId, b);
    }
    return map;
  }, [bindings]);

  const hasRowActions = canUpdate && entries.length > 0;

  function clearExternalSecrets() {
    setExtPassword("");
    setExtSecretKey("");
  }

  function resetExternalFields(nextKind: ManagedServiceKind) {
    setExtHost("");
    setExtPort(DEFAULT_EXTERNAL_PORT[nextKind]);
    setExtDatabaseName("");
    setExtUsername("");
    setExtPassword("");
    setExtTlsRequired(true);
    setExtBucket("");
    setExtRegion("");
    setExtEndpointUrl("");
    setExtForcePathStyle(false);
    setExtAccessKeyId("");
    setExtSecretKey("");
  }

  function clearRotateFields() {
    setRotateUsername("");
    setRotatePassword("");
    setRotateAccessKeyId("");
    setRotateSecretKey("");
  }

  function openProvisionDrawer() {
    setFormError(null);
    setClusterId((prev) => prev || defaultClusterId);
    setNodePoolId("");
    setKind("postgres-ha");
    setMode("managed");
    setName("");
    setHaTier("warm-failover");
    resetExternalFields("postgres-ha");
    setDrawerOpen(true);
  }

  function closeProvisionDrawer() {
    if (busyRef.current) return;
    setDrawerOpen(false);
    setFormError(null);
    clearExternalSecrets();
  }

  function openRotateDialog(entry: ManagedServiceDto) {
    setRotateError(null);
    clearRotateFields();
    setRotatingEntry(entry);
  }

  function closeRotateDialog() {
    if (busyRef.current) return;
    setRotatingEntry(null);
    setRotateError(null);
    clearRotateFields();
  }

  function openBindDialog(entry: ManagedServiceDto) {
    setBindError(null);
    setEnvPrefix(DEFAULT_ENV_PREFIX[entry.kind]);
    setBindingEntry(entry);
  }

  async function handleProvision(ev: React.FormEvent) {
    ev.preventDefault();
    if (busyRef.current) return;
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
    let candidate: Record<string, unknown> = {
      clusterId: cleanCluster,
      ...(cleanPool ? { nodePoolId: cleanPool } : {}),
      kind,
      mode,
      name: cleanName,
      haTier,
    };

    if (mode === "external") {
      const cleanHost = extHost.trim();
      if (!cleanHost) {
        setFormError(t.externalHostRequired);
        return;
      }
      const parsedPort = Number(extPort.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setFormError(t.externalPortInvalid);
        return;
      }

      if (isDatabaseKind(kind)) {
        const cleanDb = extDatabaseName.trim();
        const cleanUser = extUsername.trim();
        if (!cleanDb) {
          setFormError(t.externalDatabaseRequired);
          return;
        }
        if (!cleanUser) {
          setFormError(t.externalUsernameRequired);
          return;
        }
        if (!extPassword) {
          setFormError(t.externalPasswordRequired);
          return;
        }
        candidate = {
          ...candidate,
          external: {
            endpointHost: cleanHost,
            endpointPort: parsedPort,
            databaseName: cleanDb,
            username: cleanUser,
            password: extPassword,
            tlsRequired: extTlsRequired,
          },
        };
      } else if (kind === "s3-ha") {
        const cleanBucket = extBucket.trim();
        const cleanRegion = extRegion.trim();
        const cleanEndpointUrl = extEndpointUrl.trim();
        const cleanAccessKey = extAccessKeyId.trim();
        if (!cleanBucket) {
          setFormError(t.externalBucketRequired);
          return;
        }
        if (!cleanAccessKey) {
          setFormError(t.externalAccessKeyRequired);
          return;
        }
        if (!extSecretKey) {
          setFormError(t.externalSecretKeyRequired);
          return;
        }
        candidate = {
          ...candidate,
          external: {
            endpointHost: cleanHost,
            endpointPort: parsedPort,
            bucket: cleanBucket,
            ...(cleanRegion ? { region: cleanRegion } : {}),
            ...(cleanEndpointUrl ? { endpointUrl: cleanEndpointUrl } : {}),
            forcePathStyle: extForcePathStyle,
            accessKeyId: cleanAccessKey,
            secretKey: extSecretKey,
          },
        };
      } else {
        if (!extPassword) {
          setFormError(t.externalPasswordRequired);
          return;
        }
        candidate = {
          ...candidate,
          external: {
            endpointHost: cleanHost,
            endpointPort: parsedPort,
            password: extPassword,
            tlsRequired: extTlsRequired,
          },
        };
      }
    }

    const parsed = CreateManagedServiceRequestSchema.safeParse(candidate);
    if (!parsed.success) {
      const badUrl = parsed.error.issues.some((issue) => issue.path.includes("endpointUrl"));
      setFormError(badUrl ? t.externalEndpointUrlInvalid : m.errors.VALIDATION_ERROR);
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    const isExternal = mode === "external";
    // Avoid retaining plaintext external credentials inside the idempotency ref map.
    const slot = `managed:provision:${cleanName}`;
    const idempotencyKey = isExternal ? randomUuid() : keyFor(keys.current, slot, sentBody);
    if (isExternal) {
      clearExternalSecrets();
    }

    busyRef.current = true;
    setBusy("provision");
    try {
      const res = await fetch(orgBase, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": idempotencyKey,
        },
        body: sentBody,
      });
      if (!isExternal) settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: ManagedServiceDto } | ApiErrorEnvelope;
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setFormError(m.errors.generic);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleConfirmRotate() {
    if (!rotatingEntry || busyRef.current) return;
    setRotateError(null);
    setListNotice(null);

    const target = rotatingEntry;
    const isExternal = target.mode === "external";
    let sentBody = "{}";

    if (isExternal) {
      const candidate: Record<string, string> = {};
      if (isDatabaseKind(target.kind)) {
        if (!rotatePassword) {
          setRotateError(t.externalPasswordRequired);
          return;
        }
        const cleanUser = rotateUsername.trim();
        if (cleanUser) candidate.username = cleanUser;
        candidate.password = rotatePassword;
      } else if (target.kind === "s3-ha") {
        const cleanAccess = rotateAccessKeyId.trim();
        if (!cleanAccess) {
          setRotateError(t.externalAccessKeyRequired);
          return;
        }
        if (!rotateSecretKey) {
          setRotateError(t.externalSecretKeyRequired);
          return;
        }
        candidate.accessKeyId = cleanAccess;
        candidate.secretKey = rotateSecretKey;
      } else {
        if (!rotatePassword) {
          setRotateError(t.externalPasswordRequired);
          return;
        }
        candidate.password = rotatePassword;
      }

      const parsed = RotateManagedServiceCredentialsRequestSchema.safeParse(candidate);
      if (!parsed.success) {
        setRotateError(m.errors.VALIDATION_ERROR);
        return;
      }
      sentBody = JSON.stringify(parsed.data);
      clearRotateFields();
    }

    const slot = `managed:rotate:${target.id}`;
    // Avoid retaining plaintext external credentials inside the idempotency ref map.
    const idempotencyKey = isExternal ? randomUuid() : keyFor(keys.current, slot, sentBody);

    busyRef.current = true;
    setBusy("rotate");
    try {
      const res = await fetch(`${orgBase}/${encodeURIComponent(target.id)}/rotate-credentials`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": idempotencyKey,
        },
        body: sentBody,
      });
      if (!isExternal) settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: ManagedServiceDto } | ApiErrorEnvelope;
      if (!mountedRef.current) return;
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
      clearRotateFields();
      setListNotice({
        tone: "ok",
        text: format(t.rotatedNotice, { name: target.name, version: nextVersion }),
      });
      router.refresh();
    } catch {
      if (mountedRef.current) setRotateError(m.errors.generic);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleConfirmBind(ev: React.FormEvent) {
    ev.preventDefault();
    if (!stackId || !bindingEntry || busyRef.current) return;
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
    busyRef.current = true;
    setBusy("bind");
    try {
      const res = await fetch(
        `${visitPath}/api/bff/orgs/${encodeURIComponent(orgId)}/app-stacks/${encodeURIComponent(stackId)}/managed-services`,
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
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setBindError(m.errors.generic);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  const clusterInputId = `${baseId}-cluster`;
  const poolInputId = `${baseId}-pool`;
  const kindInputId = `${baseId}-kind`;
  const modeInputId = `${baseId}-mode`;
  const nameInputId = `${baseId}-name`;
  const nameHintId = `${baseId}-name-hint`;
  const haTierInputId = `${baseId}-tier`;
  const extHostInputId = `${baseId}-ext-host`;
  const extPortInputId = `${baseId}-ext-port`;
  const extDbInputId = `${baseId}-ext-db`;
  const extUserInputId = `${baseId}-ext-user`;
  const extPassInputId = `${baseId}-ext-pass`;
  const extTlsInputId = `${baseId}-ext-tls`;
  const extBucketInputId = `${baseId}-ext-bucket`;
  const extRegionInputId = `${baseId}-ext-region`;
  const extEndpointUrlInputId = `${baseId}-ext-endpoint-url`;
  const extPathStyleInputId = `${baseId}-ext-path-style`;
  const extAccessKeyInputId = `${baseId}-ext-access-key`;
  const extSecretKeyInputId = `${baseId}-ext-secret-key`;
  const rotateUserInputId = `${baseId}-rotate-user`;
  const rotatePassInputId = `${baseId}-rotate-pass`;
  const rotateAccessKeyInputId = `${baseId}-rotate-access-key`;
  const rotateSecretKeyInputId = `${baseId}-rotate-secret-key`;
  const envPrefixInputId = `${baseId}-env-prefix`;
  const envPrefixHintId = `${baseId}-env-prefix-hint`;

  const rotatingIsExternal = rotatingEntry?.mode === "external";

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
                              <Tag>{t.modes[item.mode ?? "managed"]}</Tag>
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
                                onSelect={() => openRotateDialog(item)}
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
        <form onSubmit={handleProvision} className="space-y-4" noValidate>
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
              onChange={(ev) => {
                const nextKind = ev.target.value as ManagedServiceKind;
                setKind(nextKind);
                setExtPort(DEFAULT_EXTERNAL_PORT[nextKind]);
                clearExternalSecrets();
                setFormError(null);
              }}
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
            <Label htmlFor={modeInputId}>{t.modeLabel}</Label>
            <NativeSelect
              id={modeInputId}
              value={mode}
              onChange={(ev) => {
                const nextMode = ev.target.value as ManagedServiceMode;
                setMode(nextMode);
                if (nextMode === "managed") clearExternalSecrets();
                else setExtPort(DEFAULT_EXTERNAL_PORT[kind]);
                setFormError(null);
              }}
              disabled={busy !== null}
            >
              {MANAGED_SERVICE_MODES.map((option) => (
                <option key={option} value={option}>
                  {t.modes[option]}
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

          {mode === "external" ? (
            <div className="space-y-4 border-t border-border-soft pt-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={extHostInputId}>{t.externalHostLabel}</Label>
                  <Input
                    id={extHostInputId}
                    type="text"
                    value={extHost}
                    onChange={(ev) => setExtHost(ev.target.value)}
                    placeholder={t.externalHostPlaceholder}
                    className="font-mono"
                    maxLength={253}
                    disabled={busy !== null}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={extPortInputId}>{t.externalPortLabel}</Label>
                  <Input
                    id={extPortInputId}
                    type="number"
                    min={1}
                    max={65535}
                    inputMode="numeric"
                    value={extPort}
                    onChange={(ev) => setExtPort(ev.target.value)}
                    className="font-mono tabular-nums"
                    disabled={busy !== null}
                  />
                </div>
              </div>

              {isDatabaseKind(kind) ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={extDbInputId}>{t.externalDatabaseLabel}</Label>
                    <Input
                      id={extDbInputId}
                      type="text"
                      value={extDatabaseName}
                      onChange={(ev) => setExtDatabaseName(ev.target.value)}
                      className="font-mono"
                      maxLength={128}
                      disabled={busy !== null}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={extUserInputId}>{t.externalUsernameLabel}</Label>
                    <Input
                      id={extUserInputId}
                      type="text"
                      autoComplete="off"
                      value={extUsername}
                      onChange={(ev) => setExtUsername(ev.target.value)}
                      className="font-mono"
                      maxLength={128}
                      disabled={busy !== null}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={extPassInputId}>{t.externalPasswordLabel}</Label>
                    <Input
                      id={extPassInputId}
                      type="password"
                      autoComplete="new-password"
                      value={extPassword}
                      onChange={(ev) => setExtPassword(ev.target.value)}
                      maxLength={512}
                      disabled={busy !== null}
                    />
                  </div>
                  <ToggleSwitch
                    id={extTlsInputId}
                    checked={extTlsRequired}
                    onChange={setExtTlsRequired}
                    disabled={busy !== null}
                    label={t.externalTlsLabel}
                    description={t.externalTlsDescription}
                  />
                </>
              ) : null}

              {kind === "s3-ha" ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={extBucketInputId}>{t.externalBucketLabel}</Label>
                    <Input
                      id={extBucketInputId}
                      type="text"
                      value={extBucket}
                      onChange={(ev) => setExtBucket(ev.target.value)}
                      className="font-mono"
                      maxLength={255}
                      disabled={busy !== null}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={extRegionInputId}>{t.externalRegionLabel}</Label>
                    <Input
                      id={extRegionInputId}
                      type="text"
                      value={extRegion}
                      onChange={(ev) => setExtRegion(ev.target.value)}
                      className="font-mono"
                      maxLength={64}
                      disabled={busy !== null}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={extEndpointUrlInputId}>{t.externalEndpointUrlLabel}</Label>
                    <Input
                      id={extEndpointUrlInputId}
                      type="url"
                      value={extEndpointUrl}
                      onChange={(ev) => setExtEndpointUrl(ev.target.value)}
                      className="font-mono"
                      maxLength={512}
                      disabled={busy !== null}
                    />
                  </div>
                  <ToggleSwitch
                    id={extPathStyleInputId}
                    checked={extForcePathStyle}
                    onChange={setExtForcePathStyle}
                    disabled={busy !== null}
                    label={t.externalForcePathStyleLabel}
                    description={t.externalForcePathStyleDescription}
                  />
                  <div className="space-y-1.5">
                    <Label htmlFor={extAccessKeyInputId}>{t.externalAccessKeyLabel}</Label>
                    <Input
                      id={extAccessKeyInputId}
                      type="text"
                      autoComplete="off"
                      value={extAccessKeyId}
                      onChange={(ev) => setExtAccessKeyId(ev.target.value)}
                      className="font-mono"
                      maxLength={256}
                      disabled={busy !== null}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={extSecretKeyInputId}>{t.externalSecretKeyLabel}</Label>
                    <Input
                      id={extSecretKeyInputId}
                      type="password"
                      autoComplete="new-password"
                      value={extSecretKey}
                      onChange={(ev) => setExtSecretKey(ev.target.value)}
                      maxLength={512}
                      disabled={busy !== null}
                    />
                  </div>
                </>
              ) : null}

              {kind === "valkey-ha" ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={extPassInputId}>{t.externalPasswordLabel}</Label>
                    <Input
                      id={extPassInputId}
                      type="password"
                      autoComplete="new-password"
                      value={extPassword}
                      onChange={(ev) => setExtPassword(ev.target.value)}
                      maxLength={512}
                      disabled={busy !== null}
                    />
                  </div>
                  <ToggleSwitch
                    id={extTlsInputId}
                    checked={extTlsRequired}
                    onChange={setExtTlsRequired}
                    disabled={busy !== null}
                    label={t.externalTlsLabel}
                    description={t.externalTlsDescription}
                  />
                </>
              ) : null}
            </div>
          ) : null}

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
          if (!open) closeRotateDialog();
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          {rotatingIsExternal ? (
            <form
              onSubmit={(ev) => {
                ev.preventDefault();
                void handleConfirmRotate();
              }}
              className="space-y-4"
              noValidate
            >
              <DialogHeader>
                <DialogTitle>{rotatingEntry ? format(t.rotateTitle, { name: rotatingEntry.name }) : ""}</DialogTitle>
                <DialogDescription>{t.rotateExternalBody}</DialogDescription>
              </DialogHeader>

              {rotatingEntry && isDatabaseKind(rotatingEntry.kind) ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={rotateUserInputId}>{t.externalUsernameLabel}</Label>
                    <Input
                      id={rotateUserInputId}
                      type="text"
                      autoComplete="off"
                      value={rotateUsername}
                      onChange={(ev) => setRotateUsername(ev.target.value)}
                      className="font-mono"
                      maxLength={128}
                      disabled={busy === "rotate"}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={rotatePassInputId}>{t.externalPasswordLabel}</Label>
                    <Input
                      id={rotatePassInputId}
                      type="password"
                      autoComplete="new-password"
                      value={rotatePassword}
                      onChange={(ev) => setRotatePassword(ev.target.value)}
                      maxLength={512}
                      disabled={busy === "rotate"}
                    />
                  </div>
                </>
              ) : null}

              {rotatingEntry?.kind === "s3-ha" ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={rotateAccessKeyInputId}>{t.externalAccessKeyLabel}</Label>
                    <Input
                      id={rotateAccessKeyInputId}
                      type="text"
                      autoComplete="off"
                      value={rotateAccessKeyId}
                      onChange={(ev) => setRotateAccessKeyId(ev.target.value)}
                      className="font-mono"
                      maxLength={256}
                      disabled={busy === "rotate"}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={rotateSecretKeyInputId}>{t.externalSecretKeyLabel}</Label>
                    <Input
                      id={rotateSecretKeyInputId}
                      type="password"
                      autoComplete="new-password"
                      value={rotateSecretKey}
                      onChange={(ev) => setRotateSecretKey(ev.target.value)}
                      maxLength={512}
                      disabled={busy === "rotate"}
                    />
                  </div>
                </>
              ) : null}

              {rotatingEntry?.kind === "valkey-ha" ? (
                <div className="space-y-1.5">
                  <Label htmlFor={rotatePassInputId}>{t.externalPasswordLabel}</Label>
                  <Input
                    id={rotatePassInputId}
                    type="password"
                    autoComplete="new-password"
                    value={rotatePassword}
                    onChange={(ev) => setRotatePassword(ev.target.value)}
                    maxLength={512}
                    disabled={busy === "rotate"}
                  />
                </div>
              ) : null}

              {rotateError ? (
                <Alert variant="down" role="alert">
                  <AlertDescription>{rotateError}</AlertDescription>
                </Alert>
              ) : null}

              <DialogFooter>
                <Button type="button" variant="outline" disabled={busy === "rotate"} onClick={closeRotateDialog}>
                  {m.common.cancel}
                </Button>
                <Button type="submit" disabled={busy === "rotate"}>
                  {busy === "rotate" ? t.rotating : t.rotateConfirm}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <>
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
                <Button type="button" variant="outline" disabled={busy === "rotate"} onClick={closeRotateDialog}>
                  {m.common.cancel}
                </Button>
                <Button type="button" disabled={busy === "rotate"} onClick={handleConfirmRotate}>
                  {busy === "rotate" ? t.rotating : t.rotateConfirm}
                </Button>
              </DialogFooter>
            </>
          )}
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
