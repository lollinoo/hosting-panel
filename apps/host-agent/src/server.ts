import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { z } from "zod";
import {
  DEFAULT_IPC_MAX_CLOCK_SKEW_MS,
  DecommissionWorkerIpcRequestSchema,
  DecommissionWorkerIpcResultSchema,
  HostAgentHealthResponseSchema,
  HostFirewallStateWireSchema,
  HostJobIpcRequestSchema,
  HostJobStateWireSchema,
  HostJournalLineWireSchema,
  HostOsPackagesWireSchema,
  HostServiceStateWireSchema,
  IPC_HOST_JOURNAL_UNITS,
  HostMaintenanceIpcRequestSchema,
  HostSecurityIpcRequestSchema,
  HostTelemetryWireSchema,
  SharedReadinessReportWireSchema,
  WireguardPeersProbeResultSchema,
  WireguardReconcileIpcRequestSchema,
  WireguardReconcileIpcResultSchema,
  IpcNonceReplayCache,
  createErrorEnvelope,
  ipcRefusalDetails,
  verifyIpcRequest,
  type ErrorCode,
  type ErrorDetail,
  type HostAgentHealthResponse,
  type IpcVerificationKeyring,
  type RuntimeBackend,
} from "@hosting-panel/contracts";
import {
  createApprovedHostMaintenanceCommand,
  createApprovedHostSecurityCommand,
  isAllowlistedHostMaintenanceAction,
  isAllowlistedHostSecurityPolicy,
  type HostAgentPort,
} from "@hosting-panel/host-agent-contracts";
import { validateFirewallSets } from "./firewall-sets.js";
import { HOST_AGENT_VERSION } from "./linux-adapter.js";
import { HostPolicyDeniedError } from "./nftables-baseline.js";

export const DEFAULT_HOST_AGENT_SOCKET_PATH = "/run/hosting-panel/host-agent.sock" as const;
export const DEFAULT_HOST_AGENT_SOCKET_MODE = 0o660;
const MAX_IPC_BODY_BYTES = 64 * 1024;
const MAX_WIREGUARD_IPC_BODY_BYTES = 256 * 1024;

function resolveMaxIpcBodyBytes(method: string, pathWithQuery: string): number {
  if (method !== "POST") {
    return MAX_IPC_BODY_BYTES;
  }
  try {
    const pathname = new URL(pathWithQuery, "http://ipc.local").pathname;
    if (pathname === "/v1/wireguard/reconcile") {
      return MAX_WIREGUARD_IPC_BODY_BYTES;
    }
  } catch {
    // Fall back to default limit for malformed request paths
  }
  return MAX_IPC_BODY_BYTES;
}

export type HostAgentTransportMode = "uds" | "pipe" | "loopback-test";

export type HostAgentTransportConfig =
  | {
      readonly transport?: "uds";
      readonly socketPath?: string;
      readonly socketMode?: number;
      readonly host?: undefined;
      readonly port?: undefined;
    }
  | {
      readonly transport: "pipe";
      readonly pipePath: string;
      readonly host?: undefined;
      readonly port?: undefined;
    }
  | {
      readonly transport: "loopback-test";
      readonly host?: "127.0.0.1";
      readonly port?: 0;
    };

export type HostAgentBoundEndpoint =
  | {
      readonly transport: "uds";
      readonly socketPath: string;
    }
  | {
      readonly transport: "pipe";
      readonly pipePath: string;
    }
  | {
      readonly transport: "loopback-test";
      readonly host: "127.0.0.1";
      readonly port: number;
    };

export interface HostAgentInternalRpcRequest {
  readonly method: string;
  readonly pathWithQuery: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: Buffer;
}

export interface HostAgentInternalRpcResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

export interface HostAgentLifecycleHook {
  start?(): void;
  stop?(): Promise<void>;
}

export interface HealthCapableHostAdapter extends HostAgentPort {
  checkHealth?(): Promise<HostAgentHealthResponse>;
}

export interface HostAgentIpcServerOptions {
  readonly adapter: HealthCapableHostAdapter;
  readonly keyring: IpcVerificationKeyring;
  readonly nonceCache?: IpcNonceReplayCache;
  readonly maxClockSkewMs?: number;
  readonly nowProvider?: () => number;
  readonly runtimeBackend?: RuntimeBackend;
  readonly transportConfig?: HostAgentTransportConfig;
}

