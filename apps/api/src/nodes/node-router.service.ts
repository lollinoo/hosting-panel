import { Inject, Injectable } from "@nestjs/common";
import {
  APP_STACK_FILES_RESULT_SCHEMAS,
  ApiErrorEnvelopeSchema,
  AppStackComponentActionIpcResultSchema,
  AppStackComponentsRemoveIpcResultSchema,
  AppStackCreateIpcResultSchema,
  AppStackImageResolveIpcResultSchema,
  AppStackLinksIpcResultSchema,
  AppStackLogsIpcResultSchema,
  AppStackPrepareIpcResultSchema,
  AppStackPullIpcResultSchema,
  AppStackRemoveIpcResultSchema,
  AppStackRoutesIpcResultSchema,
  AppStackStatusIpcResultSchema,
  AppStackStopIpcResultSchema,
  AppStackTaskReadIpcResultSchema,
  AppStackTaskRunIpcResultSchema,
  AppStackWritableSizesIpcResultSchema,
  BACKUPS_RESULT_SCHEMAS,
  CertificateStatusReportWireSchema,
  DecommissionWorkerIpcResultSchema,
  EdgeRouteKeySchema,
  EdgeRouteListIpcResultSchema,
  EdgeRouteRemoveIpcResultSchema,
  EdgeRouteUpsertIpcResultSchema,
  EmptyDataEnvelopeSchema,
  ErrorCodeSchema,
  ExecutorHealthResponseSchema,
  FencingLeaseListIpcResultSchema,
  FencingLeaseRecordIpcDtoSchema,
  FencingLeaseReleaseIpcResultSchema,
  FencingLeaseRenewIpcResultSchema,
  HostAgentHealthResponseSchema,
  HostFirewallStateWireSchema,
  HostJobStateWireSchema,
  HostJournalLineWireSchema,
  HostOsPackagesWireSchema,
  HostServiceStateWireSchema,
  HostTelemetryWireSchema,
  IngressEnsureIpcResultSchema,
  MANUAL_TLS_RESULT_SCHEMAS,
  MailRelayStatusReportWireSchema,
  MailTestIpcResponseSchema,
  ObservedServiceStateWireSchema,
  PanelContainerRestartWireSchema,
  PanelContainerStatusWireSchema,
  PanelContainersDataEnvelopeSchema,
  PanelMailIpcResponseSchema,
  SITE_DATABASES_RESULT_SCHEMAS,
  SITE_FILES_RESULT_SCHEMAS,
  SftpApplyIpcResponseSchema,
  SftpStatusReportWireSchema,
  SharedReadinessReportWireSchema,
  TerminalEndedEnvelopeSchema,
  TerminalOpenWireSchema,
  TerminalReadWireSchema,
  TerminalSessionsEnvelopeSchema,
  WireguardPeersProbeResultSchema,
  WireguardReconcileIpcResultSchema,
  type AppStackComponentActionIpcResult,
  type AppStackComponentIpcRequest,
  type AppStackComponentsRemoveIpcRequest,
  type AppStackComponentsRemoveIpcResult,
  type AppStackCreateIpcRequest,
  type AppStackCreateIpcResult,
  type AppStackImageResolveIpcRequest,
  type AppStackImageResolveIpcResult,
  type AppStackLinksIpcRequest,
  type AppStackLinksIpcResult,
  type AppStackLogsIpcRequest,
  type AppStackPlanIpcRequest,
  type AppStackPrepareIpcResult,
  type AppStackPullIpcRequest,
  type AppStackPullIpcResult,
  type AppStackRefIpcRequest,
  type AppStackRemoveIpcRequest,
  type AppStackRemoveIpcResult,
  type AppStackRoutesIpcRequest,
  type AppStackRoutesIpcResult,
  type AppStackStatusIpcRequest,
  type AppStackStatusIpcResult,
  type AppStackStopIpcRequest,
  type AppStackStopIpcResult,
  type AppStackTaskReadIpcRequest,
  type AppStackTaskReadIpcResult,
  type AppStackTaskRunIpcRequest,
  type AppStackTaskRunIpcResult,
  type AppStackTerminalOpenIpcRequest,
  type AppStackWritableSizesIpcResult,
  type CertificateStatusIpcRequest,
  type DecommissionWorkerIpcRequest,
  type DecommissionWorkerIpcResult,
  type DeployServiceIpcRequest,
  type DnsProviderApplyRequest,
  type EdgeRouteListIpcResult,
  type EdgeRouteRemoveIpcResult,
  type EdgeRouteUpsertIpcRequest,
  type EdgeRouteUpsertIpcResult,
  type ErrorCode,
  type ExecutorHealthResponse,
  type FencingLeaseListIpcResult,
  type FencingLeaseRecordIpcDto,
  type FencingLeaseRegisterIpcRequest,
  type FencingLeaseReleaseIpcResult,
  type FencingLeaseRenewIpcRequest,
  type FencingLeaseRenewIpcResult,
  type HostAgentHealthResponse,
  type IngressEnsureIpcResult,
  type NodeTunnelComponent,
  type ObservedServiceStateWire,
  type PanelContainer,
  type ServiceInstanceActionIpcRequest,
  type ServiceLogsIpcRequest,
  type SharedReadinessReport,
  type SiteJobIpcRequest,
  type SitePurgeIpcRequest,
  type SiteRoutesIpcRequest,
  type WireguardPeersProbeResult,
  type WireguardReconcileIpcRequest,
  type WireguardReconcileIpcResult,
} from "@hosting-panel/contracts";
import {
  eq,
  findAppStackHostInfo,
  findSiteHostInfo,
  hosts,
  type AppStackHostInfo,
  type DatabaseClient,
  type SiteHostInfo,
} from "@hosting-panel/database";
import {
  APP_STACK_COMPONENT_TIMEOUT_MS,
  APP_STACK_CREATE_TIMEOUT_MS,
  APP_STACK_LINKS_TIMEOUT_MS,
  APP_STACK_LOGS_TIMEOUT_MS,
  APP_STACK_PREPARE_TIMEOUT_MS,
  APP_STACK_PULL_TIMEOUT_MS,
  APP_STACK_REMOVE_TIMEOUT_MS,
  APP_STACK_RESOLVE_TIMEOUT_MS,
  APP_STACK_ROUTES_TIMEOUT_MS,
  APP_STACK_SIZES_TIMEOUT_MS,
  APP_STACK_STATUS_TIMEOUT_MS,
  APP_STACK_STOP_TIMEOUT_MS,
  APP_STACK_TASK_READ_TIMEOUT_MS,
  APP_STACK_TASK_RUN_MARGIN_MS,
  APP_STACK_TASK_RUN_PATH,
  BACKUPS_SITE_IDLE_TIMEOUT_MS,
  BACKUPS_TEST_TIMEOUT_MS,
  BACKUPS_TIMEOUT_MS,
  ExecutorIpcClientError,
  MANUAL_TLS_PROBE_TIMEOUT_MS,
  MANUAL_TLS_PUBLISH_EVICT_TIMEOUT_MS,
  MANUAL_TLS_PUBLISH_TIMEOUT_MS,
  MANUAL_TLS_PUT_TIMEOUT_MS,
  MANUAL_TLS_QUICK_TIMEOUT_MS,
  SFTP_APPLY_TIMEOUT_MS,
  SFTP_STATUS_TIMEOUT_MS,
  SITE_DATABASES_SIGNON_TIMEOUT_MS,
  SITE_DATABASES_TIMEOUT_MS,
  SITE_FILES_ARCHIVE_TIMEOUT_MS,
  SITE_FILES_DELETE_TIMEOUT_MS,
  SITE_FILES_TIMEOUT_MS,
  UNREADABLE_CHANGE_ANSWER_PREFIX,
  appStackTaskReadPath,
  assertSafeIdentifier,
  parseWordpressJobResult,
  siteJobWaitMs,
} from "@hosting-panel/docker-executor";
import type {
  AppStackFilesPort,
  AppStackFilesRequest,
  AppStackFilesResult,
  AppStackTerminalPort,
  ApprovedServiceSpec,
  BackupsRequest,
  BackupsResult,
  CertificateStatusReport,
  DockerExecutionResult,
  DockerExecutorPort,
  MailRelayApplyRequest,
  MailRelayStatusReport,
  MailTestRequest,
  MailTestResult,
  ManualTlsRequest,
  ManualTlsResult,
  PanelContainerStatus,
  PanelMailRequest,
  PanelMailResult,
  PinnedPanelContainer,
  ServiceLogLine,
  SftpAccessApplyRequest,
  SftpApplyResult,
  SftpStatusReport,
  SiteDatabasesRequest,
  SiteDatabasesResult,
  SiteFilesRequest,
  SiteFilesResult,
  SiteJobRequest,
  SiteJobResult,
  SiteRoutesRequest,
  StackExecutorPort,
  StackTaskExecutorPort,
  TerminalEnded,
  TerminalOpenRequest,
  TerminalOpenResult,
  TerminalReadResult,
  TerminalSessionRecord,
} from "@hosting-panel/executor-contracts";
import { HostAgentIpcClientError } from "@hosting-panel/host-agent";
import {
  createApprovedHostMaintenanceCommand,
  createApprovedHostSecurityCommand,
  type ApprovedHostMaintenanceCommand,
  type ApprovedHostSecurityCommand,
  type HostAgentPort,
  type HostFirewallSets,
  type HostFirewallState,
  type HostJob,
  type HostJobState,
  type HostJournalLine,
  type HostJournalUnit,
  type HostMaintenanceResult,
  type HostOsPackages,
  type HostSecurityResult,
  type HostServiceState,
  type HostTelemetry,
} from "@hosting-panel/host-agent-contracts";
import { z } from "zod";
import { ControlPlaneError } from "../common/control-plane.error.js";
import {
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  HOST_AGENT_TOKEN,
} from "../tokens.js";
import {
  NodeTunnelHubService,
  TunnelRpcError,
  type NodeTunnelRpcReply,
} from "./node-tunnel-hub.service.js";

