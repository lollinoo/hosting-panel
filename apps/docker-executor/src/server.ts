import { randomUUID } from "node:crypto";
import { chmod, mkdir, stat, unlink } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  APP_STACK_REFUSED_BEFORE_CHANGE,
  AppStackComponentIpcRequestSchema,
  AppStackComponentsRemoveIpcRequestSchema,
  AppStackCreateIpcRequestSchema,
  AppStackImageResolveIpcRequestSchema,
  AppStackLinksIpcRequestSchema,
  AppStackLogsIpcRequestSchema,
  AppStackPlanIpcRequestSchema,
  AppStackPullIpcRequestSchema,
  AppStackRefIpcRequestSchema,
  AppStackRemoveIpcRequestSchema,
  AppStackRoutesIpcRequestSchema,
  AppStackStatusIpcRequestSchema,
  AppStackStopIpcRequestSchema,
  AppStackTerminalOpenIpcRequestSchema,
  BackupsIpcRequestSchema,
  BrandingRoutesIpcRequestSchema,
  CertificateStatusIpcRequestSchema,
  DeployServiceIpcRequestSchema,
  DnsProviderApplyIpcRequestSchema,
  EdgeRouteKeySchema,
  EdgeRouteUpsertIpcRequestSchema,
  ERROR_CODE_HTTP_STATUS,
  ErrorCodeSchema,
  ExecutorHealthResponseSchema,
  FencingLeaseListIpcResultSchema,
  FencingLeaseRecordIpcDtoSchema,
  FencingLeaseRegisterIpcRequestSchema,
  FencingLeaseReleaseIpcResultSchema,
  FencingLeaseRenewIpcRequestSchema,
  FencingLeaseRenewIpcResultSchema,
  IpcNonceReplayCache,
  MailRelayApplyIpcRequestSchema,
  MailRelayStatusIpcRequestSchema,
  MailTestIpcRequestSchema,
  ManualTlsIpcRequestSchema,
  PanelContainerLogsIpcRequestSchema,
  PanelContainerRestartIpcRequestSchema,
  PanelContainerStatusWireSchema,
  PINNED_PANEL_CONTAINERS,
  PanelMailIpcRequestSchema,
  ObservedServiceStateWireSchema,
  ServiceInstanceActionIpcRequestSchema,
  ServiceLogsIpcRequestSchema,
  SftpAccessApplyIpcRequestSchema,
  SiteDatabasesIpcRequestSchema,
  SiteJobIpcRequestSchema,
  SitePurgeIpcRequestSchema,
  SiteRoutesIpcRequestSchema,
  TerminalOpenIpcRequestSchema,
  TerminalReadIpcRequestSchema,
  TerminalSessionIpcRequestSchema,
  TerminalWriteIpcRequestSchema,
  createErrorEnvelope,
  findPlaintextSecretKeys,
  findUnsafeDockerInputFields,
  ipcRefusalDetails,
  redactSensitiveString,
  validateServiceVolumeMount,
  verifyIpcRequest,
  type ErrorCode,
  type ErrorDetail,
  type AppStackStatusIpcRequest,
  type EdgeRouteListIpcResult,
  type EdgeRouteRemoveIpcResult,
  type EdgeRouteUpsertIpcRequest,
  type EdgeRouteUpsertIpcResult,
  type ExecutorHealthResponse,
  type IpcVerificationKeyring,
  type RuntimeBackend,
  type ServiceVolumeMountSpec,
} from "@hosting-panel/contracts";
import {
  createApprovedServiceSpec,
  isAppStackFilesExecutor,
  isAppStackTerminalExecutor,
  isStackExecutor,
  type DockerExecutionResult,
  type DockerExecutorPort,
  type StackExecutorPort,
} from "@hosting-panel/executor-contracts";
import { z } from "zod";
import { AppStackExecutorError } from "./app-stacks/errors.js";
import { appStackTaskIpcRoute } from "./app-stacks/task-ipc.js";
import { parseAppStackFilesRequest } from "./app-stack-files-helper.js";
import { parseSiteFilesRequest } from "./site-files-helper.js";
import { ExecutorCodedError, assertSafeIdentifier } from "./traefik-config.js";

export const DEFAULT_EXECUTOR_SOCKET_PATH = "/run/hosting-panel/executor.sock" as const;
export const DEFAULT_EXECUTOR_SOCKET_MODE = 0o660 as const;
export const DEFAULT_EXECUTOR_VERSION = "0.2.0" as const;
const MAX_IPC_BODY_BYTES = 1_048_576;
const WINDOWS_NAMED_PIPE_PATTERN = /^\\\\\.\\pipe\\[a-zA-Z0-9._-]+$/;
const EmptyObjectIpcRequestSchema = z.object({}).strict();

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function decodeFencingWorkloadId(rawSegment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new ExecutorCodedError("Malformed percent-escape in workloadId", "VALIDATION_ERROR");
  }
  const trimmed = decoded.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    trimmed !== decoded ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    hasControlCharacter(decoded)
  ) {
    throw new ExecutorCodedError("Invalid workloadId", "VALIDATION_ERROR");
  }
  return decoded;
}
// Only the closed name: no image, tag or option comes from a request.
const PanelContainerApplyIpcRequestSchema = z.object({ component: z.enum(PINNED_PANEL_CONTAINERS) }).strict();

export type IpcTransportMode = "uds" | "pipe" | "loopback-test";

export interface IngressCapableDockerExecutor extends DockerExecutorPort {
  pingEngine?(): Promise<boolean>;
  ensureIngressProxy?(): Promise<{
    readonly component: "ingress_proxy";
    readonly status: "running";
    readonly ensuredAt: string;
  }>;
  applyEdgeRoute?(req: EdgeRouteUpsertIpcRequest): Promise<EdgeRouteUpsertIpcResult>;
  removeEdgeRoute?(routeKey: string): Promise<EdgeRouteRemoveIpcResult>;
  listEdgeRoutes?(): Promise<EdgeRouteListIpcResult>;
}

export interface DockerExecutorIpcServerOptions {
  readonly executor: IngressCapableDockerExecutor;
  readonly keyring: IpcVerificationKeyring;
  readonly nonceCache?: IpcNonceReplayCache;
  readonly transport?: IpcTransportMode;
  readonly socketPath?: string;
  readonly socketMode?: number;
  readonly host?: string;
  readonly port?: number;
  readonly runtimeBackend?: RuntimeBackend;
  readonly version?: string;
  readonly maxClockSkewMs?: number;
  readonly nowMs?: () => number;
}