class PayloadTooLargeError extends Error {
  public constructor() {
    super("IPC request payload exceeds maximum allowed size");
    this.name = "PayloadTooLargeError";
  }
}

function validateTransportConfig(config: HostAgentTransportConfig): {
  readonly mode: HostAgentTransportMode;
  readonly socketPath?: string;
  readonly socketMode?: number;
  readonly pipePath?: string;
} {
  const rawRecord = config as Record<string, unknown>;
  const mode = (rawRecord.transport ?? "uds") as string;

  if (mode !== "uds" && mode !== "pipe" && mode !== "loopback-test") {
    throw new HostPolicyDeniedError(
      `Unsupported IPC transport '${String(mode)}'; only uds, pipe, or loopback-test are permitted`,
    );
  }

  if (mode === "uds") {
    if (rawRecord.host !== undefined || rawRecord.port !== undefined) {
      throw new HostPolicyDeniedError("TCP host or port options are forbidden on UDS transport");
    }
    const socketPath =
      typeof rawRecord.socketPath === "string" && rawRecord.socketPath.length > 0
        ? rawRecord.socketPath
        : DEFAULT_HOST_AGENT_SOCKET_PATH;

    if (
      !socketPath.startsWith("/") ||
      socketPath.includes("..") ||
      /[\0\r\n]/.test(socketPath)
    ) {
      throw new HostPolicyDeniedError("Invalid Unix Domain Socket listener configuration");
    }

    const socketMode =
      typeof rawRecord.socketMode === "number"
        ? rawRecord.socketMode
        : DEFAULT_HOST_AGENT_SOCKET_MODE;

    return {
      mode: "uds",
      socketPath,
      socketMode,
    };
  }

  if (mode === "pipe") {
    if (rawRecord.host !== undefined || rawRecord.port !== undefined) {
      throw new HostPolicyDeniedError("TCP host or port options are forbidden on pipe transport");
    }
    const pipePath = rawRecord.pipePath;
    if (
      typeof pipePath !== "string" ||
      !pipePath.startsWith("\\\\.\\pipe\\") ||
      /[\0\r\n]/.test(pipePath)
    ) {
      throw new HostPolicyDeniedError("Invalid Windows Named Pipe listener configuration");
    }
    return {
      mode: "pipe",
      pipePath,
    };
  }

  // loopback-test mode: strictly 127.0.0.1 and ephemeral port 0
  const host = rawRecord.host ?? "127.0.0.1";
  const port = rawRecord.port ?? 0;

  if (host !== "127.0.0.1") {
    throw new HostPolicyDeniedError(
      "Refusing non-loopback IPC bind address; only 127.0.0.1 is permitted in loopback-test mode",
    );
  }

  if (port !== 0) {
    throw new HostPolicyDeniedError(
      "Refusing arbitrary fixed TCP port; loopback-test mode requires ephemeral port 0",
    );
  }

  return {
    mode: "loopback-test",
  };
}

function createJsonRpcResponse(statusCode: number, payload: unknown): HostAgentInternalRpcResponse {
  const serialized = JSON.stringify(payload);
  const body = Buffer.from(serialized, "utf8");
  return {
    statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.byteLength),
      "cache-control": "no-store",
    },
    body,
  };
}

function createErrorRpcResponse(
  statusCode: number,
  code: ErrorCode,
  message: string,
  requestId: string,
  details?: readonly ErrorDetail[],
): HostAgentInternalRpcResponse {
  return createJsonRpcResponse(
    statusCode,
    createErrorEnvelope({
      code,
      message,
      requestId,
      ...(details !== undefined ? { details } : {}),
    }),
  );
}

function writeRpcResponse(res: ServerResponse, response: HostAgentInternalRpcResponse): void {
  res.writeHead(response.statusCode, response.headers);
  res.end(response.body);
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

const HostJournalQuerySchema = z.object({ unit: z.enum(IPC_HOST_JOURNAL_UNITS), lines: z.string().regex(/^[1-9]\d{0,2}$/) }).strict();

/** Query as an object; null when a key repeats. */
function queryObject(url: URL): Record<string, string> | null {
  const keys = [...url.searchParams.keys()];
  return new Set(keys).size === keys.length ? Object.fromEntries(url.searchParams) : null;
}

/** Parses with a closed schema; anything else is a policy refusal. */
function closedInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HostPolicyDeniedError("Request refused by host policy");
  return parsed.data;
}