const DEPLOY_TIMEOUT_MS = 300_000;
const SITE_PURGE_TIMEOUT_MS = 120_000;
const MAIL_RELAY_APPLY_TIMEOUT_MS = 300_000;
const DNS_PROVIDER_APPLY_TIMEOUT_MS = 300_000;
const PANEL_CONTAINERS_TIMEOUT_MS = 10_000;
const PANEL_LOGS_TIMEOUT_MS = 35_000;
const TERMINAL_OPEN_TIMEOUT_MS = 20_000;
const TERMINAL_WRITE_TIMEOUT_MS = 10_000;
const TERMINAL_READ_TIMEOUT_MS = 35_000;
const TERMINAL_CLOSE_TIMEOUT_MS = 20_000;
const TERMINAL_LIST_TIMEOUT_MS = 10_000;
const PANEL_RESTART_TIMEOUT_MS = 35_000;
const PANEL_APPLY_TIMEOUT_MS = 900_000;
const FENCING_LEASE_TIMEOUT_MS = 10_000;
const WIREGUARD_PEERS_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_HOST_AGENT_TIMEOUT_MS = 20_000;
const REMOTE_HOST_UNAVAILABLE_MESSAGE =
  "The server hosting this resource is temporarily unavailable. Try again in a moment.";
const REMOTE_HOST_UNREACHABLE_DETAIL =
  "The selected remote server is currently unreachable.";
const REMOTE_HOST_REVOKED_MESSAGE =
  "The server hosting this resource is no longer enrolled.";

const ExecutionResultDataEnvelopeSchema = z.object({
  data: z.object({
    operationId: z.string().min(1),
    status: z.enum([
      "queued",
      "processing",
      "accepted",
      "reconciling",
      "succeeded",
      "failed",
      "unknown",
      "cancelled",
    ]),
    message: z.string().optional(),
    internalDockerRef: z.string().optional(),
    containerStatus: z.enum(["running", "stopped"]).optional(),
    ingressConfigured: z.boolean().optional(),
  }),
});

const SiteJobResultDataEnvelopeSchema = z.object({
  data: z.object({
    jobId: z.string().min(1),
    exitCode: z.number().int(),
    outputTail: z.string(),
    result: z.unknown().optional(),
  }),
});

const ServiceLogsDataEnvelopeSchema = z.object({
  data: z.array(
    z.object({
      at: z.string().nullable(),
      stream: z.enum(["stdout", "stderr"]),
      text: z.string(),
    }),
  ),
});

const ObservedStateDataEnvelopeSchema = z.object({
  data: ObservedServiceStateWireSchema.nullable(),
});

const IngressEnsureDataEnvelopeSchema = z.object({
  data: IngressEnsureIpcResultSchema,
});

const HostMaintenanceResultEnvelopeSchema = z.object({
  data: z.object({
    operationId: z.string().min(1),
    hostId: z.string().min(1),
    action: z.string().min(1),
    status: z.enum(["succeeded", "failed"]),
    output: z.string().optional(),
  }),
});

const HostSecurityResultEnvelopeSchema = z.object({
  data: z.object({
    operationId: z.string().min(1),
    hostId: z.string().min(1),
    policyRef: z.string().min(1),
    status: z.enum(["succeeded", "failed"]),
    output: z.string().optional(),
  }),
});

const HostTelemetryEnvelopeSchema = z.object({
  data: HostTelemetryWireSchema,
});

const READ_ONLY_BACKUPS_ACTIONS = new Set<BackupsRequest["action"]>([
  "test",
  "status",
  "readArchive",
  "siteState",
  "siteIdle",
]);

const CHANGE_BACKUPS_ACTIONS = new Set<BackupsRequest["action"]>([
  "localInit",
  "archiveUpload",
  "ageChallenge",
  "start",
  "restore",
  "archive",
  "panelStart",
  "stackStart",
  "stackRestore",
  "stackForget",
  "stackArchive",
]);

const READ_ONLY_SITE_FILES_OPS = new Set<SiteFilesRequest["op"]>([
  "list",
  "stat",
  "read",
  "import.stat",
]);

const READ_ONLY_APP_FILES_OPS = new Set<AppStackFilesRequest["op"]>(["list", "read"]);

function unreadableChangeAnswer(what: string): ExecutorIpcClientError {
  return new ExecutorIpcClientError(
    `${UNREADABLE_CHANGE_ANSWER_PREFIX}${what}`,
    "OPERATION_AMBIGUOUS",
    502,
    true,
  );
}

function assertValidFencingWorkloadId(workloadId: string): void {
  let hasControlChar = false;
  for (let i = 0; i < workloadId.length; i += 1) {
    const code = workloadId.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      hasControlChar = true;
      break;
    }
  }
  const trimmed = workloadId.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    trimmed !== workloadId ||
    workloadId.includes("/") ||
    workloadId.includes("\\") ||
    hasControlChar
  ) {
    throw new ControlPlaneError("VALIDATION_ERROR", "Invalid fencing workloadId.");
  }
}

