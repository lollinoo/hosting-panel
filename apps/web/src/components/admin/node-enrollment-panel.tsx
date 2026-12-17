"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  NODE_PROVISIONING_STEP_KEYS,
  NODE_ROLES,
  type ClusterDto,
  type ControlPlaneBootstrapInfoDto,
  type FaultDomainDto,
  type NodeEnrollmentCreatedDto,
  type NodeEnrollmentDto,
  type NodePoolDto,
  type NodeProvisioningAuthMode,
  type NodeProvisioningJobDto,
  type NodeProvisioningStepStatus,
  type NodeRole,
  type NodeSshPreflightResultDto,
} from "@hosting-panel/contracts";
import { LoadError } from "@/components/shared/load-error";
import { LocalTime } from "@/components/shared/local-time";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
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
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { ChipToggle } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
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

type WizardMode = "one-liner" | "ssh";
type WizardStep = 1 | 2 | 3 | 4;

export function slugifyTopologyName(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function encodeBase64Utf8(text: string): string {
  if (typeof globalThis.btoa === "function") {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return globalThis.btoa(binary);
  }
  return Buffer.from(text, "utf8").toString("base64");
}

export interface BuildEnrollCommandOptions {
  readonly roles?: readonly NodeRole[];
  readonly bootstrapInfo?: ControlPlaneBootstrapInfoDto | null;
}

export function buildEnrollCommand(
  controlPlaneUrl: string,
  token: string,
  options?: BuildEnrollCommandOptions,
): string {
  const base = controlPlaneUrl.trim().replace(/\/+$/, "");
  const scriptUrl = `${base}/v1/nodes/bootstrap-script`;
  const rolesFlag =
    options?.roles && options.roles.length > 0 ? ` --roles ${options.roles.join(",")}` : "";
  const info = options?.bootstrapInfo;
  const versionFlag =
    info?.releaseVersion && /^\d+\.\d+\.\d+$/.test(info.releaseVersion)
      ? ` --version ${info.releaseVersion}`
      : "";

  if (info?.tlsPinRequired && info.tlsCaCertPem && info.tlsCaFingerprintSha256) {
    const caB64 = encodeBase64Utf8(info.tlsCaCertPem);
    return (
      `CA="$(mktemp)" && trap 'rm -f -- "$CA"' EXIT && ` +
      `printf '%s' '${caB64}' | base64 -d > "$CA" && ` +
      `curl -fsSL --cacert "$CA" ${scriptUrl} | ` +
      `sudo bash -s -- --control-plane-url ${base} --token ${token}${rolesFlag}${versionFlag} ` +
      `--ca-cert "$CA" --ca-sha256 ${info.tlsCaFingerprintSha256}`
    );
  }

  return `curl -fsSL ${scriptUrl} | sudo bash -s -- --control-plane-url ${base} --token ${token}${rolesFlag}${versionFlag}`;
}

export function resolveEnrollErrorText(m: Messages, payload: unknown): string {
  const err = (payload as { error?: { code?: string; details?: { reason?: string }[] } } | null)?.error;
  const code = refusalCode(err?.code, err?.details?.[0]?.reason);
  return code ? errorMessage(m, code) : m.errors.generic;
}

function stepStatusTone(status: NodeProvisioningStepStatus): Tone {
  switch (status) {
    case "succeeded":
      return "ok";
    case "running":
      return "busy";
    case "warning":
      return "warn";
    case "failed":
      return "down";
    default:
      return "idle";
  }
}

function formatGib(bytesStr: string | null): string {
  if (!bytesStr) return "—";
  const n = Number(bytesStr);
  if (!Number.isFinite(n) || n <= 0) return "—";
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

export interface NodeEnrollmentPanelProps {
  csrfToken: string;
  initialClusters: ClusterDto[];
  initialFaultDomains: FaultDomainDto[];
  initialEnrollments: NodeEnrollmentDto[];
  initialNodePools?: NodePoolDto[];
  enrollmentsReadFailed?: boolean;
  topologyReadFailed?: boolean;
  controlPlaneUrl?: string;
}

export function NodeEnrollmentPanel({
  csrfToken,
  initialClusters,
  initialFaultDomains,
  initialEnrollments,
  initialNodePools = [],
  enrollmentsReadFailed = false,
  topologyReadFailed = false,
  controlPlaneUrl,
}: NodeEnrollmentPanelProps) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const t = m.admin.hosts;
  const e = t.enrollments;
  const w = e.wizard;

  const [clusters] = React.useState<ClusterDto[]>(initialClusters);
  const [faultDomains, setFaultDomains] = React.useState<FaultDomainDto[]>(initialFaultDomains);
  const [enrollments, setEnrollments] = React.useState<NodeEnrollmentDto[]>(initialEnrollments);
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const [mode, setMode] = React.useState<WizardMode>("one-liner");
  const [step, setStep] = React.useState<WizardStep>(1);

  const [clusterId, setClusterId] = React.useState<string>(initialClusters[0]?.id ?? "");
  const [faultDomainId, setFaultDomainId] = React.useState<string>(
    () =>
      initialFaultDomains.find((fd) => fd.clusterId === (initialClusters[0]?.id ?? ""))?.id ??
      initialFaultDomains[0]?.id ??
      "",
  );
  const [nodePoolId, setNodePoolId] = React.useState<string>("");
  const [showNewFd, setShowNewFd] = React.useState<boolean>(false);
  const [fdName, setFdName] = React.useState("");
  const [fdSlug, setFdSlug] = React.useState("");
  const [fdSlugEdited, setFdSlugEdited] = React.useState(false);
  const [fdProvider, setFdProvider] = React.useState("");

  const [label, setLabel] = React.useState("");
  const [roles, setRoles] = React.useState<NodeRole[]>(["worker"]);
  const [ttlMinutes, setTtlMinutes] = React.useState<string>("60");

  // Ephemeral SSH inputs (RAM-only, wiped on close and after job launch)
  const [sshHost, setSshHost] = React.useState("");
  const [sshPort, setSshPort] = React.useState("22");
  const [sshUsername, setSshUsername] = React.useState("root");
  const [sshAuthMode, setSshAuthMode] = React.useState<NodeProvisioningAuthMode>("password");
  const [sshPassword, setSshPassword] = React.useState("");
  const [sshPrivateKey, setSshPrivateKey] = React.useState("");
  const [sshPassphrase, setSshPassphrase] = React.useState("");
  const [sudoPassword, setSudoPassword] = React.useState("");
  const [skipFirewall, setSkipFirewall] = React.useState(false);
  const [preflight, setPreflight] = React.useState<NodeSshPreflightResultDto | null>(null);
  const [hostKeyConfirmed, setHostKeyConfirmed] = React.useState(false);

  const [activeJob, setActiveJob] = React.useState<NodeProvisioningJobDto | null>(null);
  const [logsExpanded, setLogsExpanded] = React.useState(false);

  const [busy, setBusy] = React.useState<
    "createFd" | "createEnrollment" | "preflight" | "startJob" | "cancelJob" | "revoke" | null
  >(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [fdNotice, setFdNotice] = React.useState<string | null>(null);
  const [listNotice, setListNotice] = React.useState<{ tone: "ok" | "error"; text: string } | null>(null);

  // Strictly transient in-memory one-time state; wiped on close and never persisted across reloads.
  const [createdEnrollment, setCreatedEnrollment] = React.useState<{
    command: string;
    enrollment: NodeEnrollmentDto;
    tlsPinRequired: boolean;
  } | null>(null);
  const [copyState, setCopyState] = React.useState<"idle" | "copied" | "failed">("idle");

  const [revoking, setRevoking] = React.useState<NodeEnrollmentDto | null>(null);
  const [revokeError, setRevokeError] = React.useState<string | null>(null);

  const clusterFaultDomains = React.useMemo(
    () => faultDomains.filter((fd) => !clusterId || fd.clusterId === clusterId),
    [faultDomains, clusterId],
  );
  const clusterNodePools = React.useMemo(
    () => initialNodePools.filter((p) => !clusterId || p.clusterId === clusterId),
    [initialNodePools, clusterId],
  );
  const fdById = React.useMemo(() => new Map(faultDomains.map((fd) => [fd.id, fd])), [faultDomains]);

  function wipeEphemeralSshCredentials() {
    setSshPassword("");
    setSshPrivateKey("");
    setSshPassphrase("");
    setSudoPassword("");
  }

  function openDrawer(initialMode: WizardMode = "one-liner") {
    setMode(initialMode);
    setStep(1);
    setFormError(null);
    setFdNotice(null);
    setCopyState("idle");
    setCreatedEnrollment(null);
    setPreflight(null);
    setHostKeyConfirmed(false);
    setActiveJob(null);
    setLogsExpanded(false);
    wipeEphemeralSshCredentials();
    setShowNewFd(clusterFaultDomains.length === 0);
    setDrawerOpen(true);
  }

  function closeDrawer() {
    setDrawerOpen(false);
    setCreatedEnrollment(null);
    setActiveJob(null);
    setPreflight(null);
    setHostKeyConfirmed(false);
    setLogsExpanded(false);
    wipeEphemeralSshCredentials();
    setCopyState("idle");
    setFormError(null);
    setFdNotice(null);
    setStep(1);
  }

  // Subscribe to live SSE updates while an SSH provisioning job is running (with polling fallback)
  React.useEffect(() => {
    if (!drawerOpen || !activeJob || activeJob.status !== "running") return;
    const jobId = activeJob.jobId;
    let closed = false;
    let source: EventSource | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const applyUpdate = (next: NodeProvisioningJobDto) => {
      if (closed) return;
      setActiveJob(next);
      if (next.status === "succeeded") {
        setStep(4);
        router.refresh();
      } else if (next.status === "failed" || next.status === "cancelled") {
        router.refresh();
      }
    };

    const startPolling = () => {
      if (pollTimer !== null || closed) return;
      pollTimer = setInterval(async () => {
        try {
          const res = await fetch(`${BASE}/provisioning/jobs/${encodeURIComponent(jobId)}`);
          const json = (await res.json().catch(() => null)) as { data?: NodeProvisioningJobDto } | null;
          if (res.ok && json?.data) {
            applyUpdate(json.data);
          }
        } catch {
          // Ignore transient polling error
        }
      }, 2000);
    };

    if (typeof globalThis.EventSource === "function") {
      source = new EventSource(`${BASE}/provisioning/jobs/${encodeURIComponent(jobId)}/events`);
      source.addEventListener("job", (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as NodeProvisioningJobDto;
          applyUpdate(parsed);
        } catch {
          // Ignore malformed event
        }
      });
      source.onerror = () => {
        source?.close();
        source = null;
        startPolling();
      };
    } else {
      startPolling();
    }

    return () => {
      closed = true;
      source?.close();
      if (pollTimer !== null) clearInterval(pollTimer);
    };
  }, [drawerOpen, activeJob?.jobId, activeJob?.status, router]);

  function handleClusterChange(nextClusterId: string) {
    setClusterId(nextClusterId);
    const firstFd = faultDomains.find((fd) => fd.clusterId === nextClusterId);
    setFaultDomainId(firstFd?.id ?? "");
    setNodePoolId("");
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

  function validateTopologyStep(): boolean {
    if (!clusterId) {
      setFormError(e.noClusters);
      return false;
    }
    if (!faultDomainId) {
      setFormError(e.faultDomainRequired);
      return false;
    }
    if (!label.trim()) {
      setFormError(e.labelRequired);
      return false;
    }
    if (roles.length === 0) {
      setFormError(e.rolesRequired);
      return false;
    }
    return true;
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
    if (!validateTopologyStep()) return;

    if (mode === "ssh") {
      setStep(2);
      return;
    }

    const cleanLabel = label.trim();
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

      // Best-effort lookup of Control Plane TLS pin metadata (never fails enrollment generation)
      let bootstrapInfo: ControlPlaneBootstrapInfoDto | null = null;
      try {
        const infoRes = await fetch(`${BASE}/bootstrap-info`);
        if (infoRes.ok) {
          const infoJson = (await infoRes.json().catch(() => null)) as {
            data?: ControlPlaneBootstrapInfoDto;
          } | null;
          if (infoJson?.data) bootstrapInfo = infoJson.data;
        }
      } catch {
        // Optional metadata
      }

      const origin =
        controlPlaneUrl ??
        bootstrapInfo?.controlPlaneUrl ??
        (typeof window !== "undefined" && window.location?.origin
          ? window.location.origin
          : "https://control-plane.example.com");
      const command = buildEnrollCommand(origin, json.data.enrollmentToken, {
        roles: json.data.enrollment.intendedRoles,
        bootstrapInfo,
      });
      setEnrollments((prev) => [json.data!.enrollment, ...prev]);
      setCreatedEnrollment({
        command,
        enrollment: json.data.enrollment,
        tlsPinRequired: Boolean(bootstrapInfo?.tlsPinRequired),
      });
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

  function buildSshPayload() {
    const portNum = Number.parseInt(sshPort, 10);
    return {
      host: sshHost.trim(),
      port: Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22,
      username: sshUsername.trim() || "root",
      authMode: sshAuthMode,
      ...(sshAuthMode === "password"
        ? { sshPassword }
        : {
            sshPrivateKey,
            ...(sshPassphrase.length > 0 ? { sshPassphrase } : {}),
          }),
      ...(sshUsername.trim() !== "root" && sudoPassword.length > 0 ? { sudoPassword } : {}),
    };
  }

  async function handleRunPreflight(ev: React.FormEvent) {
    ev.preventDefault();
    setFormError(null);
    const hostClean = sshHost.trim();
    const userClean = sshUsername.trim();
    const hasSecret =
      sshAuthMode === "password" ? sshPassword.length > 0 : sshPrivateKey.trim().length >= 32;
    if (!hostClean || !userClean || !hasSecret) {
      setFormError(w.sshRequired);
      return;
    }

    setBusy("preflight");
    setPreflight(null);
    setHostKeyConfirmed(false);
    try {
      const res = await fetch(`${BASE}/provisioning/preflight`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ ssh: buildSshPayload() }),
      });
      const json = (await res.json().catch(() => null)) as {
        data?: NodeSshPreflightResultDto;
      } | null;
      if (!res.ok || !json?.data) {
        setFormError(resolveEnrollErrorText(m, json));
        return;
      }
      setPreflight(json.data);
    } catch {
      setFormError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleStartSshProvisioning() {
    setFormError(null);
    if (!preflight) {
      setFormError(w.sshRequired);
      return;
    }
    if (!hostKeyConfirmed) {
      setFormError(w.confirmHostKeyRequired);
      return;
    }

    setBusy("startJob");
    try {
      const res = await fetch(`${BASE}/provisioning/jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          clusterId,
          faultDomainId,
          label: label.trim(),
          intendedRoles: roles,
          ...(nodePoolId ? { nodePoolId } : {}),
          skipFirewall,
          ...(controlPlaneUrl ? { controlPlaneUrl } : {}),
          ssh: buildSshPayload(),
          confirmedHostKeyFingerprintSha256: preflight.hostKeyFingerprintSha256,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        data?: NodeProvisioningJobDto;
      } | null;
      if (!res.ok || !json?.data) {
        setFormError(resolveEnrollErrorText(m, json));
        return;
      }

      // Immediately wipe ephemeral SSH secrets from browser memory once handed to the Control Plane
      wipeEphemeralSshCredentials();
      setActiveJob(json.data);
      setStep(json.data.status === "succeeded" ? 4 : 3);
      router.refresh();
    } catch {
      setFormError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleCancelJob() {
    if (!activeJob) return;
    setBusy("cancelJob");
    try {
      const res = await fetch(
        `${BASE}/provisioning/jobs/${encodeURIComponent(activeJob.jobId)}/cancel`,
        {
          method: "POST",
          headers: { "X-CSRF-Token": csrfToken },
        },
      );
      const json = (await res.json().catch(() => null)) as {
        data?: NodeProvisioningJobDto;
      } | null;
      if (res.ok && json?.data) {
        setActiveJob(json.data);
      }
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

  const hasSshCredentials =
    sshAuthMode === "password" ? sshPassword.length > 0 : sshPrivateKey.trim().length >= 32;

  const wizardStepLabels: readonly [WizardStep, string][] = [
    [1, w.stepTopology],
    [2, w.stepSshPreflight],
    [3, w.stepProgress],
    [4, w.stepReady],
  ];

  return (
    <>
      <Panel
        title={e.title}
        description={e.hint}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={() => openDrawer("ssh")}>
              <AddIcon aria-hidden />
              {w.openSshWizard}
            </Button>
            <Button type="button" variant="outline" onClick={() => openDrawer("one-liner")}>
              {e.addNode}
            </Button>
          </div>
        }
      >
        {listNotice ? (
          <div className="border-b px-5 py-3">
            <Alert
              variant={listNotice.tone === "error" ? "destructive" : "default"}
              role={listNotice.tone === "error" ? "alert" : "status"}
            >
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
        {mode === "ssh" && !createdEnrollment ? (
          <ol className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label={e.drawerTitle}>
            {wizardStepLabels.map(([num, title]) => {
              const active = step === num;
              const done = step > num;
              return (
                <li
                  key={num}
                  aria-current={active ? "step" : undefined}
                  className={
                    active
                      ? "rounded-md border border-border bg-surface-2 px-3 py-2 text-caption font-medium text-foreground"
                      : done
                        ? "rounded-md border border-border bg-surface px-3 py-2 text-caption text-ok"
                        : "rounded-md border border-border bg-surface px-3 py-2 text-caption text-muted"
                  }
                >
                  {title}
                </li>
              );
            })}
          </ol>
        ) : null}

        {createdEnrollment ? (
          <div className="space-y-4">
            <Alert variant="warn" role="status">
              <AlertDescription>{e.commandNotice}</AlertDescription>
            </Alert>

            {createdEnrollment.tlsPinRequired ? (
              <Alert variant="default" role="status">
                <AlertDescription>{w.stagingTlsNotice}</AlertDescription>
              </Alert>
            ) : null}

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
        ) : step === 1 ? (
          <form onSubmit={handleCreateEnrollment} className="space-y-5" noValidate>
            <fieldset className="space-y-2">
              <legend className="text-label font-medium text-text-2">{w.modeLegend}</legend>
              <div className="flex flex-wrap gap-2">
                <ChipToggle
                  selected={mode === "ssh"}
                  disabled={busy !== null}
                  onToggle={() => {
                    setFormError(null);
                    setMode("ssh");
                  }}
                >
                  {w.modeSsh}
                </ChipToggle>
                <ChipToggle
                  selected={mode === "one-liner"}
                  disabled={busy !== null}
                  onToggle={() => {
                    setFormError(null);
                    setMode("one-liner");
                  }}
                >
                  {w.modeOneLiner}
                </ChipToggle>
              </div>
              <p className="text-caption text-muted">
                {mode === "ssh" ? w.modeSshHint : w.modeOneLinerHint}
              </p>
            </fieldset>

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
                    <p id="node-fd-slug-hint" className="text-caption text-muted">
                      {e.fdSlugHint}
                    </p>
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
              <p id="node-enroll-label-hint" className="text-caption text-muted">
                {e.nodeLabelHint}
              </p>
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

            {mode === "ssh" && clusterNodePools.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="node-enroll-pool">{w.nodePoolLabel}</Label>
                <NativeSelect
                  id="node-enroll-pool"
                  value={nodePoolId}
                  onChange={(ev) => setNodePoolId(ev.target.value)}
                  disabled={busy !== null}
                >
                  <option value="">{w.nodePoolNone}</option>
                  {clusterNodePools.map((pool) => (
                    <option key={pool.id} value={pool.id}>
                      {pool.name} ({pool.isolationPolicy})
                    </option>
                  ))}
                </NativeSelect>
              </div>
            ) : null}

            {mode === "one-liner" ? (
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
            ) : null}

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
                {mode === "ssh"
                  ? w.continueToSsh
                  : busy === "createEnrollment"
                    ? e.generating
                    : e.generate}
              </Button>
            </div>
          </form>
        ) : step === 2 ? (
          <form onSubmit={handleRunPreflight} className="space-y-4" noValidate>
            <Alert variant="default" role="status">
              <AlertDescription>{w.sshEphemeralNotice}</AlertDescription>
            </Alert>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="ssh-host">{w.sshHostLabel}</Label>
                <Input
                  id="ssh-host"
                  value={sshHost}
                  onChange={(ev) => {
                    setSshHost(ev.target.value);
                    setPreflight(null);
                    setHostKeyConfirmed(false);
                  }}
                  placeholder={w.sshHostPlaceholder}
                  disabled={busy !== null}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ssh-port">{w.sshPortLabel}</Label>
                <Input
                  id="ssh-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={sshPort}
                  onChange={(ev) => {
                    setSshPort(ev.target.value);
                    setPreflight(null);
                    setHostKeyConfirmed(false);
                  }}
                  disabled={busy !== null}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ssh-username">{w.sshUserLabel}</Label>
              <Input
                id="ssh-username"
                value={sshUsername}
                onChange={(ev) => setSshUsername(ev.target.value)}
                disabled={busy !== null}
              />
            </div>

            <fieldset className="space-y-2">
              <legend className="text-label font-medium text-text-2">{w.sshAuthLabel}</legend>
              <div className="flex flex-wrap gap-2">
                <ChipToggle
                  selected={sshAuthMode === "password"}
                  disabled={busy !== null}
                  onToggle={() => setSshAuthMode("password")}
                >
                  {w.sshAuthPassword}
                </ChipToggle>
                <ChipToggle
                  selected={sshAuthMode === "private-key"}
                  disabled={busy !== null}
                  onToggle={() => setSshAuthMode("private-key")}
                >
                  {w.sshAuthPrivateKey}
                </ChipToggle>
              </div>
            </fieldset>

            {sshAuthMode === "password" ? (
              <div className="space-y-1.5">
                <Label htmlFor="ssh-password">{w.sshPasswordLabel}</Label>
                <Input
                  id="ssh-password"
                  type="password"
                  autoComplete="new-password"
                  value={sshPassword}
                  onChange={(ev) => setSshPassword(ev.target.value)}
                  disabled={busy !== null}
                />
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="ssh-private-key">{w.sshPrivateKeyLabel}</Label>
                  <Textarea
                    id="ssh-private-key"
                    rows={5}
                    value={sshPrivateKey}
                    onChange={(ev) => setSshPrivateKey(ev.target.value)}
                    placeholder={w.sshPrivateKeyPlaceholder}
                    disabled={busy !== null}
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ssh-passphrase">{w.sshPassphraseLabel}</Label>
                  <Input
                    id="ssh-passphrase"
                    type="password"
                    autoComplete="new-password"
                    value={sshPassphrase}
                    onChange={(ev) => setSshPassphrase(ev.target.value)}
                    disabled={busy !== null}
                  />
                </div>
              </>
            )}

            {sshUsername.trim() !== "root" ? (
              <div className="space-y-1.5">
                <Label htmlFor="ssh-sudo-password">{w.sudoPasswordLabel}</Label>
                <Input
                  id="ssh-sudo-password"
                  type="password"
                  autoComplete="new-password"
                  value={sudoPassword}
                  onChange={(ev) => setSudoPassword(ev.target.value)}
                  disabled={busy !== null}
                />
              </div>
            ) : null}

            <label className="flex items-center gap-2 text-body text-foreground">
              <input
                type="checkbox"
                checked={skipFirewall}
                onChange={(ev) => setSkipFirewall(ev.target.checked)}
                disabled={busy !== null}
              />
              <span>{w.skipFirewallLabel}</span>
            </label>

            <div className="flex justify-end">
              <Button type="submit" variant="outline" disabled={busy !== null}>
                {busy === "preflight" ? w.runningPreflight : w.runPreflight}
              </Button>
            </div>

            {preflight ? (
              <div
                data-testid="ssh-preflight-result"
                className="space-y-3 rounded-md border border-border bg-surface-2 p-4 text-body"
              >
                <p className="font-medium text-foreground">{w.preflightTitle}</p>
                <div className="space-y-1.5 text-caption">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-2">{w.preflightFingerprint}</span>
                    <span className="font-mono text-foreground select-all">
                      {preflight.hostKeyFingerprintSha256}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-2">{w.preflightOs}</span>
                    <span className="text-foreground">
                      {preflight.osId ?? "?"} {preflight.osVersion ?? ""} ({preflight.architecture ?? "?"})
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-2">{w.preflightHardware}</span>
                    <span className="text-foreground">
                      {preflight.totalCpuMilli ? `${preflight.totalCpuMilli / 1000} vCPU` : "—"} ·{" "}
                      {formatGib(preflight.totalMemoryBytes)} RAM · {formatGib(preflight.totalStorageBytes)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-2">{w.preflightDocker}</span>
                    <Tag>{preflight.dockerInstalled ? w.installed : w.willInstall}</Tag>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-2">{w.preflightWireguard}</span>
                    <Tag>{preflight.wireguardInstalled ? w.installed : w.willInstall}</Tag>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-2">{w.preflightSshPorts}</span>
                    <span className="font-mono text-foreground">
                      {preflight.detectedSshPorts.join(", ")}
                    </span>
                  </div>
                </div>

                {preflight.warnings.length > 0 ? (
                  <Alert variant="warn" role="status">
                    <AlertDescription>{preflight.warnings.join(" ")}</AlertDescription>
                  </Alert>
                ) : null}

                <label className="flex items-start gap-2 pt-1 text-body text-foreground">
                  <input
                    id="ssh-confirm-host-key"
                    type="checkbox"
                    checked={hostKeyConfirmed}
                    onChange={(ev) => setHostKeyConfirmed(ev.target.checked)}
                    disabled={busy !== null}
                  />
                  <span>{w.confirmHostKey}</span>
                </label>
              </div>
            ) : null}

            {formError ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => {
                  setFormError(null);
                  setStep(1);
                }}
              >
                {w.back}
              </Button>
              <Button
                type="button"
                disabled={busy !== null || !preflight || !hostKeyConfirmed || !hasSshCredentials}
                onClick={handleStartSshProvisioning}
              >
                {busy === "startJob" ? w.startingProvisioning : w.startProvisioning}
              </Button>
            </div>
          </form>
        ) : step === 3 && activeJob ? (
          <div className="space-y-4">
            <ul data-testid="provisioning-steps" className="space-y-2">
              {NODE_PROVISIONING_STEP_KEYS.map((key) => {
                const st = activeJob.steps.find((s) => s.key === key);
                const status = st?.status ?? "pending";
                return (
                  <li
                    key={key}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-2 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-body font-medium text-foreground">{w.steps[key]}</div>
                      {st?.message ? (
                        <div className="truncate text-caption text-muted">{st.message}</div>
                      ) : null}
                    </div>
                    <StatusPill tone={stepStatusTone(status)}>{w.stepStatuses[status]}</StatusPill>
                  </li>
                );
              })}
            </ul>

            {activeJob.errorMessage ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{activeJob.errorMessage}</AlertDescription>
              </Alert>
            ) : null}

            <div className="space-y-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setLogsExpanded((prev) => !prev)}
              >
                {logsExpanded ? w.hideLogs : w.showLogs}
              </Button>
              {logsExpanded ? (
                <pre
                  data-testid="provisioning-logs"
                  className="max-h-60 overflow-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-caption text-foreground"
                >
                  {activeJob.logs.length > 0 ? activeJob.logs.join("\n") : w.noLogsYet}
                </pre>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
              {activeJob.status === "running" ? (
                <Button
                  type="button"
                  variant="destructive"
                  disabled={busy === "cancelJob"}
                  onClick={handleCancelJob}
                >
                  {busy === "cancelJob" ? w.cancellingJob : w.cancelJob}
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setActiveJob(null);
                      setHostKeyConfirmed(false);
                      setFormError(null);
                      setStep(2);
                    }}
                  >
                    {w.retryJob}
                  </Button>
                  <Button type="button" onClick={closeDrawer}>
                    {e.done}
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : step === 4 && activeJob ? (
          <div className="space-y-4">
            <Alert variant="default" role="status">
              <AlertDescription>
                <span className="font-medium text-foreground">{w.readyTitle}</span> — {w.readyDesc}
              </AlertDescription>
            </Alert>

            {activeJob.wireguardStatus === "configured_pending_udp" ? (
              <Alert variant="warn" role="status">
                <AlertDescription>{w.wireguardPendingNotice}</AlertDescription>
              </Alert>
            ) : null}

            <div className="rounded-md border border-border bg-surface-2 p-4 space-y-2 text-body">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{w.readyHostId}</span>
                <span className="font-mono text-caption text-foreground">
                  {activeJob.enrolledHostId ?? "—"}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{w.readyWireguardIp}</span>
                <span className="font-mono text-caption text-foreground">
                  {activeJob.wireguardIp ?? "—"}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{w.readyTunnelExecutor}</span>
                <StatusPill tone={activeJob.tunnelStatus.executorConnected ? "ok" : "warn"}>
                  {activeJob.tunnelStatus.executorConnected ? w.connected : w.connecting}
                </StatusPill>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-2">{w.readyTunnelAgent}</span>
                <StatusPill tone={activeJob.tunnelStatus.hostAgentConnected ? "ok" : "warn"}>
                  {activeJob.tunnelStatus.hostAgentConnected ? w.connected : w.connecting}
                </StatusPill>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
              {activeJob.enrolledHostId ? (
                <Link
                  href={`/admin/hosts/${activeJob.enrolledHostId}`}
                  className={buttonVariants({ variant: "outline" })}
                >
                  {w.openHostDetail}
                </Link>
              ) : null}
              <Button type="button" onClick={closeDrawer}>
                {e.done}
              </Button>
            </div>
          </div>
        ) : null}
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