function parseJsonObject(rawBody: Buffer): Record<string, unknown> | null {
  if (rawBody.byteLength === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export class HostAgentIpcServer {
  private readonly adapter: HealthCapableHostAdapter;
  private readonly keyring: IpcVerificationKeyring;
  private readonly nonceCache: IpcNonceReplayCache;
  private readonly maxClockSkewMs: number;
  private readonly nowProvider: () => number;
  private readonly runtimeBackend: RuntimeBackend;
  private readonly validatedTransport: ReturnType<typeof validateTransportConfig>;
  private readonly lifecycleHooks: HostAgentLifecycleHook[] = [];
  private server: http.Server | null = null;
  private boundEndpoint: HostAgentBoundEndpoint | null = null;

  public constructor(options: HostAgentIpcServerOptions) {
    this.adapter = options.adapter;
    this.keyring = options.keyring;
    // The cache is empty when the daemon starts: it refuses any request signed before this moment,
    // which it cannot tell from a replay across a restart.
    this.nonceCache =
      options.nonceCache ?? new IpcNonceReplayCache({ createdAtMs: (options.nowProvider ?? Date.now)() });
    this.maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_IPC_MAX_CLOCK_SKEW_MS;
    this.nowProvider = options.nowProvider ?? (() => Date.now());
    this.runtimeBackend = options.runtimeBackend ?? "linux-systemd";
    this.validatedTransport = validateTransportConfig(
      options.transportConfig ?? { transport: "uds" },
    );
  }

  public getEndpoint(): HostAgentBoundEndpoint {
    if (!this.boundEndpoint) {
      throw new Error("HostAgentIpcServer has not been started");
    }
    return this.boundEndpoint;
  }

  public attachLifecycleHook(hook: HostAgentLifecycleHook): void {
    this.lifecycleHooks.push(hook);
  }

  public async start(): Promise<HostAgentBoundEndpoint> {
    if (this.server && this.boundEndpoint) {
      return this.boundEndpoint;
    }

    const httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    if (this.validatedTransport.mode === "uds") {
      const socketPath = this.validatedTransport.socketPath ?? DEFAULT_HOST_AGENT_SOCKET_PATH;
      const socketMode = this.validatedTransport.socketMode ?? DEFAULT_HOST_AGENT_SOCKET_MODE;

      await mkdir(dirname(socketPath), { recursive: true, mode: 0o750 });

      try {
        const existing = await lstat(socketPath);
        if (!existing.isSocket()) {
          throw new HostPolicyDeniedError(
            "Refusing to overwrite non-socket filesystem entry at IPC listener location",
          );
        }
        await unlink(socketPath);
      } catch (err) {
        if (err instanceof HostPolicyDeniedError) {
          throw err;
        }
        const code = (err as { code?: unknown }).code;
        if (code !== "ENOENT") {
          throw err;
        }
      }

      await new Promise<void>((resolveListen, rejectListen) => {
        httpServer.once("error", rejectListen);
        httpServer.listen(socketPath, () => {
          httpServer.off("error", rejectListen);
          resolveListen();
        });
      });

      await chmod(socketPath, socketMode);

      this.server = httpServer;
      this.boundEndpoint = Object.freeze({
        transport: "uds" as const,
        socketPath,
      });
      for (const hook of this.lifecycleHooks) {
        hook.start?.();
      }
      return this.boundEndpoint;
    }

    if (this.validatedTransport.mode === "pipe") {
      const pipePath = this.validatedTransport.pipePath!;
      await new Promise<void>((resolveListen, rejectListen) => {
        httpServer.once("error", rejectListen);
        httpServer.listen(pipePath, () => {
          httpServer.off("error", rejectListen);
          resolveListen();
        });
      });

      this.server = httpServer;
      this.boundEndpoint = Object.freeze({
        transport: "pipe" as const,
        pipePath,
      });
      for (const hook of this.lifecycleHooks) {
        hook.start?.();
      }
      return this.boundEndpoint;
    }

    // loopback-test mode
    await new Promise<void>((resolveListen, rejectListen) => {
      httpServer.once("error", rejectListen);
      httpServer.listen(0, "127.0.0.1", () => {
        httpServer.off("error", rejectListen);
        resolveListen();
      });
    });

    const address = httpServer.address() as AddressInfo | null;
    if (!address || typeof address.port !== "number") {
      httpServer.close();
      throw new Error("Failed to resolve ephemeral port for loopback-test IPC listener");
    }

    this.server = httpServer;
    this.boundEndpoint = Object.freeze({
      transport: "loopback-test" as const,
      host: "127.0.0.1" as const,
      port: address.port,
    });
    for (const hook of this.lifecycleHooks) {
      hook.start?.();
    }
    return this.boundEndpoint;
  }

  public async stop(): Promise<void> {
    const activeServer = this.server;
    const activeEndpoint = this.boundEndpoint;
    this.server = null;
    this.boundEndpoint = null;

    await Promise.allSettled(this.lifecycleHooks.map((hook) => hook.stop?.()));

    if (activeServer) {
      activeServer.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        activeServer.close(() => resolveClose());
      });
    }

    if (activeEndpoint?.transport === "uds") {
      await unlink(activeEndpoint.socketPath).catch(() => undefined);
    }
  }

  public async handleInternalRpc(
    input: HostAgentInternalRpcRequest,
  ): Promise<HostAgentInternalRpcResponse> {
    const requestId = `req_${randomUUID()}`;
    const method = input.method.trim().toUpperCase();
    const pathWithQuery = input.pathWithQuery;
    const rawBody = input.body;

    const maxBodyBytes = resolveMaxIpcBodyBytes(method, pathWithQuery);
    if (rawBody.byteLength > maxBodyBytes) {
      return createErrorRpcResponse(
        400,
        "VALIDATION_ERROR",
        "IPC request payload exceeds maximum size",
        requestId,
      );
    }

    const verification = verifyIpcRequest({
      method,
      pathWithQuery,
      headers: input.headers,
      body: rawBody,
      keyring: this.keyring,
      nonceCache: this.nonceCache,
      nowMs: this.nowProvider(),
      maxClockSkewMs: this.maxClockSkewMs,
    });

    if (!verification.ok) {
      return createErrorRpcResponse(
        verification.statusCode,
        verification.code,
        verification.reason,
        requestId,
        ipcRefusalDetails(verification),
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(pathWithQuery, "http://ipc.local");
    } catch {
      return createErrorRpcResponse(400, "VALIDATION_ERROR", "Invalid IPC request URL", requestId);
    }

    const pathname = parsedUrl.pathname;

    try {
      if (method === "GET" && pathname === "/v1/health") {
        const health = this.adapter.checkHealth
          ? await this.adapter.checkHealth()
          : HostAgentHealthResponseSchema.parse({
              component: "host_agent",
              status: this.adapter.isRuntimeAvailable ? "online" : "offline",
              version: HOST_AGENT_VERSION,
              runtimeBackend: this.runtimeBackend,
              checkedAt: new Date().toISOString(),
            });

        return createJsonRpcResponse(200, HostAgentHealthResponseSchema.parse(health));
      }

      if (method === "GET" && pathname === "/v1/telemetry") {
        const hostId = parsedUrl.searchParams.get("hostId")?.trim() ?? "";
        if (hostId.length === 0 || hostId.length > 128) {
          return createErrorRpcResponse(
            400,
            "VALIDATION_ERROR",
            "Query parameter 'hostId' is required (1..128 characters)",
            requestId,
          );
        }

        if (!this.adapter.isRuntimeAvailable) {
          return createErrorRpcResponse(
            422,
            "NOT_SUPPORTED",
            "Host telemetry runtime is disabled",
            requestId,
          );
        }

        const telemetry = await this.adapter.getHostTelemetry(hostId);
        if (!telemetry) {
          return createErrorRpcResponse(
            404,
            "NOT_FOUND",
            `Telemetry not available for host '${hostId}'`,
            requestId,
          );
        }

        return createJsonRpcResponse(200, {
          data: HostTelemetryWireSchema.parse(telemetry),
        });
      }

      if (method === "POST" && pathname === "/v1/maintenance") {
        const bodyObj = parseJsonObject(rawBody);
        if (!bodyObj) {
          return createErrorRpcResponse(
            400,
            "VALIDATION_ERROR",
            "Request body must be a valid JSON object",
            requestId,
          );
        }

        if (
          typeof bodyObj.action === "string" &&
          !isAllowlistedHostMaintenanceAction(bodyObj.action)
        ) {
          return createErrorRpcResponse(
            403,
            "HOST_POLICY_DENIED",
            "Requested maintenance action is denied by static allowlist policy",
            requestId,
          );
        }

        const parsed = HostMaintenanceIpcRequestSchema.safeParse(bodyObj);
        if (!parsed.success) {
          return createErrorRpcResponse(
            400,
            "VALIDATION_ERROR",
            "Invalid host maintenance IPC payload",
            requestId,
          );
        }

        const approved = createApprovedHostMaintenanceCommand({
          hostId: parsed.data.hostId,
          action: parsed.data.action,
          reason: parsed.data.reason,
        });

        const result = await this.adapter.executeMaintenance(approved);
        return createJsonRpcResponse(200, {
          data: {
            ...result,
            operationId: parsed.data.operationId ?? result.operationId,
          },
        });
      }

      if (method === "POST" && pathname === "/v1/security") {
        const bodyObj = parseJsonObject(rawBody);
        if (!bodyObj) {
          return createErrorRpcResponse(
            400,
            "VALIDATION_ERROR",
            "Request body must be a valid JSON object",
            requestId,
          );
        }

        if (
          typeof bodyObj.policyRef === "string" &&
          !isAllowlistedHostSecurityPolicy(bodyObj.policyRef)
        ) {
          return createErrorRpcResponse(
            403,
            "HOST_POLICY_DENIED",
            "Requested security policy is denied by static allowlist policy",
            requestId,
          );
        }

        const parsed = HostSecurityIpcRequestSchema.safeParse(bodyObj);
        if (!parsed.success) {
          return createErrorRpcResponse(
            400,
            "VALIDATION_ERROR",
            "Invalid host security IPC payload",
            requestId,
          );
        }

        const approved = createApprovedHostSecurityCommand({
          hostId: parsed.data.hostId,
          policyRef: parsed.data.policyRef,
          reason: parsed.data.reason,
        });

        const result = await this.adapter.executeSecurityPolicy(approved);
        return createJsonRpcResponse(200, {
          data: {
            ...result,
            operationId: parsed.data.operationId ?? result.operationId,
          },
        });
      }

      if (method === "GET" && pathname === "/v1/firewall") {
        return createJsonRpcResponse(200, {
          data: HostFirewallStateWireSchema.parse(await this.adapter.readFirewall()),
        });
      }

      if (method === "POST" && pathname === "/v1/firewall/sets") {
        const sets = validateFirewallSets(parseJsonObject(rawBody));
        return createJsonRpcResponse(200, {
          data: HostFirewallStateWireSchema.parse(await this.adapter.replaceFirewallSets(sets)),
        });
      }

      if (method === "GET" && pathname === "/v1/host-services") {
        return createJsonRpcResponse(200, {
          data: z.array(HostServiceStateWireSchema).parse(await this.adapter.readHostServices()),
        });
      }

      if (method === "GET" && pathname === "/v1/host-journal") {
        const q = closedInput(HostJournalQuerySchema, queryObject(parsedUrl));
        const lines = Number(q.lines);
        if (lines > 500) throw new HostPolicyDeniedError("Request refused by host policy");
        return createJsonRpcResponse(200, {
          data: z.array(HostJournalLineWireSchema).parse(await this.adapter.readHostJournal(q.unit, lines)),
        });
      }

      if (method === "GET" && pathname === "/v1/os-packages") {
        return createJsonRpcResponse(200, {
          data: HostOsPackagesWireSchema.parse(await this.adapter.readOsPackages()),
        });
      }

      if (pathname === "/v1/host-jobs" && (method === "POST" || method === "GET")) {
        const { job } = closedInput(HostJobIpcRequestSchema, method === "POST" ? parseJsonObject(rawBody) : queryObject(parsedUrl));
        const state = method === "POST" ? await this.adapter.requestHostJob(job) : await this.adapter.readHostJob(job);
        return createJsonRpcResponse(200, { data: HostJobStateWireSchema.parse(state) });
      }

      if (method === "GET" && pathname === "/v1/shared-readiness") {
        if (!this.adapter.isRuntimeAvailable || !this.adapter.getSharedReadiness) {
          return createErrorRpcResponse(
            422,
            "NOT_SUPPORTED",
            "Host shared-readiness probe is not available on this runtime",
            requestId,
          );
        }

        const report = await this.adapter.getSharedReadiness();
        return createJsonRpcResponse(200, {
          data: SharedReadinessReportWireSchema.parse(report),
        });
      }

      if (method === "GET" && pathname === "/v1/wireguard/peers") {
        if (!this.adapter.isRuntimeAvailable || !this.adapter.probeWireguardPeers) {
          return createErrorRpcResponse(
            422,
            "NOT_SUPPORTED",
            "WireGuard peer probe is not available on this runtime",
            requestId,
          );
        }

        const probe = await this.adapter.probeWireguardPeers();
        return createJsonRpcResponse(200, {
          data: WireguardPeersProbeResultSchema.parse(probe),
        });
      }

      if (method === "POST" && pathname === "/v1/wireguard/reconcile") {
        const reqBody = closedInput(WireguardReconcileIpcRequestSchema, parseJsonObject(rawBody));
        if (!this.adapter.isRuntimeAvailable || !this.adapter.reconcileWireguardMesh) {
          return createErrorRpcResponse(
            501,
            "NOT_SUPPORTED",
            "WireGuard mesh reconciliation is not supported on this host-agent runtime",
            requestId,
          );
        }

        const result = await this.adapter.reconcileWireguardMesh(reqBody);
        return createJsonRpcResponse(200, {
          data: WireguardReconcileIpcResultSchema.parse(result),
        });
      }

      if (method === "POST" && pathname === "/v1/worker/decommission") {
        const reqBody = closedInput(DecommissionWorkerIpcRequestSchema, parseJsonObject(rawBody));
        if (!this.adapter.isRuntimeAvailable || !this.adapter.decommissionWorkerNode) {
          return createErrorRpcResponse(
            501,
            "NOT_SUPPORTED",
            "Worker node decommission is not supported on this host-agent runtime",
            requestId,
          );
        }

        const result = await this.adapter.decommissionWorkerNode(reqBody);
        return createJsonRpcResponse(200, {
          data: DecommissionWorkerIpcResultSchema.parse(result),
        });
      }

      return createErrorRpcResponse(404, "NOT_FOUND", "Unknown host-agent IPC endpoint", requestId);
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === "HOST_POLICY_DENIED" || err instanceof HostPolicyDeniedError) {
        return createErrorRpcResponse(
          403,
          "HOST_POLICY_DENIED",
          err instanceof Error ? err.message : "Host policy denied operation",
          requestId,
        );
      }
      if (code === "NOT_SUPPORTED") {
        return createErrorRpcResponse(
          422,
          "NOT_SUPPORTED",
          err instanceof Error ? err.message : "Operation not supported",
          requestId,
        );
      }

      if (code === "RESOURCE_LOCKED" || code === "HOST_AGENT_UNAVAILABLE") {
        return createErrorRpcResponse(
          code === "RESOURCE_LOCKED" ? 409 : 503,
          code,
          err instanceof Error ? err.message : "Host agent is busy",
          requestId,
        );
      }

      return createErrorRpcResponse(
        500,
        "INTERNAL_ERROR",
        "Internal host-agent execution error",
        requestId,
      );
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = `req_${randomUUID()}`;
    const method = (req.method ?? "GET").toUpperCase();
    const pathWithQuery = req.url ?? "/";

    const maxBodyBytes = resolveMaxIpcBodyBytes(method, pathWithQuery);
    let rawBody: Buffer;
    try {
      rawBody = await readBoundedBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeRpcResponse(
          res,
          createErrorRpcResponse(
            400,
            "VALIDATION_ERROR",
            "IPC request payload exceeds maximum size",
            requestId,
          ),
        );
        return;
      }
      writeRpcResponse(
        res,
        createErrorRpcResponse(400, "VALIDATION_ERROR", "Malformed IPC request stream", requestId),
      );
      return;
    }

    const response = await this.handleInternalRpc({
      method,
      pathWithQuery,
      headers: req.headers,
      body: rawBody,
    });
    writeRpcResponse(res, response);
  }
}

export function createHostAgentIpcServer(options: HostAgentIpcServerOptions): HostAgentIpcServer {
  return new HostAgentIpcServer(options);
}