export class TunnelDockerExecutorAdapter
  implements
    DockerExecutorPort,
    StackExecutorPort,
    AppStackTerminalPort,
    AppStackFilesPort,
    StackTaskExecutorPort
{
  public constructor(
    private readonly hostId: string,
    private readonly hub: NodeTunnelHubService,
  ) {}

  public get isRuntimeAvailable(): boolean {
    return this.hub.isConnected(this.hostId, "docker-executor");
  }

  public async checkHealth(): Promise<ExecutorHealthResponse> {
    const json = await this.#sendSignedJsonRequest("GET", "/v1/health");
    return ExecutorHealthResponseSchema.parse(json);
  }

  public async pingEngine(): Promise<boolean> {
    const health = await this.checkHealth();
    return Boolean(health.dockerEngineReachable);
  }

  public async ensureIngressProxy(): Promise<IngressEnsureIpcResult> {
    const json = await this.#sendSignedJsonRequest("POST", "/v1/ingress/ensure", {});
    return IngressEnsureDataEnvelopeSchema.parse(json).data;
  }

  public async applyEdgeRoute(req: EdgeRouteUpsertIpcRequest): Promise<EdgeRouteUpsertIpcResult> {
    const json = await this.#sendSignedJsonRequest("POST", "/v1/edge/routes", req, undefined, {
      readOnly: false,
    });
    return z.object({ data: EdgeRouteUpsertIpcResultSchema }).parse(json).data;
  }

  public async removeEdgeRoute(routeKey: string): Promise<EdgeRouteRemoveIpcResult> {
    const parsedKey = EdgeRouteKeySchema.safeParse(routeKey);
    if (!parsedKey.success) {
      throw new ControlPlaneError("VALIDATION_ERROR", "Invalid edge routeKey.");
    }
    const json = await this.#sendSignedJsonRequest(
      "DELETE",
      `/v1/edge/routes/${encodeURIComponent(parsedKey.data)}`,
      undefined,
      undefined,
      { readOnly: false },
    );
    return z.object({ data: EdgeRouteRemoveIpcResultSchema }).parse(json).data;
  }

  public async listEdgeRoutes(): Promise<EdgeRouteListIpcResult> {
    const json = await this.#sendSignedJsonRequest("GET", "/v1/edge/routes", undefined, undefined, {
      readOnly: true,
    });
    return z.object({ data: EdgeRouteListIpcResultSchema }).parse(json).data;
  }

  public async registerFencingLease(
    req: FencingLeaseRegisterIpcRequest,
  ): Promise<FencingLeaseRecordIpcDto> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/fencing/leases",
      req,
      FENCING_LEASE_TIMEOUT_MS,
    );
    return z.object({ data: FencingLeaseRecordIpcDtoSchema }).parse(json).data;
  }

  public async renewFencingLease(
    req: FencingLeaseRenewIpcRequest,
  ): Promise<FencingLeaseRenewIpcResult> {
    assertValidFencingWorkloadId(req.workloadId);
    const json = await this.#sendSignedJsonRequest(
      "POST",
      `/v1/fencing/leases/${encodeURIComponent(req.workloadId)}/renew`,
      req,
      FENCING_LEASE_TIMEOUT_MS,
    );
    return z.object({ data: FencingLeaseRenewIpcResultSchema }).parse(json).data;
  }

  public async releaseFencingLease(
    workloadId: string,
  ): Promise<FencingLeaseReleaseIpcResult> {
    assertValidFencingWorkloadId(workloadId);
    const json = await this.#sendSignedJsonRequest(
      "DELETE",
      `/v1/fencing/leases/${encodeURIComponent(workloadId)}`,
      undefined,
      FENCING_LEASE_TIMEOUT_MS,
    );
    return z.object({ data: FencingLeaseReleaseIpcResultSchema }).parse(json).data;
  }

  public async listFencingLeases(): Promise<FencingLeaseListIpcResult> {
    const json = await this.#sendSignedJsonRequest(
      "GET",
      "/v1/fencing/leases",
      undefined,
      FENCING_LEASE_TIMEOUT_MS,
      { readOnly: true },
    );
    return z.object({ data: FencingLeaseListIpcResultSchema }).parse(json).data;
  }

  public async deployService(spec: ApprovedServiceSpec): Promise<DockerExecutionResult> {
    const rawRecord = spec as unknown as Record<string, unknown>;
    const { resolvedSecrets: _rs, __brand: _brand, ...extraConfig } = rawRecord;

    const payload: DeployServiceIpcRequest = {
      spec: {
        ...(extraConfig as Record<string, unknown>),
        serviceInstanceId: spec.serviceInstanceId,
        siteId: spec.siteId,
        organizationId: spec.organizationId,
        image: spec.image,
        containerName: spec.containerName,
        env: { ...spec.env },
        portBindings: spec.portBindings.map((pb) => ({ ...pb })),
        resourceLimits: spec.resourceLimits ? { ...spec.resourceLimits } : null,
        ...(spec.revisionNumber !== undefined ? { revisionNumber: spec.revisionNumber } : {}),
        ...(spec.specHash !== undefined ? { specHash: spec.specHash } : {}),
        ...(spec.domains !== undefined ? { domains: [...spec.domains] } : {}),
        ...(spec.hostRoutes !== undefined
          ? { hostRoutes: spec.hostRoutes.map((r) => ({ ...r })) }
          : {}),
        ...(spec.exposeHttp !== undefined ? { exposeHttp: spec.exposeHttp } : {}),
        ...(spec.siteMail !== undefined ? { siteMail: spec.siteMail } : {}),
        ...(spec.phpIni !== undefined ? { phpIni: { ...spec.phpIni } } : {}),
        ...(spec.internalPort !== undefined ? { internalPort: spec.internalPort } : {}),
        ...(spec.pidsLimit !== undefined ? { pidsLimit: spec.pidsLimit } : {}),
        ...(spec.volumeMounts !== undefined
          ? { volumeMounts: spec.volumeMounts.map((m) => ({ ...m })) }
          : {}),
        ...(spec.upstreamBind !== undefined ? { upstreamBind: { ...spec.upstreamBind } } : {}),
        ...(spec.skipLocalIngress !== undefined ? { skipLocalIngress: spec.skipLocalIngress } : {}),
        ...(spec.resolvedSecrets !== undefined
          ? { resolvedSecrets: { ...spec.resolvedSecrets } }
          : {}),
        ...(spec.approvedAt ? { approvedAt: spec.approvedAt } : {}),
      } as DeployServiceIpcRequest["spec"],
    };

    return this.#sendChange(
      "/v1/services/deploy",
      payload,
      DEPLOY_TIMEOUT_MS,
      ExecutionResultDataEnvelopeSchema.shape.data,
    );
  }

  public async restartService(
    serviceInstanceId: string,
    resolvedSecrets?: Readonly<Record<string, string>>,
  ): Promise<DockerExecutionResult> {
    return this.#sendServiceAction(serviceInstanceId, "restart", resolvedSecrets);
  }

  public async stopService(serviceInstanceId: string): Promise<DockerExecutionResult> {
    return this.#sendServiceAction(serviceInstanceId, "stop");
  }

  public async deleteService(serviceInstanceId: string): Promise<DockerExecutionResult> {
    return this.#sendServiceAction(serviceInstanceId, "delete");
  }

  public async getObservedState(
    serviceInstanceId: string,
    siteId?: string,
  ): Promise<ObservedServiceStateWire | null> {
    assertSafeIdentifier(serviceInstanceId, "serviceInstanceId");
    const query = siteId === undefined ? "" : `?siteId=${encodeURIComponent(siteId)}`;
    if (siteId !== undefined) assertSafeIdentifier(siteId, "siteId");
    const json = await this.#sendSignedJsonRequest(
      "GET",
      `/v1/services/${encodeURIComponent(serviceInstanceId)}/observed-state${query}`,
    );
    return ObservedStateDataEnvelopeSchema.parse(json).data;
  }

  public async runSiteJob(req: SiteJobRequest): Promise<SiteJobResult> {
    const payload: SiteJobIpcRequest = {
      jobId: req.jobId,
      kind: req.kind,
      siteId: req.siteId,
      organizationId: req.organizationId,
      ...(req.serviceInstanceId !== undefined ? { serviceInstanceId: req.serviceInstanceId } : {}),
      params: { ...req.params },
      ...(req.resolvedSecrets !== undefined
        ? { resolvedSecrets: { ...req.resolvedSecrets } }
        : {}),
    };
    const { result, ...data } = await this.#sendChange(
      "/v1/jobs/run",
      payload,
      siteJobWaitMs(req.kind),
      SiteJobResultDataEnvelopeSchema.shape.data,
    );
    const checkedResult =
      result === undefined
        ? undefined
        : parseWordpressJobResult(req.kind, JSON.stringify(result));
    return checkedResult !== undefined ? { ...data, result: checkedResult } : data;
  }

  public async purgeSite(siteId: string): Promise<void> {
    assertSafeIdentifier(siteId, "siteId");
    const payload: SitePurgeIpcRequest = { siteId };
    await this.#sendSignedJsonRequest("POST", "/v1/sites/purge", payload, SITE_PURGE_TIMEOUT_MS);
  }

  public async getServiceLogs(
    serviceInstanceId: string,
    tail: number,
  ): Promise<readonly ServiceLogLine[]> {
    assertSafeIdentifier(serviceInstanceId, "serviceInstanceId");
    const payload: ServiceLogsIpcRequest = { serviceInstanceId, tail };
    const json = await this.#sendSignedJsonRequest("POST", "/v1/services/logs", payload, undefined, {
      readOnly: true,
    });
    return ServiceLogsDataEnvelopeSchema.parse(json).data;
  }

  public async applySiteRoutes(req: SiteRoutesRequest): Promise<void> {
    assertSafeIdentifier(req.siteId, "siteId");
    assertSafeIdentifier(req.serviceInstanceId, "serviceInstanceId");
    const payload: SiteRoutesIpcRequest = {
      siteId: req.siteId,
      serviceInstanceId: req.serviceInstanceId,
      containerName: req.containerName,
      internalPort: req.internalPort,
      hosts: req.hosts.map((h) => ({ ...h })),
    };
    await this.#sendSignedJsonRequest("POST", "/v1/sites/routes", payload);
  }

  public async getCertificateStatus(req: {
    failuresSince: string;
  }): Promise<CertificateStatusReport> {
    const payload: CertificateStatusIpcRequest = { failuresSince: req.failuresSince };
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/ingress/certificates",
      payload,
      undefined,
      { readOnly: true },
    );
    return z.object({ data: CertificateStatusReportWireSchema }).parse(json).data;
  }

  public async applyMailRelay(req: MailRelayApplyRequest | null): Promise<void> {
    await this.#sendSignedJsonRequest(
      "POST",
      "/v1/mail-relay/apply",
      { config: req },
      MAIL_RELAY_APPLY_TIMEOUT_MS,
    );
  }

  public async getMailRelayStatus(req: { since: string }): Promise<MailRelayStatusReport> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/mail-relay/status",
      { since: req.since },
      undefined,
      { readOnly: true },
    );
    return z.object({ data: MailRelayStatusReportWireSchema }).parse(json).data;
  }

  public async applyDnsProvider(req: DnsProviderApplyRequest | null): Promise<void> {
    await this.#sendSignedJsonRequest(
      "POST",
      "/v1/ingress/dns-provider/apply",
      { config: req },
      DNS_PROVIDER_APPLY_TIMEOUT_MS,
    );
  }

  public async sendTestMail(req: MailTestRequest): Promise<MailTestResult> {
    return this.#sendChange(
      "/v1/mail-relay/test",
      req,
      undefined,
      MailTestIpcResponseSchema,
    );
  }

  public async sendPanelMail(req: PanelMailRequest): Promise<PanelMailResult> {
    const json = await this.#sendSignedJsonRequest("POST", "/v1/mail-relay/panel", req);
    return z.object({ data: PanelMailIpcResponseSchema }).parse(json).data;
  }

  public async siteFiles<R extends SiteFilesRequest>(
    req: R,
  ): Promise<SiteFilesResult<R["op"]>> {
    assertSafeIdentifier(req.serviceInstanceId, "serviceInstanceId");
    const timeoutMs =
      req.op === "archive" ||
      req.op === "extract" ||
      req.op === "import.unpack" ||
      req.op === "import.discard" ||
      req.op === "import.undo" ||
      req.op === "import.finish"
        ? SITE_FILES_ARCHIVE_TIMEOUT_MS
        : req.op === "delete"
          ? SITE_FILES_DELETE_TIMEOUT_MS
          : SITE_FILES_TIMEOUT_MS;
    const schema = SITE_FILES_RESULT_SCHEMAS[req.op] as z.ZodTypeAny;
    if (!READ_ONLY_SITE_FILES_OPS.has(req.op)) {
      return (await this.#sendChange(
        "/v1/sites/files",
        req,
        timeoutMs,
        schema,
      )) as SiteFilesResult<R["op"]>;
    }
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/sites/files",
      req,
      timeoutMs,
      { readOnly: true },
    );
    return z.object({ data: schema }).parse(json).data as SiteFilesResult<R["op"]>;
  }

  public async appStackFiles<R extends AppStackFilesRequest>(
    req: R,
  ): Promise<AppStackFilesResult<R["op"]>> {
    const timeoutMs = req.op === "delete" ? SITE_FILES_DELETE_TIMEOUT_MS : SITE_FILES_TIMEOUT_MS;
    const schema = APP_STACK_FILES_RESULT_SCHEMAS[req.op] as z.ZodTypeAny;
    if (!READ_ONLY_APP_FILES_OPS.has(req.op)) {
      return (await this.#sendChange(
        "/v1/app-stacks/files",
        req,
        timeoutMs,
        schema,
      )) as AppStackFilesResult<R["op"]>;
    }
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/app-stacks/files",
      req,
      timeoutMs,
      { readOnly: true },
    );
    return z.object({ data: schema }).parse(json).data as AppStackFilesResult<R["op"]>;
  }

  public async siteDatabases<R extends SiteDatabasesRequest>(
    req: R,
  ): Promise<SiteDatabasesResult<R["op"]>> {
    const timeoutMs =
      req.op === "phpMyAdminSignOn"
        ? SITE_DATABASES_SIGNON_TIMEOUT_MS
        : SITE_DATABASES_TIMEOUT_MS;
    const schema = SITE_DATABASES_RESULT_SCHEMAS[req.op] as z.ZodTypeAny;
    if (req.op !== "list") {
      return (await this.#sendChange("/v1/sites/databases", req, timeoutMs, schema)) as SiteDatabasesResult<R["op"]>;
    }
    const json = await this.#sendSignedJsonRequest("POST", "/v1/sites/databases", req, timeoutMs, { readOnly: true });
    return z.object({ data: schema }).parse(json).data as SiteDatabasesResult<R["op"]>;
  }

  public async applySftpAccess(req: SftpAccessApplyRequest): Promise<SftpApplyResult> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/sftp/apply",
      req,
      SFTP_APPLY_TIMEOUT_MS,
    );
    return z.object({ data: SftpApplyIpcResponseSchema }).parse(json).data;
  }

  public async getSftpStatus(): Promise<SftpStatusReport> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/sftp/status",
      {},
      SFTP_STATUS_TIMEOUT_MS,
      { readOnly: true },
    );
    return z.object({ data: SftpStatusReportWireSchema }).parse(json).data;
  }

  public async manualTls<R extends ManualTlsRequest>(
    req: R,
  ): Promise<ManualTlsResult<R["action"]>> {
    const timeoutMs =
      req.action === "putVersion"
        ? MANUAL_TLS_PUT_TIMEOUT_MS
        : req.action === "publish"
          ? req.evictAcme === true
            ? MANUAL_TLS_PUBLISH_EVICT_TIMEOUT_MS
            : MANUAL_TLS_PUBLISH_TIMEOUT_MS
          : req.action === "probe"
            ? MANUAL_TLS_PROBE_TIMEOUT_MS
            : MANUAL_TLS_QUICK_TIMEOUT_MS;
    const schema = MANUAL_TLS_RESULT_SCHEMAS[req.action] as z.ZodTypeAny;
    if (req.action === "putVersion" || req.action === "publish") {
      return (await this.#sendChange(
        "/v1/ingress/manual-tls",
        req,
        timeoutMs,
        schema,
      )) as ManualTlsResult<R["action"]>;
    }
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/ingress/manual-tls",
      req,
      timeoutMs,
      { readOnly: req.action === "inventory" || req.action === "probe" },
    );
    return z.object({ data: schema }).parse(json).data as ManualTlsResult<R["action"]>;
  }

  public async backups<R extends BackupsRequest>(
    req: R,
  ): Promise<BackupsResult<R["action"]>> {
    if (req.action === "recoveryKit") throw new ControlPlaneError("PERMISSION_DENIED", "Local executor required.");
    const timeoutMs =
      req.action === "test" || req.action === "archiveUpload" || req.action === "ageChallenge" || req.action === "localInit"
        ? BACKUPS_TEST_TIMEOUT_MS
        : req.action === "siteIdle"
          ? BACKUPS_SITE_IDLE_TIMEOUT_MS
          : BACKUPS_TIMEOUT_MS;
    const schema = BACKUPS_RESULT_SCHEMAS[req.action] as z.ZodTypeAny;
    if (CHANGE_BACKUPS_ACTIONS.has(req.action)) {
      return (await this.#sendChange(
        "/v1/backups",
        req,
        timeoutMs,
        schema,
      )) as BackupsResult<R["action"]>;
    }
    const json = await this.#sendSignedJsonRequest("POST", "/v1/backups", req, timeoutMs, {
      readOnly: READ_ONLY_BACKUPS_ACTIONS.has(req.action),
    });
    return z.object({ data: schema }).parse(json).data as BackupsResult<R["action"]>;
  }

  public async getPanelContainers(): Promise<readonly PanelContainerStatus[]> {
    const json = await this.#sendSignedJsonRequest(
      "GET",
      "/v1/panel/containers",
      undefined,
      PANEL_CONTAINERS_TIMEOUT_MS,
    );
    return PanelContainersDataEnvelopeSchema.parse(json).data;
  }

  public async getPanelContainerLogs(req: {
    readonly component: PanelContainer;
    readonly tail: number;
  }): Promise<readonly ServiceLogLine[]> {
    const query = new URLSearchParams({ component: req.component, tail: String(req.tail) });
    const json = await this.#sendSignedJsonRequest(
      "GET",
      `/v1/panel/logs?${query}`,
      undefined,
      PANEL_LOGS_TIMEOUT_MS,
    );
    return ServiceLogsDataEnvelopeSchema.parse(json).data;
  }

  public async openTerminal(req: TerminalOpenRequest): Promise<TerminalOpenResult> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/terminal/open",
      req,
      TERMINAL_OPEN_TIMEOUT_MS,
    );
    return z.object({ data: TerminalOpenWireSchema }).parse(json).data;
  }

  public async openAppStackTerminal(
    req: AppStackTerminalOpenIpcRequest,
  ): Promise<TerminalOpenResult> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/app-stacks/terminal/open",
      req,
      TERMINAL_OPEN_TIMEOUT_MS,
    );
    return z.object({ data: TerminalOpenWireSchema }).parse(json).data;
  }

  public async writeTerminal(req: {
    readonly sessionId: string;
    readonly input: string;
  }): Promise<void> {
    EmptyDataEnvelopeSchema.parse(
      await this.#sendSignedJsonRequest(
        "POST",
        "/v1/terminal/write",
        req,
        TERMINAL_WRITE_TIMEOUT_MS,
      ),
    );
  }

  public async readTerminal(req: {
    readonly sessionId: string;
    readonly cursor: number;
  }): Promise<TerminalReadResult> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/terminal/read",
      req,
      TERMINAL_READ_TIMEOUT_MS,
      { readOnly: true },
    );
    return z.object({ data: TerminalReadWireSchema }).parse(json).data;
  }

  public async closeTerminal(req: { readonly sessionId: string }): Promise<TerminalEnded> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/terminal/close",
      req,
      TERMINAL_CLOSE_TIMEOUT_MS,
    );
    return TerminalEndedEnvelopeSchema.parse(json).data;
  }

  public async listTerminals(): Promise<readonly TerminalSessionRecord[]> {
    const json = await this.#sendSignedJsonRequest(
      "GET",
      "/v1/terminal/sessions",
      undefined,
      TERMINAL_LIST_TIMEOUT_MS,
    );
    return TerminalSessionsEnvelopeSchema.parse(json).data;
  }

  public async restartPanelContainer(req: {
    readonly component: PanelContainer;
  }): Promise<{ readonly startedAt: string | null }> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/panel/restart",
      req,
      PANEL_RESTART_TIMEOUT_MS,
    );
    return z.object({ data: PanelContainerRestartWireSchema }).parse(json).data;
  }

  public async applyPanelContainerPin(
    component: PinnedPanelContainer,
  ): Promise<PanelContainerStatus> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/panel/apply",
      { component },
      PANEL_APPLY_TIMEOUT_MS,
    );
    return z.object({ data: PanelContainerStatusWireSchema }).parse(json).data;
  }

  public async pullAppStackImage(req: AppStackPullIpcRequest): Promise<AppStackPullIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/pull",
      req,
      APP_STACK_PULL_TIMEOUT_MS,
      AppStackPullIpcResultSchema,
    );
  }

  public async prepareAppStack(req: AppStackPlanIpcRequest): Promise<AppStackPrepareIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/prepare",
      req,
      APP_STACK_PREPARE_TIMEOUT_MS,
      AppStackPrepareIpcResultSchema,
    );
  }

  public async createAppStackComponents(
    req: AppStackCreateIpcRequest,
  ): Promise<AppStackCreateIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/create",
      req,
      APP_STACK_CREATE_TIMEOUT_MS,
      AppStackCreateIpcResultSchema,
    );
  }

  public async startAppStackComponent(
    req: AppStackComponentIpcRequest,
  ): Promise<AppStackComponentActionIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/start",
      req,
      APP_STACK_COMPONENT_TIMEOUT_MS,
      AppStackComponentActionIpcResultSchema,
    );
  }

  public async restartAppStackComponent(
    req: AppStackComponentIpcRequest,
  ): Promise<AppStackComponentActionIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/restart",
      req,
      APP_STACK_COMPONENT_TIMEOUT_MS,
      AppStackComponentActionIpcResultSchema,
    );
  }

  public async stopAppStack(req: AppStackStopIpcRequest): Promise<AppStackStopIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/stop",
      req,
      APP_STACK_STOP_TIMEOUT_MS,
      AppStackStopIpcResultSchema,
    );
  }

  public async publishAppStackRoutes(
    req: AppStackRoutesIpcRequest,
  ): Promise<AppStackRoutesIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/routes",
      req,
      APP_STACK_ROUTES_TIMEOUT_MS,
      AppStackRoutesIpcResultSchema,
    );
  }

  public async unpublishAppStackRoutes(
    req: AppStackRefIpcRequest,
  ): Promise<AppStackRoutesIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/unpublish",
      req,
      APP_STACK_ROUTES_TIMEOUT_MS,
      AppStackRoutesIpcResultSchema,
    );
  }

  public async removeAppStack(req: AppStackRemoveIpcRequest): Promise<AppStackRemoveIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/remove",
      req,
      APP_STACK_REMOVE_TIMEOUT_MS,
      AppStackRemoveIpcResultSchema,
    );
  }

  public async removeAppStackComponents(
    req: AppStackComponentsRemoveIpcRequest,
  ): Promise<AppStackComponentsRemoveIpcResult> {
    return this.#sendChange(
      "/v1/app-stacks/remove-components",
      req,
      APP_STACK_REMOVE_TIMEOUT_MS,
      AppStackComponentsRemoveIpcResultSchema,
    );
  }

  public async syncAppStackLinks(req: AppStackLinksIpcRequest): Promise<AppStackLinksIpcResult> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/app-stacks/links",
      req,
      APP_STACK_LINKS_TIMEOUT_MS,
    );
    return z.object({ data: AppStackLinksIpcResultSchema }).parse(json).data;
  }

  public async getAppStackStatus(
    req: AppStackStatusIpcRequest,
  ): Promise<AppStackStatusIpcResult> {
    const { stackId, ...body } = req;
    const path = `/v1/app-stacks/${encodeURIComponent(stackId)}/status`;
    const json = await this.#sendSignedJsonRequest(
      "POST",
      path,
      body,
      APP_STACK_STATUS_TIMEOUT_MS,
      { readOnly: true },
    );
    return z.object({ data: AppStackStatusIpcResultSchema }).parse(json).data;
  }

  public async getAppStackWritableSizes(
    req: AppStackRefIpcRequest,
  ): Promise<AppStackWritableSizesIpcResult> {
    const query = new URLSearchParams({ organizationId: req.organizationId });
    const json = await this.#sendSignedJsonRequest(
      "GET",
      `/v1/app-stacks/${encodeURIComponent(req.stackId)}/writable-sizes?${query}`,
      undefined,
      APP_STACK_SIZES_TIMEOUT_MS,
    );
    return z.object({ data: AppStackWritableSizesIpcResultSchema }).parse(json).data;
  }

  public async getAppStackComponentLogs(
    req: AppStackLogsIpcRequest,
  ): Promise<readonly ServiceLogLine[]> {
    const query = new URLSearchParams({
      organizationId: req.organizationId,
      tail: String(req.tail),
    });
    const json = await this.#sendSignedJsonRequest(
      "GET",
      `/v1/app-stacks/${encodeURIComponent(req.stackId)}/components/${encodeURIComponent(req.componentKey)}/logs?${query}`,
      undefined,
      APP_STACK_LOGS_TIMEOUT_MS,
    );
    return z.object({ data: AppStackLogsIpcResultSchema }).parse(json).data;
  }

  public async resolveAppStackImage(
    req: AppStackImageResolveIpcRequest,
  ): Promise<AppStackImageResolveIpcResult> {
    const json = await this.#sendSignedJsonRequest(
      "POST",
      "/v1/app-stacks/image-digest",
      req,
      APP_STACK_RESOLVE_TIMEOUT_MS,
      { readOnly: true },
    );
    return z.object({ data: AppStackImageResolveIpcResultSchema }).parse(json).data;
  }

  public async runAppStackTask(req: AppStackTaskRunIpcRequest): Promise<AppStackTaskRunIpcResult> {
    const waitMs = req.timeoutSeconds * 1000 + APP_STACK_TASK_RUN_MARGIN_MS;
    return this.#sendChange(
      APP_STACK_TASK_RUN_PATH,
      req,
      waitMs,
      AppStackTaskRunIpcResultSchema,
    );
  }

  public async getAppStackTaskRun(
    req: AppStackTaskReadIpcRequest,
  ): Promise<AppStackTaskReadIpcResult> {
    const json = await this.#sendSignedJsonRequest(
      "GET",
      appStackTaskReadPath(req),
      undefined,
      APP_STACK_TASK_READ_TIMEOUT_MS,
    );
    return z.object({ data: AppStackTaskReadIpcResultSchema }).parse(json).data;
  }

  async #sendServiceAction(
    serviceInstanceId: string,
    action: "restart" | "stop" | "delete",
    resolvedSecrets?: Readonly<Record<string, string>>,
  ): Promise<DockerExecutionResult> {
    assertSafeIdentifier(serviceInstanceId, "serviceInstanceId");
    const payload: ServiceInstanceActionIpcRequest = {
      serviceInstanceId,
      action,
      ...(resolvedSecrets ? { resolvedSecrets: { ...resolvedSecrets } } : {}),
    };
    return this.#sendChange(
      "/v1/services/action",
      payload,
      undefined,
      ExecutionResultDataEnvelopeSchema.shape.data,
    );
  }

  async #sendChange<S extends z.ZodTypeAny>(
    path: string,
    body: unknown,
    timeoutMs: number | undefined,
    schema: S,
  ): Promise<z.output<S>> {
    const json = await this.#sendSignedJsonRequest("POST", path, body, timeoutMs, {
      unreadableChangeIsLost: true,
    });
    const parsed = z.object({ data: schema as z.ZodTypeAny }).safeParse(json);
    if (!parsed.success) {
      throw unreadableChangeAnswer("the result does not have the expected shape");
    }
    return parsed.data.data as z.output<S>;
  }

  async #sendSignedJsonRequest(
    method: "GET" | "POST" | "DELETE",
    pathWithQuery: string,
    bodyObject?: unknown,
    perCallTimeoutMs?: number,
    options: { readonly unreadableChangeIsLost?: boolean; readonly readOnly?: boolean } = {},
  ): Promise<unknown> {
    let reply: NodeTunnelRpcReply;
    try {
      reply = await this.hub.invokeRpc({
        hostId: this.hostId,
        component: "docker-executor",
        method,
        pathWithQuery,
        body: bodyObject,
        timeoutMs: perCallTimeoutMs,
        readOnly: options.readOnly,
      });
    } catch (err) {
      if (err instanceof TunnelRpcError) {
        const message =
          err.code === "NODE_TUNNEL_OFFLINE"
            ? REMOTE_HOST_UNAVAILABLE_MESSAGE
            : err.message;
        const details =
          err.code === "NODE_TUNNEL_OFFLINE" && err.details.length === 0
            ? [
                {
                  field: "hostId",
                  message: REMOTE_HOST_UNREACHABLE_DETAIL,
                  reason: "node_tunnel_offline",
                },
              ]
            : err.details;
        throw new ExecutorIpcClientError(
          message,
          err.code,
          err.statusCode,
          err.ambiguousOutcome,
          details,
        );
      }
      throw err;
    }

    const rawText = reply.bodyBuffer.toString("utf8");
    let parsedJson: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawText) as unknown;
      } catch {
        if (
          options.unreadableChangeIsLost === true &&
          (reply.statusCode < 400 || reply.statusCode >= 500)
        ) {
          throw unreadableChangeAnswer("the body is not JSON");
        }
        throw new ExecutorIpcClientError(
          "Received non-JSON payload from remote docker-executor tunnel",
          "INTERNAL_ERROR",
          reply.statusCode,
        );
      }
    }

    if (reply.statusCode >= 400) {
      const parsedError = ApiErrorEnvelopeSchema.safeParse(parsedJson);
      if (parsedError.success) {
        throw new ExecutorIpcClientError(
          parsedError.data.error.message,
          parsedError.data.error.code,
          reply.statusCode,
          false,
          parsedError.data.error.details,
        );
      }
      if (options.unreadableChangeIsLost === true && reply.statusCode >= 500) {
        throw unreadableChangeAnswer(`HTTP ${String(reply.statusCode)} without an error envelope`);
      }
      const fallbackCode: ErrorCode =
        reply.statusCode === 401
          ? "UNAUTHENTICATED"
          : reply.statusCode === 403
            ? "HOST_POLICY_DENIED"
            : reply.statusCode === 404
              ? "NOT_FOUND"
              : reply.statusCode === 409
                ? "IDEMPOTENCY_CONFLICT"
                : ErrorCodeSchema.parse("INTERNAL_ERROR");
      throw new ExecutorIpcClientError(
        `Remote docker-executor tunnel request failed with HTTP ${String(reply.statusCode)}`,
        fallbackCode,
        reply.statusCode,
      );
    }

    return parsedJson;
  }
}