export interface BoundExecutorEndpoint {
  readonly transport: IpcTransportMode;
  readonly socketPath?: string;
  readonly host?: string;
  readonly port?: number;
}

export interface DockerExecutorInternalRpcRequest {
  readonly method: string;
  readonly pathWithQuery: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: Buffer;
}

export interface DockerExecutorInternalRpcResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

export interface DockerExecutorLifecycleHook {
  start?(): void;
  stop?(): Promise<void>;
}

function validateTransportOptions(options: DockerExecutorIpcServerOptions): {
  readonly transport: IpcTransportMode;
  readonly socketPath?: string;
  readonly socketMode: number;
} {
  const transport = options.transport ?? "uds";
  if (transport !== "uds" && transport !== "pipe" && transport !== "loopback-test") {
    throw new ExecutorCodedError(
      "Unsupported IPC transport mode; must be 'uds', 'pipe', or 'loopback-test'",
      "HOST_POLICY_DENIED",
    );
  }

  const socketMode = options.socketMode ?? DEFAULT_EXECUTOR_SOCKET_MODE;

  if (transport === "uds") {
    if (options.host !== undefined || options.port !== undefined) {
      throw new ExecutorCodedError(
        "TCP host/port binding is strictly forbidden in Unix Domain Socket transport mode (AC-F2-01)",
        "HOST_POLICY_DENIED",
      );
    }
    const socketPath = options.socketPath ?? DEFAULT_EXECUTOR_SOCKET_PATH;
    if (
      !socketPath.startsWith("/") ||
      socketPath.includes("\0") ||
      socketPath.includes("..") ||
      socketPath.startsWith("//")
    ) {
      throw new ExecutorCodedError(
        "Unix Domain Socket path must be a normalized absolute POSIX path",
        "HOST_POLICY_DENIED",
      );
    }
    return { transport, socketPath, socketMode };
  }

  if (transport === "pipe") {
    if (options.host !== undefined || options.port !== undefined) {
      throw new ExecutorCodedError(
        "TCP host/port binding is strictly forbidden in Named Pipe transport mode (AC-F2-01)",
        "HOST_POLICY_DENIED",
      );
    }
    const pipePath = options.socketPath ?? "";
    if (!WINDOWS_NAMED_PIPE_PATTERN.test(pipePath)) {
      throw new ExecutorCodedError(
        "Named Pipe path must match \\\\.\\pipe\\<identifier>",
        "HOST_POLICY_DENIED",
      );
    }
    return { transport, socketPath: pipePath, socketMode };
  }

  // transport === "loopback-test"
  if (options.socketPath !== undefined) {
    throw new ExecutorCodedError(
      "socketPath cannot be combined with loopback-test transport",
      "HOST_POLICY_DENIED",
    );
  }
  if (options.host !== undefined && options.host !== "127.0.0.1") {
    throw new ExecutorCodedError(
      `Refusing to bind non-loopback address '${options.host.slice(0, 32)}'; only 127.0.0.1:0 is permitted in loopback-test mode (AC-F2-01)`,
      "HOST_POLICY_DENIED",
    );
  }
  if (options.port !== undefined && options.port !== 0) {
    throw new ExecutorCodedError(
      "Refusing to bind fixed TCP port; only ephemeral 127.0.0.1:0 is permitted in loopback-test mode (AC-F2-01)",
      "HOST_POLICY_DENIED",
    );
  }

  return { transport, socketMode };
}

class RequestPayloadTooLargeError extends Error {
  public constructor() {
    super("IPC request body exceeds maximum allowed size");
    this.name = "RequestPayloadTooLargeError";
  }
}

function readRawRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on("data", (chunk: Buffer | string) => {
      if (aborted) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        reject(new RequestPayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (!aborted) {
        resolve(Buffer.concat(chunks));
      }
    });

    req.on("error", (err) => {
      if (!aborted) {
        reject(err);
      }
    });
  });
}

function createJsonRpcResponse(
  statusCode: number,
  payload: unknown,
): DockerExecutorInternalRpcResponse {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return {
    statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
    },
    body,
  };
}

function writeRpcResponse(
  res: http.ServerResponse,
  response: DockerExecutorInternalRpcResponse,
): void {
  res.writeHead(response.statusCode, response.headers);
  res.end(response.body);
}

export class DockerExecutorIpcServer {
  private readonly executor: IngressCapableDockerExecutor;
  private readonly keyring: IpcVerificationKeyring;
  private readonly nonceCache: IpcNonceReplayCache;
  private readonly transport: IpcTransportMode;
  private readonly configuredSocketPath?: string;
  private readonly socketMode: number;
  private readonly runtimeBackend: RuntimeBackend;
  private readonly version: string;
  private readonly maxClockSkewMs?: number;
  private readonly nowMs?: () => number;
  private readonly server: http.Server;
  private readonly lifecycleHooks: DockerExecutorLifecycleHook[] = [];
  private boundEndpoint: BoundExecutorEndpoint | null = null;