export class TunnelHostAgentAdapter implements HostAgentPort {
  public constructor(
    private readonly hostId: string,
    private readonly hub: NodeTunnelHubService,
  ) {}

  public get isRuntimeAvailable(): boolean {
    return this.hub.isConnected(this.hostId, "host-agent");
  }

  public async checkHealth(): Promise<HostAgentHealthResponse> {
    const { statusCode, bodyText } = await this.#requestJson("GET", "/v1/health");
    if (statusCode !== 200) {
      this.#parseOrThrowError(statusCode, bodyText);
    }
    return HostAgentHealthResponseSchema.parse(JSON.parse(bodyText));
  }

  public async getHostTelemetry(hostId: string): Promise<HostTelemetry | null> {
    if (!hostId || hostId.trim().length === 0) {
      throw new Error("hostId must not be empty");
    }
    const query = new URLSearchParams({ hostId: hostId.trim() }).toString();
    const { statusCode, bodyText } = await this.#requestJson("GET", `/v1/telemetry?${query}`);
    if (statusCode === 404) {
      return null;
    }
    if (statusCode !== 200) {
      this.#parseOrThrowError(statusCode, bodyText);
    }
    return HostTelemetryEnvelopeSchema.parse(JSON.parse(bodyText)).data;
  }

  public async executeMaintenance(
    command: ApprovedHostMaintenanceCommand,
    operationId?: string,
  ): Promise<HostMaintenanceResult> {
    const approved = createApprovedHostMaintenanceCommand({
      hostId: command.hostId,
      action: command.action,
      reason: command.reason,
    });

    const { statusCode, bodyText } = await this.#requestJson("POST", "/v1/maintenance", {
      ...(operationId ? { operationId } : {}),
      hostId: approved.hostId,
      action: approved.action,
      ...(approved.reason ? { reason: approved.reason } : {}),
    });

    if (statusCode !== 200) {
      this.#parseOrThrowError(statusCode, bodyText);
    }

    return HostMaintenanceResultEnvelopeSchema.parse(JSON.parse(bodyText)).data;
  }

  public async executeSecurityPolicy(
    command: ApprovedHostSecurityCommand,
    operationId?: string,
  ): Promise<HostSecurityResult> {
    const approved = createApprovedHostSecurityCommand({
      hostId: command.hostId,
      policyRef: command.policyRef,
      reason: command.reason,
    });

    const { statusCode, bodyText } = await this.#requestJson("POST", "/v1/security", {
      ...(operationId ? { operationId } : {}),
      hostId: approved.hostId,
      policyRef: approved.policyRef,
      ...(approved.reason ? { reason: approved.reason } : {}),
    });

    if (statusCode !== 200) {
      this.#parseOrThrowError(statusCode, bodyText);
    }

    return HostSecurityResultEnvelopeSchema.parse(JSON.parse(bodyText)).data;
  }

  public async readFirewall(): Promise<HostFirewallState> {
    return this.#call(HostFirewallStateWireSchema, "GET", "/v1/firewall");
  }

  public async replaceFirewallSets(sets: HostFirewallSets): Promise<HostFirewallState> {
    return this.#call(HostFirewallStateWireSchema, "POST", "/v1/firewall/sets", sets);
  }

  public async readHostServices(): Promise<readonly HostServiceState[]> {
    return this.#call(z.array(HostServiceStateWireSchema), "GET", "/v1/host-services");
  }

  public async readHostJournal(
    unit: HostJournalUnit,
    lines: number,
  ): Promise<readonly HostJournalLine[]> {
    const query = new URLSearchParams({ unit, lines: String(lines) }).toString();
    return this.#call(z.array(HostJournalLineWireSchema), "GET", `/v1/host-journal?${query}`);
  }

  public async readOsPackages(): Promise<HostOsPackages> {
    return this.#call(HostOsPackagesWireSchema, "GET", "/v1/os-packages");
  }

  public async requestHostJob(job: HostJob): Promise<HostJobState> {
    return this.#call(HostJobStateWireSchema, "POST", "/v1/host-jobs", { job });
  }

  public async readHostJob(job: HostJob): Promise<HostJobState> {
    const query = new URLSearchParams({ job }).toString();
    return this.#call(HostJobStateWireSchema, "GET", `/v1/host-jobs?${query}`);
  }

  public async getSharedReadiness(): Promise<SharedReadinessReport> {
    return this.#call(SharedReadinessReportWireSchema, "GET", "/v1/shared-readiness");
  }

  public async probeWireguardPeers(): Promise<WireguardPeersProbeResult> {
    return this.#call(WireguardPeersProbeResultSchema, "GET", "/v1/wireguard/peers", undefined, {
      timeoutMs: WIREGUARD_PEERS_PROBE_TIMEOUT_MS,
      readOnly: true,
    });
  }

  public async reconcileWireguardMesh(
    request: WireguardReconcileIpcRequest,
  ): Promise<WireguardReconcileIpcResult> {
    return this.#call(
      WireguardReconcileIpcResultSchema,
      "POST",
      "/v1/wireguard/reconcile",
      request,
    );
  }

  public async decommissionWorkerNode(
    request: DecommissionWorkerIpcRequest,
  ): Promise<DecommissionWorkerIpcResult> {
    return this.#call(
      DecommissionWorkerIpcResultSchema,
      "POST",
      "/v1/worker/decommission",
      request,
    );
  }

  async #call<T>(
    schema: z.ZodType<T>,
    method: "GET" | "POST",
    pathWithQuery: string,
    body?: unknown,
    options?: { readonly timeoutMs?: number; readonly readOnly?: boolean },
  ): Promise<T> {
    const { statusCode, bodyText } = await this.#requestJson(method, pathWithQuery, body, options);
    if (statusCode !== 200) {
      this.#parseOrThrowError(statusCode, bodyText);
    }
    return z.object({ data: schema }).parse(JSON.parse(bodyText)).data;
  }

  async #requestJson(
    method: "GET" | "POST",
    pathWithQuery: string,
    bodyObject?: unknown,
    options?: { readonly timeoutMs?: number; readonly readOnly?: boolean },
  ): Promise<{ readonly statusCode: number; readonly bodyText: string }> {
    try {
      const reply = await this.hub.invokeRpc({
        hostId: this.hostId,
        component: "host-agent",
        method,
        pathWithQuery,
        body: bodyObject,
        timeoutMs: options?.timeoutMs ?? DEFAULT_HOST_AGENT_TIMEOUT_MS,
        ...(options?.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
      });
      return {
        statusCode: reply.statusCode,
        bodyText: reply.bodyBuffer.toString("utf8"),
      };
    } catch (err) {
      if (err instanceof TunnelRpcError) {
        const message =
          err.code === "NODE_TUNNEL_OFFLINE"
            ? REMOTE_HOST_UNAVAILABLE_MESSAGE
            : err.message;
        const details =
          err.code === "NODE_TUNNEL_OFFLINE" && err.details.length === 0
            ? [
                {
                  field: "hostId",
                  message: REMOTE_HOST_UNREACHABLE_DETAIL,
                  reason: "node_tunnel_offline",
                },
              ]
            : err.details;
        throw new HostAgentIpcClientError(
          err.code,
          err.statusCode,
          message,
          err.retryable,
          err.ambiguousOutcome,
          details,
        );
      }
      throw err;
    }
  }

  #parseOrThrowError(statusCode: number, bodyText: string): never {
    try {
      const parsedJson: unknown = JSON.parse(bodyText);
      const envelope = ApiErrorEnvelopeSchema.safeParse(parsedJson);
      if (envelope.success) {
        throw new HostAgentIpcClientError(
          envelope.data.error.code,
          statusCode,
          envelope.data.error.message,
          envelope.data.error.retryable,
          false,
          envelope.data.error.details,
        );
      }
    } catch (err) {
      if (err instanceof HostAgentIpcClientError) {
        throw err;
      }
    }

    throw new HostAgentIpcClientError(
      statusCode === 401
        ? "UNAUTHENTICATED"
        : statusCode === 403
          ? "HOST_POLICY_DENIED"
          : statusCode === 404
            ? "NOT_FOUND"
            : statusCode === 409
              ? "IDEMPOTENCY_CONFLICT"
              : "INTERNAL_ERROR",
      statusCode,
      `Remote host-agent tunnel returned unexpected status ${String(statusCode)}`,
      false,
    );
  }
}

export interface ResolvedSiteExecutor {
  readonly hostId: string | null;
  readonly isRemote: boolean;
  readonly executor: DockerExecutorPort;
}

@Injectable()
export class NodeRouterService {
  private readonly remoteExecutors = new Map<string, TunnelDockerExecutorAdapter>();
  private readonly remoteHostAgents = new Map<string, TunnelHostAgentAdapter>();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly localDockerExecutor: DockerExecutorPort,
    @Inject(HOST_AGENT_TOKEN) private readonly localHostAgent: HostAgentPort,
    @Inject(NodeTunnelHubService) private readonly tunnelHub: NodeTunnelHubService,
  ) {}

  public isTunnelConnected(hostId: string, component?: NodeTunnelComponent): boolean {
    return this.tunnelHub.isConnected(hostId, component);
  }

  public evictHost(hostId: string): void {
    this.remoteExecutors.delete(hostId);
    this.remoteHostAgents.delete(hostId);
  }

  public async getExecutorForHost(hostId: string): Promise<DockerExecutorPort> {
    const isRemote = await this.#isRemoteOutboundHost(hostId);
    if (!isRemote) {
      return this.localDockerExecutor;
    }
    let adapter = this.remoteExecutors.get(hostId);
    if (!adapter) {
      adapter = new TunnelDockerExecutorAdapter(hostId, this.tunnelHub);
      this.remoteExecutors.set(hostId, adapter);
    }
    return adapter;
  }

  public async resolveSiteHost(siteId: string): Promise<SiteHostInfo | null> {
    return findSiteHostInfo(this.dbClient.db, siteId);
  }

  public async resolveHostExecutor(
    hostId: string | null,
    options?: { readonly requireAvailable?: boolean },
  ): Promise<ResolvedSiteExecutor> {
    if (!hostId) {
      return { hostId: null, isRemote: false, executor: this.localDockerExecutor };
    }
    const isRemote = await this.#isRemoteOutboundHost(hostId);
    if (!isRemote) {
      return { hostId, isRemote: false, executor: this.localDockerExecutor };
    }
    const executor = await this.getExecutorForHost(hostId);
    if (options?.requireAvailable !== false && !executor.isRuntimeAvailable) {
      throw new ControlPlaneError(
        "NODE_TUNNEL_OFFLINE",
        REMOTE_HOST_UNAVAILABLE_MESSAGE,
        {
          retryable: true,
          details: [
            {
              field: "hostId",
              message: REMOTE_HOST_UNREACHABLE_DETAIL,
              reason: "node_tunnel_offline",
            },
          ],
        },
      );
    }
    return { hostId, isRemote: true, executor };
  }

  public async getExecutorForSite(
    siteId: string,
    options?: { readonly requireAvailable?: boolean },
  ): Promise<ResolvedSiteExecutor> {
    const info = await this.resolveSiteHost(siteId);
    if (!info) {
      return { hostId: null, isRemote: false, executor: this.localDockerExecutor };
    }
    return this.resolveHostExecutor(info.hostId, options);
  }

  public async resolveAppStackHost(stackId: string): Promise<AppStackHostInfo | null> {
    return findAppStackHostInfo(this.dbClient.db, stackId);
  }

  public async getExecutorForAppStack(
    stackId: string,
    options?: { readonly requireAvailable?: boolean },
  ): Promise<ResolvedSiteExecutor> {
    const info = await this.resolveAppStackHost(stackId);
    if (!info) {
      return { hostId: null, isRemote: false, executor: this.localDockerExecutor };
    }
    return this.resolveHostExecutor(info.hostId, options);
  }

  public async getHostAgentForHost(hostId: string): Promise<HostAgentPort> {
    const isRemote = await this.#isRemoteOutboundHost(hostId);
    if (!isRemote) {
      return this.localHostAgent;
    }
    let adapter = this.remoteHostAgents.get(hostId);
    if (!adapter) {
      adapter = new TunnelHostAgentAdapter(hostId, this.tunnelHub);
      this.remoteHostAgents.set(hostId, adapter);
    }
    return adapter;
  }

  async #isRemoteOutboundHost(hostId: string): Promise<boolean> {
    const [row] = await this.dbClient.db
      .select({
        transportMode: hosts.transportMode,
        enrollmentStatus: hosts.enrollmentStatus,
      })
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    if (!row || row.transportMode !== "remote-outbound") {
      return false;
    }
    if (row.enrollmentStatus === "revoked") {
      throw new ControlPlaneError(
        "NODE_ENROLLMENT_INVALID",
        REMOTE_HOST_REVOKED_MESSAGE,
      );
    }
    return true;
  }
}