  public constructor(options: DockerExecutorIpcServerOptions) {
    const validatedTransport = validateTransportOptions(options);
    this.executor = options.executor;
    this.keyring = options.keyring;
    // The cache is empty when the daemon starts: it refuses any request signed before this moment,
    // which it cannot tell from a replay across a restart.
    this.nonceCache =
      options.nonceCache ?? new IpcNonceReplayCache({ createdAtMs: (options.nowMs ?? Date.now)() });
    this.transport = validatedTransport.transport;
    this.configuredSocketPath = validatedTransport.socketPath;
    this.socketMode = validatedTransport.socketMode;
    this.runtimeBackend = options.runtimeBackend ?? "linux-systemd";
    this.version = options.version ?? DEFAULT_EXECUTOR_VERSION;
    this.maxClockSkewMs = options.maxClockSkewMs;
    this.nowMs = options.nowMs;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  public getBoundEndpoint(): BoundExecutorEndpoint | null {
    return this.boundEndpoint;
  }

  public attachLifecycleHook(hook: DockerExecutorLifecycleHook): void {
    this.lifecycleHooks.push(hook);
  }

  public async start(): Promise<BoundExecutorEndpoint> {
    if (this.boundEndpoint) {
      return this.boundEndpoint;
    }

    if (this.transport === "uds") {
      const socketPath = this.configuredSocketPath ?? DEFAULT_EXECUTOR_SOCKET_PATH;
      await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o750 });
      try {
        const existingStat = await stat(socketPath);
        if (!existingStat.isSocket()) {
          throw new ExecutorCodedError(
            "Refusing to overwrite non-socket file at configured IPC socket path",
            "HOST_POLICY_DENIED",
          );
        }
        await unlink(socketPath);
      } catch (err) {
        if (err instanceof ExecutorCodedError) {
          throw err;
        }
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }

      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          this.server.off("error", onError);
          resolve();
        };
        this.server.once("error", onError);
        this.server.once("listening", onListening);
        this.server.listen(socketPath);
      });

      await chmod(socketPath, this.socketMode);
      this.boundEndpoint = Object.freeze({
        transport: "uds",
        socketPath,
      });
      for (const hook of this.lifecycleHooks) {
        hook.start?.();
      }
      return this.boundEndpoint;
    }

    if (this.transport === "pipe") {
      const pipePath = this.configuredSocketPath ?? "";
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          this.server.off("error", onError);
          resolve();
        };
        this.server.once("error", onError);
        this.server.once("listening", onListening);
        this.server.listen(pipePath);
      });

      this.boundEndpoint = Object.freeze({
        transport: "pipe",
        socketPath: pipePath,
      });
      for (const hook of this.lifecycleHooks) {
        hook.start?.();
      }
      return this.boundEndpoint;
    }

    // loopback-test -> strictly 127.0.0.1:0
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(0, "127.0.0.1");
    });

    const address = this.server.address() as AddressInfo | null;
    if (!address || typeof address.port !== "number") {
      throw new ExecutorCodedError(
        "Failed to resolve ephemeral loopback port",
        "INTERNAL_ERROR",
      );
    }

    this.boundEndpoint = Object.freeze({
      transport: "loopback-test",
      host: "127.0.0.1",
      port: address.port,
    });
    for (const hook of this.lifecycleHooks) {
      hook.start?.();
    }
    return this.boundEndpoint;
  }

  public async stop(): Promise<void> {
    const endpoint = this.boundEndpoint;
    this.boundEndpoint = null;

    await Promise.allSettled(this.lifecycleHooks.map((hook) => hook.stop?.()));

    if (this.server.listening) {
      await new Promise<void>((resolve, reject) => {
        this.server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }

    if (endpoint?.transport === "uds" && endpoint.socketPath) {
      await unlink(endpoint.socketPath).catch(() => undefined);
    }
  }

  public async handleInternalRpc(
    input: DockerExecutorInternalRpcRequest,
  ): Promise<DockerExecutorInternalRpcResponse> {
    const requestId = `ipc_req_${randomUUID()}`;
    const method = input.method.trim().toUpperCase();
    const rawUrl = input.pathWithQuery;
    const rawBody = input.body;

    if (rawBody.byteLength > MAX_IPC_BODY_BYTES) {
      return createJsonRpcResponse(
        400,
        createErrorEnvelope({
          code: "VALIDATION_ERROR",
          message: "IPC request body exceeds maximum allowed size",
          requestId,
        }),
      );
    }

    const verification = verifyIpcRequest({
      method,
      pathWithQuery: rawUrl,
      headers: input.headers,
      body: rawBody,
      keyring: this.keyring,
      nonceCache: this.nonceCache,
      ...(this.maxClockSkewMs !== undefined ? { maxClockSkewMs: this.maxClockSkewMs } : {}),
      ...(this.nowMs !== undefined ? { nowMs: this.nowMs() } : {}),
    });

    if (!verification.ok) {
      return createJsonRpcResponse(
        verification.statusCode,
        createErrorEnvelope({
          code: verification.code,
          message: verification.reason,
          requestId,
          details: ipcRefusalDetails(verification),
        }),
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://hp-executor.internal");
    } catch {
      return createJsonRpcResponse(
        400,
        createErrorEnvelope({
          code: "VALIDATION_ERROR",
          message: "Invalid IPC request URL",
          requestId,
        }),
      );
    }
    const pathname = parsedUrl.pathname;

    try {
      return await this.dispatchVerifiedRpc(method, pathname, parsedUrl, rawBody, requestId);
    } catch (err) {
      const { statusCode, errorCode, safeMessage } = this.classifyError(err);
      const details = this.errorDetails(err, safeMessage);
      return createJsonRpcResponse(
        statusCode,
        createErrorEnvelope({
          code: errorCode,
          message: safeMessage,
          requestId,
          ...(details.length > 0 ? { details } : {}),
        }),
      );
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const requestId = `ipc_req_${randomUUID()}`;
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";

    let rawBody: Buffer;
    try {
      rawBody = await readRawRequestBody(req, MAX_IPC_BODY_BYTES);
    } catch (err) {
      if (err instanceof RequestPayloadTooLargeError) {
        writeRpcResponse(
          res,
          createJsonRpcResponse(
            400,
            createErrorEnvelope({
              code: "VALIDATION_ERROR",
              message: err.message,
              requestId,
            }),
          ),
        );
        return;
      }
      writeRpcResponse(
        res,
        createJsonRpcResponse(
          400,
          createErrorEnvelope({
            code: "VALIDATION_ERROR",
            message: "Failed to read IPC request body",
            requestId,
          }),
        ),
      );
      return;
    }

    const response = await this.handleInternalRpc({
      method,
      pathWithQuery: rawUrl,
      headers: req.headers,
      body: rawBody,
    });
    writeRpcResponse(res, response);
  }

  private async dispatchVerifiedRpc(
    method: string,
    pathname: string,
    parsedUrl: URL,
    rawBody: Buffer,
    requestId: string,
  ): Promise<DockerExecutorInternalRpcResponse> {
    if (method === "GET" && pathname === "/v1/health") {
      const health = await this.buildHealthResponse();
      return createJsonRpcResponse(200, health);
    }

    if (method === "POST" && pathname === "/v1/services/deploy") {
      const result = await this.handleDeployService(rawBody);
      return createJsonRpcResponse(200, { data: result });
    }

    if (method === "POST" && pathname === "/v1/services/action") {
      const result = await this.handleServiceAction(rawBody);
      return createJsonRpcResponse(200, { data: result });
    }

    if (method === "POST" && pathname === "/v1/jobs/run") {
      const req = this.parseBody(SiteJobIpcRequestSchema, rawBody, "site job");
      const result = await this.executor.runSiteJob(req);
      return createJsonRpcResponse(200, { data: result });
    }

    if (method === "POST" && pathname === "/v1/sites/purge") {
      const { siteId } = this.parseBody(SitePurgeIpcRequestSchema, rawBody, "site purge");
      assertSafeIdentifier(siteId, "siteId");
      await this.executor.purgeSite(siteId);
      return createJsonRpcResponse(200, { data: { siteId } });
    }

    if (method === "POST" && pathname === "/v1/sites/routes") {
      const req = this.parseBody(SiteRoutesIpcRequestSchema, rawBody, "site routes");
      assertSafeIdentifier(req.siteId, "siteId");
      assertSafeIdentifier(req.serviceInstanceId, "serviceInstanceId");
      await this.executor.applySiteRoutes(req);
      return createJsonRpcResponse(200, { data: { siteId: req.siteId } });
    }

    if (method === "POST" && pathname === "/v1/ingress/branding") {
      const req = this.parseBody(BrandingRoutesIpcRequestSchema, rawBody, "panel branding routes");
      if (!this.executor.syncBrandingRoutes) throw new ExecutorCodedError("No panel ingress", "NOT_SUPPORTED");
      return createJsonRpcResponse(200, { data: await this.executor.syncBrandingRoutes(req) });
    }

    if (method === "POST" && pathname === "/v1/ingress/certificates") {
      const req = this.parseBody(CertificateStatusIpcRequestSchema, rawBody, "certificate status");
      return createJsonRpcResponse(200, { data: await this.executor.getCertificateStatus(req) });
    }

    if (method === "POST" && pathname === "/v1/ingress/dns-provider/apply") {
      const { config } = this.parseBody(DnsProviderApplyIpcRequestSchema, rawBody, "DNS provider");
      await this.executor.applyDnsProvider(config);
      return createJsonRpcResponse(200, { data: { applied: config !== null } });
    }

    if (method === "POST" && pathname === "/v1/mail-relay/apply") {
      const { config } = this.parseBody(MailRelayApplyIpcRequestSchema, rawBody, "mail relay");
      await this.executor.applyMailRelay(config);
      return createJsonRpcResponse(200, { data: { applied: config !== null } });
    }

    if (method === "POST" && pathname === "/v1/mail-relay/status") {
      const req = this.parseBody(MailRelayStatusIpcRequestSchema, rawBody, "mail relay status");
      return createJsonRpcResponse(200, { data: await this.executor.getMailRelayStatus(req) });
    }

    if (method === "POST" && pathname === "/v1/mail-relay/test") {
      const req = this.parseBody(MailTestIpcRequestSchema, rawBody, "test email");
      return createJsonRpcResponse(200, { data: await this.executor.sendTestMail(req) });
    }

    if (method === "POST" && pathname === "/v1/mail-relay/panel") {
      const req = this.parseBody(PanelMailIpcRequestSchema, rawBody, "panel email");
      return createJsonRpcResponse(200, { data: await this.executor.sendPanelMail(req) });
    }

    if (method === "POST" && pathname === "/v1/sites/files") {
      const req = parseSiteFilesRequest(this.parseJsonBody(rawBody));
      return createJsonRpcResponse(200, { data: await this.executor.siteFiles(req) });
    }

    if (method === "POST" && pathname === "/v1/sites/databases") {
      const req = this.parseBody(SiteDatabasesIpcRequestSchema, rawBody, "site databases");
      return createJsonRpcResponse(200, { data: await this.executor.siteDatabases(req) });
    }

    if (method === "POST" && pathname === "/v1/sftp/apply") {
      const req = this.parseBody(SftpAccessApplyIpcRequestSchema, rawBody, "sftp access");
      const { applied } = await this.executor.applySftpAccess(req);
      return createJsonRpcResponse(200, { data: { applied } });
    }

    if (method === "POST" && pathname === "/v1/sftp/status") {
      this.parseBody(EmptyObjectIpcRequestSchema, rawBody, "sftp status");
      return createJsonRpcResponse(200, { data: await this.executor.getSftpStatus() });
    }

    if (method === "POST" && pathname === "/v1/ingress/manual-tls") {
      // PEM goes in, fingerprints come out: a failed parse names the field, never the value.
      const req = this.parseBody(ManualTlsIpcRequestSchema, rawBody, "manual TLS");
      return createJsonRpcResponse(200, { data: await this.executor.manualTls(req) });
    }

    if (method === "POST" && pathname === "/v1/backups") {
      const req = this.parseBody(BackupsIpcRequestSchema, rawBody, "backups");
      return createJsonRpcResponse(200, { data: await this.executor.backups(req) });
    }

    if (method === "POST" && pathname === "/v1/services/logs") {
      const { serviceInstanceId, tail } = this.parseBody(
        ServiceLogsIpcRequestSchema,
        rawBody,
        "service logs",
      );
      assertSafeIdentifier(serviceInstanceId, "serviceInstanceId");
      const lines = await this.executor.getServiceLogs(serviceInstanceId, tail);
      return createJsonRpcResponse(200, { data: lines });
    }

    if (method === "GET" && pathname === "/v1/panel/containers") {
      return createJsonRpcResponse(200, { data: await this.executor.getPanelContainers() });
    }

    if (method === "GET" && pathname === "/v1/panel/logs") {
      // A name given twice reaches the schema as an array, which it refuses.
      const param = (name: string) => {
        const all = parsedUrl.searchParams.getAll(name);
        return all.length > 1 ? all : (all[0] ?? null);
      };
      const tail = param("tail");
      const req = this.parseValue(
        PanelContainerLogsIpcRequestSchema,
        {
          component: param("component"),
          tail: Array.isArray(tail) ? tail : Number(tail),
        },
        "panel logs",
      );
      return createJsonRpcResponse(200, { data: await this.executor.getPanelContainerLogs(req) });
    }

    if (method === "POST" && pathname === "/v1/panel/restart") {
      const req = this.parseBody(PanelContainerRestartIpcRequestSchema, rawBody, "panel restart");
      return createJsonRpcResponse(200, { data: await this.executor.restartPanelContainer(req) });
    }

    if (method === "POST" && pathname === "/v1/panel/apply") {
      const req = this.parseBody(PanelContainerApplyIpcRequestSchema, rawBody, "panel apply");
      return createJsonRpcResponse(200, {
        data: PanelContainerStatusWireSchema.parse(
          await this.executor.applyPanelContainerPin(req.component),
        ),
      });
    }

    if (method === "POST" && pathname === "/v1/terminal/open") {
      const req = this.parseBody(TerminalOpenIpcRequestSchema, rawBody, "terminal open");
      return createJsonRpcResponse(200, { data: await this.executor.openTerminal(req) });
    }

    // A terminal in one component of an application (ADR-0041). It is its own optional port, so it is answered here,
    // before the application routes; the session then lives with the sites' ones (write, read, close and list below).
    if (method === "POST" && pathname === "/v1/app-stacks/terminal/open") {
      if (!isAppStackTerminalExecutor(this.executor)) {
        throw new ExecutorCodedError("Application terminals are not supported by the active executor backend", "NOT_SUPPORTED");
      }
      const req = this.parseBody(AppStackTerminalOpenIpcRequestSchema, rawBody, "application terminal open");
      return createJsonRpcResponse(200, { data: await this.executor.openAppStackTerminal(req) });
    }

    // The files of one volume of an application (ADR-0045): its own optional port, parsed by the helper's own schema.
    if (method === "POST" && pathname === "/v1/app-stacks/files") {
      if (!isAppStackFilesExecutor(this.executor)) {
        throw new ExecutorCodedError("Application files are not supported by the active executor backend", "NOT_SUPPORTED");
      }
      const req = parseAppStackFilesRequest(this.parseJsonBody(rawBody));
      return createJsonRpcResponse(200, { data: await this.executor.appStackFiles(req) });
    }

    if (method === "POST" && pathname === "/v1/terminal/write") {
      // The schema's messages are fixed sentences, so a refusal never carries the input.
      const req = this.parseBody(TerminalWriteIpcRequestSchema, rawBody, "terminal write");
      await this.executor.writeTerminal(req);
      return createJsonRpcResponse(200, { data: null });
    }

    if (method === "POST" && pathname === "/v1/terminal/read") {
      const req = this.parseBody(TerminalReadIpcRequestSchema, rawBody, "terminal read");
      return createJsonRpcResponse(200, { data: await this.executor.readTerminal(req) });
    }

    if (method === "POST" && pathname === "/v1/terminal/close") {
      const req = this.parseBody(TerminalSessionIpcRequestSchema, rawBody, "terminal close");
      return createJsonRpcResponse(200, { data: await this.executor.closeTerminal(req) });
    }

    if (method === "GET" && pathname === "/v1/terminal/sessions") {
      return createJsonRpcResponse(200, { data: await this.executor.listTerminals() });
    }

    const observedMatch = /^\/v1\/services\/([^/]+)\/observed-state$/.exec(pathname);
    if (method === "GET" && observedMatch && observedMatch[1]) {
      let serviceInstanceId: string;
      try {
        serviceInstanceId = decodeURIComponent(observedMatch[1]);
      } catch {
        // A malformed escape is a bad request; left untyped, the URIError would end as a 500.
        throw new ExecutorCodedError("Malformed percent-escape in serviceInstanceId", "VALIDATION_ERROR");
      }
      assertSafeIdentifier(serviceInstanceId, "serviceInstanceId");
      // The site the API reads for, when it asks whether a job, a purge or a database drop of the site runs (#459, #480).
      // The query is signed with the path, so it cannot be added on the way.
      const siteId = parsedUrl.searchParams.get("siteId") ?? undefined;
      if (siteId !== undefined) assertSafeIdentifier(siteId, "siteId");
      const state = await this.executor.getObservedState(serviceInstanceId, siteId);
      if (state === null) {
        return createJsonRpcResponse(200, { data: null });
      }
      const observedAtIso =
        state.observedAt instanceof Date
          ? state.observedAt.toISOString()
          : typeof state.observedAt === "string"
            ? state.observedAt
            : new Date().toISOString();
      const extraState = state as unknown as Record<string, unknown>;
      const validatedWire = ObservedServiceStateWireSchema.parse({
        serviceInstanceId,
        observedStatus: state.observedStatus,
        observedRevisionHash: state.observedRevisionHash ?? null,
        outOfBandModified: Boolean(state.outOfBandModified),
        observedAt: observedAtIso,
        ...(typeof extraState.restartCount === "number"
          ? { restartCount: extraState.restartCount }
          : {}),
        ...(typeof extraState.internalDockerRef === "string"
          ? { internalDockerRef: extraState.internalDockerRef }
          : {}),
        ...(typeof extraState.changing === "boolean" ? { changing: extraState.changing } : {}),
      });
      return createJsonRpcResponse(200, { data: validatedWire });
    }

    if (method === "POST" && pathname === "/v1/ingress/ensure") {
      if (!this.executor.ensureIngressProxy) {
        throw new ExecutorCodedError(
          "Ingress proxy management is not supported by active executor backend",
          "NOT_SUPPORTED",
        );
      }
      const ensured = await this.executor.ensureIngressProxy();
      return createJsonRpcResponse(200, { data: ensured });
    }

    if (method === "POST" && pathname === "/v1/edge/routes") {
      const req = this.parseBody(EdgeRouteUpsertIpcRequestSchema, rawBody, "edge route");
      if (!this.executor.applyEdgeRoute) {
        throw new ExecutorCodedError(
          "Edge route management is not supported by active executor backend",
          "NOT_SUPPORTED",
        );
      }
      return createJsonRpcResponse(200, { data: await this.executor.applyEdgeRoute(req) });
    }

    if (method === "GET" && pathname === "/v1/edge/routes") {
      if (!this.executor.listEdgeRoutes) {
        throw new ExecutorCodedError(
          "Edge route management is not supported by active executor backend",
          "NOT_SUPPORTED",
        );
      }
      return createJsonRpcResponse(200, { data: await this.executor.listEdgeRoutes() });
    }

    const edgeRouteMatch = /^\/v1\/edge\/routes\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && edgeRouteMatch && edgeRouteMatch[1]) {
      let routeKey: string;
      try {
        routeKey = decodeURIComponent(edgeRouteMatch[1]);
      } catch {
        throw new ExecutorCodedError("Malformed percent-escape in routeKey", "VALIDATION_ERROR");
      }
      const parsedKey = EdgeRouteKeySchema.safeParse(routeKey);
      if (!parsedKey.success) {
        throw new ExecutorCodedError("Unsafe or invalid edge routeKey", "HOST_POLICY_DENIED");
      }
      if (!this.executor.removeEdgeRoute) {
        throw new ExecutorCodedError(
          "Edge route management is not supported by active executor backend",
          "NOT_SUPPORTED",
        );
      }
      return createJsonRpcResponse(200, { data: await this.executor.removeEdgeRoute(parsedKey.data) });
    }

    if (method === "GET" && pathname === "/v1/fencing/leases") {
      if (!this.executor.listFencingLeases) {
        throw new ExecutorCodedError(
          "Self-fencing leases are not supported by this executor",
          "NOT_SUPPORTED",
        );
      }
      const data = FencingLeaseListIpcResultSchema.parse(await this.executor.listFencingLeases());
      return createJsonRpcResponse(200, { data });
    }

    if (method === "POST" && pathname === "/v1/fencing/leases") {
      if (!this.executor.registerFencingLease) {
        throw new ExecutorCodedError(
          "Self-fencing leases are not supported by this executor",
          "NOT_SUPPORTED",
        );
      }
      const parsed = this.parseBody(
        FencingLeaseRegisterIpcRequestSchema,
        rawBody,
        "fencing lease register",
      );
      const data = FencingLeaseRecordIpcDtoSchema.parse(
        await this.executor.registerFencingLease(parsed),
      );
      return createJsonRpcResponse(200, { data });
    }

    const fencingRenewMatch = /^\/v1\/fencing\/leases\/([^/]+)\/renew$/.exec(pathname);
    if (method === "POST" && fencingRenewMatch && fencingRenewMatch[1]) {
      if (!this.executor.renewFencingLease) {
        throw new ExecutorCodedError(
          "Self-fencing leases are not supported by this executor",
          "NOT_SUPPORTED",
        );
      }
      const decodedWorkloadId = decodeFencingWorkloadId(fencingRenewMatch[1]);
      const parsed = this.parseBody(
        FencingLeaseRenewIpcRequestSchema,
        rawBody,
        "fencing lease renew",
      );
      if (parsed.workloadId !== decodedWorkloadId) {
        throw new ExecutorCodedError(
          "Fencing lease workloadId does not match path",
          "VALIDATION_ERROR",
        );
      }
      const data = FencingLeaseRenewIpcResultSchema.parse(
        await this.executor.renewFencingLease(parsed),
      );
      return createJsonRpcResponse(200, { data });
    }

    const fencingReleaseMatch = /^\/v1\/fencing\/leases\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && fencingReleaseMatch && fencingReleaseMatch[1]) {
      if (!this.executor.releaseFencingLease) {
        throw new ExecutorCodedError(
          "Self-fencing leases are not supported by this executor",
          "NOT_SUPPORTED",
        );
      }
      const decodedWorkloadId = decodeFencingWorkloadId(fencingReleaseMatch[1]);
      const data = FencingLeaseReleaseIpcResultSchema.parse(
        await this.executor.releaseFencingLease(decodedWorkloadId),
      );
      return createJsonRpcResponse(200, { data });
    }

    // Tasks of applications (ADR-0042): an optional port of their own, answered before the application routes.
    const taskRoute = appStackTaskIpcRoute(method, pathname, parsedUrl, rawBody);
    if (taskRoute !== null) {
      return createJsonRpcResponse(200, { data: await taskRoute(this.executor) });
    }

    if (pathname.startsWith("/v1/app-stacks/")) {
      return await this.handleAppStackRoute(method, pathname, parsedUrl, rawBody);
    }

    return createJsonRpcResponse(
      404,
      createErrorEnvelope({
        code: "NOT_FOUND",
        message: `Unknown executor IPC route: ${method} ${pathname}`,
        requestId,
      }),
    );
  }

  private async buildHealthResponse(): Promise<ExecutorHealthResponse> {
    const dockerEngineReachable = this.executor.pingEngine
      ? await this.executor.pingEngine()
      : this.executor.isRuntimeAvailable;

    return ExecutorHealthResponseSchema.parse({
      component: "docker_executor",
      status: dockerEngineReachable ? "online" : "degraded",
      version: this.version,
      runtimeBackend: this.runtimeBackend,
      dockerEngineReachable,
      checkedAt: new Date().toISOString(),
    });
  }

  /** Application stacks (ADR-0035): route, then capability, then a strict parse, then one port call. */
  private async handleAppStackRoute(
    method: string,
    pathname: string,
    parsedUrl: URL,
    rawBody: Buffer,
  ): Promise<DockerExecutorInternalRpcResponse> {
    const route = this.appStackRoute(method, pathname, parsedUrl, rawBody);
    if (route === null) {
      throw new ExecutorCodedError(`Unknown executor IPC route: ${method} ${pathname}`, "NOT_FOUND");
    }
    if (!isStackExecutor(this.executor)) {
      throw new ExecutorCodedError("Application stacks are not supported by the active executor backend", "NOT_SUPPORTED");
    }
    return createJsonRpcResponse(200, { data: await route(this.executor) });
  }

  private appStackRoute(
    method: string,
    pathname: string,
    parsedUrl: URL,
    rawBody: Buffer,
  ): ((stacks: StackExecutorPort) => Promise<unknown>) | null {
    const post =
      <S extends z.ZodType>(schema: S, what: string, call: (stacks: StackExecutorPort, req: z.infer<S>) => Promise<unknown>) =>
      (stacks: StackExecutorPort) =>
        call(stacks, this.parseAppStackValue(schema, this.parseJsonBody(rawBody), what));
    if (method === "POST") {
      switch (pathname) {
        case "/v1/app-stacks/pull":
          return post(AppStackPullIpcRequestSchema, "pull", (s, req) => s.pullAppStackImage(req));
        case "/v1/app-stacks/prepare":
          return post(AppStackPlanIpcRequestSchema, "prepare", (s, req) => s.prepareAppStack(req));
        case "/v1/app-stacks/create":
          return post(AppStackCreateIpcRequestSchema, "create", (s, req) => s.createAppStackComponents(req));
        case "/v1/app-stacks/start":
          return post(AppStackComponentIpcRequestSchema, "start", (s, req) => s.startAppStackComponent(req));
        case "/v1/app-stacks/restart":
          return post(AppStackComponentIpcRequestSchema, "restart", (s, req) => s.restartAppStackComponent(req));
        case "/v1/app-stacks/stop":
          return post(AppStackStopIpcRequestSchema, "stop", (s, req) => s.stopAppStack(req));
        case "/v1/app-stacks/routes":
          return post(AppStackRoutesIpcRequestSchema, "routes", (s, req) => s.publishAppStackRoutes(req));
        case "/v1/app-stacks/unpublish":
          return post(AppStackRefIpcRequestSchema, "unpublish", (s, req) => s.unpublishAppStackRoutes(req));
        case "/v1/app-stacks/remove":
          return post(AppStackRemoveIpcRequestSchema, "remove", (s, req) => s.removeAppStack(req));
        case "/v1/app-stacks/remove-components":
          return post(AppStackComponentsRemoveIpcRequestSchema, "remove-components", (s, req) => s.removeAppStackComponents(req));
        case "/v1/app-stacks/links":
          return post(AppStackLinksIpcRequestSchema, "links", (s, req) => s.syncAppStackLinks(req));
        // A read, sent as a POST because its body can carry the login of a registry, which a URL never does.
        case "/v1/app-stacks/image-digest":
          return post(AppStackImageResolveIpcRequestSchema, "image", (s, req) => s.resolveAppStackImage(req));
        default:
          break;
      }
      // The status is a read that is a POST (#45): the commands of the checks travel in the body, never in a query.
      const status = /^\/v1\/app-stacks\/([^/]+)\/status$/.exec(pathname);
      if (status?.[1] === undefined) return null;
      let stackId = status[1];
      try {
        stackId = decodeURIComponent(stackId);
      } catch {
        // A malformed escape stays as sent and fails the id pattern.
      }
      return (s) => s.getAppStackStatus(this.parseAppStackStatusRequest(stackId, this.parseJsonBody(rawBody)));
    }
    if (method !== "GET") return null;
    // A name given twice reaches the schema as an array, which it refuses; a malformed escape stays as sent and fails the id pattern.
    const param = (name: string) => {
      const all = parsedUrl.searchParams.getAll(name);
      return all.length > 1 ? all : (all[0] ?? null);
    };
    const segment = (value: string) => {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    const sizes = /^\/v1\/app-stacks\/([^/]+)\/writable-sizes$/.exec(pathname);
    if (sizes?.[1] !== undefined) {
      const stackId = segment(sizes[1]);
      return (s) =>
        s.getAppStackWritableSizes(
          this.parseAppStackValue(AppStackRefIpcRequestSchema, { stackId, organizationId: param("organizationId") }, "writable-sizes"),
        );
    }
    const logs = /^\/v1\/app-stacks\/([^/]+)\/components\/([^/]+)\/logs$/.exec(pathname);
    if (logs?.[1] !== undefined && logs[2] !== undefined) {
      const stackId = segment(logs[1]);
      const componentKey = segment(logs[2]);
      return (s) => {
        const tail = param("tail");
        const req = this.parseAppStackValue(
          AppStackLogsIpcRequestSchema,
          { stackId, organizationId: param("organizationId"), componentKey, tail: Array.isArray(tail) ? tail : Number(tail) },
          "logs",
        );
        return s.getAppStackComponentLogs(req);
      };
    }
    return null;
  }

  /** The body of a status read: `{ organizationId, healthCommands? }`. The stack is the path's; a body that names another is refused. */
  private parseAppStackStatusRequest(stackId: string, body: unknown): AppStackStatusIpcRequest {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ExecutorCodedError("Invalid application stack status payload: the body must be an object", "VALIDATION_ERROR");
    }
    const named = (body as { readonly stackId?: unknown }).stackId;
    if (named !== undefined && named !== stackId) {
      throw new ExecutorCodedError("Invalid application stack status payload: the stack does not match the path", "VALIDATION_ERROR");
    }
    return this.parseAppStackValue(AppStackStatusIpcRequestSchema, { ...body, stackId }, "status");
  }

  /** A failure inside the plan is STACK_PLAN_INVALID (the path only, as the engine says it); any other is the usual refusal. */
  private parseAppStackValue<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "plan") {
      const at = issue.path.slice(1).map(String).join(".").slice(0, 128);
      throw new AppStackExecutorError(
        "STACK_PLAN_INVALID",
        at === "" ? "The application plan is invalid" : `The application plan is invalid at ${at}`,
      );
    }
    throw new ExecutorCodedError(
      issue ? `Invalid application stack ${what} payload: ${issue.message}` : `Invalid application stack ${what} payload`,
      "VALIDATION_ERROR",
    );
  }

  private parseJsonBody(rawBody: Buffer): unknown {
    const text = rawBody.toString("utf8").trim();
    if (text.length === 0) {
      throw new ExecutorCodedError("Request JSON body must not be empty", "VALIDATION_ERROR");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ExecutorCodedError("Malformed JSON request body", "VALIDATION_ERROR");
    }
  }

  private parseBody<S extends z.ZodType>(schema: S, rawBody: Buffer, what: string): z.infer<S> {
    return this.parseValue(schema, this.parseJsonBody(rawBody), what);
  }

  private parseValue<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new ExecutorCodedError(
        firstIssue ? `Invalid ${what} payload: ${firstIssue.message}` : `Invalid ${what} payload`,
        "VALIDATION_ERROR",
      );
    }
    return parsed.data;
  }

  private async handleDeployService(rawBody: Buffer): Promise<DockerExecutionResult> {
    const parsedJson = this.parseJsonBody(rawBody);

    let rawDeclarativeSpec: Record<string, unknown> = {};
    if (
      parsedJson !== null &&
      typeof parsedJson === "object" &&
      "spec" in parsedJson &&
      parsedJson.spec !== null &&
      typeof parsedJson.spec === "object" &&
      !Array.isArray(parsedJson.spec)
    ) {
      const { resolvedSecrets: _rs, ...restSpec } = parsedJson.spec as Record<string, unknown>;
      rawDeclarativeSpec = restSpec;

      const unsafeFields = findUnsafeDockerInputFields(rawDeclarativeSpec);
      if (unsafeFields.length > 0) {
        throw new ExecutorCodedError(
          `Unsafe Docker input fields rejected: ${unsafeFields.join(", ")}`,
          "HOST_POLICY_DENIED",
        );
      }

      const plaintextSecrets = findPlaintextSecretKeys(rawDeclarativeSpec);
      if (plaintextSecrets.length > 0) {
        throw new ExecutorCodedError(
          `Plaintext secrets in declarative spec rejected: ${plaintextSecrets.join(", ")}`,
          "HOST_POLICY_DENIED",
        );
      }

      if (Array.isArray(rawDeclarativeSpec.volumeMounts)) {
        for (const candidateMount of rawDeclarativeSpec.volumeMounts) {
          if (candidateMount && typeof candidateMount === "object") {
            const check = validateServiceVolumeMount(candidateMount as ServiceVolumeMountSpec);
            if (!check.valid) {
              throw new ExecutorCodedError(check.reason, "HOST_POLICY_DENIED");
            }
          }
        }
      }

      if (typeof rawDeclarativeSpec.pidsLimit === "number") {
        if (
          !Number.isInteger(rawDeclarativeSpec.pidsLimit) ||
          rawDeclarativeSpec.pidsLimit < 16 ||
          rawDeclarativeSpec.pidsLimit > 4096
        ) {
          throw new ExecutorCodedError(
            "pidsLimit must be an integer between 16 and 4096",
            "HOST_POLICY_DENIED",
          );
        }
      }
    }

    const parsed = DeployServiceIpcRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new ExecutorCodedError(
        firstIssue ? `Invalid deploy payload: ${firstIssue.message}` : "Invalid deploy payload",
        "VALIDATION_ERROR",
      );
    }

    const wireSpec = parsed.data.spec;
    const approvedSpec = createApprovedServiceSpec({
      serviceInstanceId: wireSpec.serviceInstanceId,
      siteId: wireSpec.siteId,
      organizationId: wireSpec.organizationId,
      image: wireSpec.image,
      containerName: wireSpec.containerName,
      env: wireSpec.env,
      portBindings: wireSpec.portBindings,
      resourceLimits: wireSpec.resourceLimits,
      revisionNumber: wireSpec.revisionNumber,
      specHash: wireSpec.specHash,
      domains: wireSpec.domains,
      hostRoutes: wireSpec.hostRoutes,
      exposeHttp: wireSpec.exposeHttp,
      siteMail: wireSpec.siteMail,
      phpIni: wireSpec.phpIni,
      upstreamBind: wireSpec.upstreamBind,
      skipLocalIngress: wireSpec.skipLocalIngress,
      internalPort: wireSpec.internalPort,
      pidsLimit: wireSpec.pidsLimit,
      volumeMounts: wireSpec.volumeMounts,
      resolvedSecrets: wireSpec.resolvedSecrets,
      rawConfig: rawDeclarativeSpec,
    });

    const result = await this.executor.deployService(approvedSpec);
    if (parsed.data.operationId) {
      return {
        ...result,
        operationId: parsed.data.operationId,
      };
    }
    return result;
  }

  private async handleServiceAction(rawBody: Buffer): Promise<DockerExecutionResult> {
    const parsedJson = this.parseJsonBody(rawBody);
    const parsed = ServiceInstanceActionIpcRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new ExecutorCodedError(
        firstIssue ? `Invalid service action payload: ${firstIssue.message}` : "Invalid action payload",
        "VALIDATION_ERROR",
      );
    }

    const { serviceInstanceId, action, operationId } = parsed.data;
    assertSafeIdentifier(serviceInstanceId, "serviceInstanceId");

    let result: DockerExecutionResult;
    if (action === "restart") {
      result = await this.executor.restartService(serviceInstanceId, parsed.data.resolvedSecrets);
    } else if (action === "stop") {
      result = await this.executor.stopService(serviceInstanceId);
    } else {
      result = await this.executor.deleteService(serviceInstanceId);
    }

    if (operationId) {
      return {
        ...result,
        operationId,
      };
    }
    return result;
  }

  /**
   * The executor-internal condition behind a coded error (the manual TLS store's TLS_*, the stack engine's STACK_* and
   * the restore's RESTORE_* names are not public error codes): details[0].reason, then one `versionId` detail per
   * missing certificate version.
   */
  private errorDetails(err: unknown, message: string): ErrorDetail[] {
    // A refusal of a call that changed nothing says so, after the reason when it has one (#111).
    const beforeChange: ErrorDetail[] = (err as { beforeChange?: unknown } | null)?.beforeChange === true ? [APP_STACK_REFUSED_BEFORE_CHANGE] : [];
    const reason = (err as { reason?: unknown } | null)?.reason;
    if (typeof reason !== "string" || !/^(?:TLS|STACK|RESTORE)_[A-Z_]{1,40}$/.test(reason)) return beforeChange;
    const ids = (err as { versionIds?: unknown }).versionIds;
    return [
      { message, reason },
      ...(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, 200) : []).map(
        (id) => ({ field: "versionId", message: id }),
      ),
      ...beforeChange,
    ];
  }

  private classifyError(err: unknown): {
    readonly statusCode: number;
    readonly errorCode: ErrorCode;
    readonly safeMessage: string;
  } {
    const rawCode = (err as { code?: unknown } | null)?.code;
    const parsedCode = ErrorCodeSchema.safeParse(rawCode);
    const errorCode: ErrorCode = parsedCode.success ? parsedCode.data : "INTERNAL_ERROR";
    const statusCode = ERROR_CODE_HTTP_STATUS[errorCode];

    if (errorCode === "INTERNAL_ERROR") {
      return {
        statusCode,
        errorCode,
        safeMessage: "Internal executor daemon failure",
      };
    }

    const rawMessage = err instanceof Error ? err.message : "Executor request failed";
    return {
      statusCode,
      errorCode,
      safeMessage: redactSensitiveString(rawMessage).slice(0, 512) || "Executor request failed",
    };
  }
}

export function createDockerExecutorIpcServer(
  options: DockerExecutorIpcServerOptions,
): DockerExecutorIpcServer {
  return new DockerExecutorIpcServer(options);
}
