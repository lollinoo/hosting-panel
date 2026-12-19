import { randomUUID } from "node:crypto";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import {
  IpcNonceReplayCache,
  NodeTunnelHeartbeatFrameSchema,
  NodeTunnelRpcRequestFrameSchema,
  NodeTunnelRpcResponseFrameSchema,
  signIpcRequest,
  verifyIpcRequest,
  type ErrorCode,
  type ErrorDetail,
  type IpcVerificationKeyring,
  type NodeTunnelComponent,
  type NodeTunnelRpcRequestFrame,
  type NodeTunnelRpcResponseFrame,
  type VerifiedIpcContext,
} from "@hosting-panel/contracts";
import { ControlPlaneError, extractRawHeader } from "../common/control-plane.error.js";
import {
  CONTROL_PLANE_IDENTITY_TOKEN,
  type ControlPlaneIdentity,
} from "./control-plane-identity.js";

export const NODE_TUNNEL_PING_INTERVAL_MS = 15_000;
export const DEFAULT_NODE_TUNNEL_RPC_TIMEOUT_MS = 35_000;

export type NodeTunnelRpcMethod = NodeTunnelRpcRequestFrame["method"];

export interface InvokeNodeTunnelRpcInput {
  readonly hostId: string;
  readonly component: NodeTunnelComponent;
  readonly method: NodeTunnelRpcMethod;
  readonly pathWithQuery: string;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly readOnly?: boolean;
}

export interface NodeTunnelRpcReply {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBuffer: Buffer;
}

export interface NodeTunnelStreamEvent {
  readonly hostId: string;
  readonly component: NodeTunnelComponent;
  readonly state: "connected" | "disconnected";
  readonly reason?: string;
}

export class TunnelRpcError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly ambiguousOutcome: boolean;
  public readonly retryable: boolean;
  public readonly details: readonly ErrorDetail[];

  public constructor(
    code: ErrorCode,
    statusCode: number,
    message: string,
    options?: {
      readonly ambiguousOutcome?: boolean;
      readonly retryable?: boolean;
      readonly details?: readonly ErrorDetail[];
    },
  ) {
    super(message);
    this.name = "TunnelRpcError";
    this.code = code;
    this.statusCode = statusCode;
    this.ambiguousOutcome = options?.ambiguousOutcome ?? code === "OPERATION_AMBIGUOUS";
    this.retryable = options?.retryable ?? code === "NODE_TUNNEL_OFFLINE";
    this.details = options?.details ? [...options.details] : [];
  }
}

interface ActiveTunnelStream {
  readonly connectionId: string;
  readonly streamKey: string;
  readonly hostId: string;
  readonly component: NodeTunnelComponent;
  readonly writeFrame: (chunk: string) => void;
  readonly closeFn: () => void;
  readonly pingTimer: NodeJS.Timeout;
  closed: boolean;
}

interface PendingTunnelRpc {
  readonly requestId: string;
  readonly hostId: string;
  readonly streamKey: string;
  readonly connectionId: string;
  readonly isMutating: boolean;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (reply: NodeTunnelRpcReply) => void;
  readonly reject: (err: Error) => void;
}

function streamKeyOf(hostId: string, component: NodeTunnelComponent): string {
  return `${hostId}:${component}`;
}

function formatSseEvent(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function serializeRpcBody(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  return Buffer.from(JSON.stringify(body), "utf8");
}

@Injectable()
export class NodeTunnelHubService implements OnModuleDestroy {
  private readonly serviceCreatedAtMs = Date.now();
  private readonly streams = new Map<string, ActiveTunnelStream>();
  private readonly pendingRpcs = new Map<string, PendingTunnelRpc>();
  private readonly nonceCaches = new Map<string, IpcNonceReplayCache>();
  private readonly streamListeners = new Set<(event: NodeTunnelStreamEvent) => void>();

  public constructor(
    @Inject(CONTROL_PLANE_IDENTITY_TOKEN)
    private readonly identity: ControlPlaneIdentity,
  ) {}

  public onStreamChange(listener: (event: NodeTunnelStreamEvent) => void): () => void {
    this.streamListeners.add(listener);
    return () => {
      this.streamListeners.delete(listener);
    };
  }

  public getControlPlaneIdentity(): ControlPlaneIdentity {
    return this.identity;
  }

  public getNonceCache(hostId: string): IpcNonceReplayCache {
    let cache = this.nonceCaches.get(hostId);
    if (!cache) {
      cache = new IpcNonceReplayCache({ createdAtMs: this.serviceCreatedAtMs });
      this.nonceCaches.set(hostId, cache);
    }
    return cache;
  }

  public verifyNodeRequest(input: {
    readonly hostId: string;
    readonly publicKeyPem: string;
    readonly method: string;
    readonly pathWithQuery: string;
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    readonly body?: string | Buffer | Uint8Array | null;
  }): VerifiedIpcContext {
    const claimedKeyId = extractRawHeader(
      input.headers as Record<string, string | string[] | undefined>,
      "x-hp-key-id",
    )?.trim();

    if (!claimedKeyId) {
      throw new ControlPlaneError(
        "UNAUTHENTICATED",
        "Missing required worker node IPC key identifier.",
      );
    }

    const keyring: IpcVerificationKeyring = {
      [claimedKeyId]: {
        keyId: claimedKeyId,
        algorithm: "ed25519",
        publicKey: input.publicKeyPem,
      },
    };

    const result = verifyIpcRequest({
      method: input.method,
      pathWithQuery: input.pathWithQuery,
      headers: input.headers,
      body: input.body ?? null,
      keyring,
      nonceCache: this.getNonceCache(input.hostId),
    });

    if (!result.ok) {
      throw new ControlPlaneError(result.code, result.reason);
    }

    return result;
  }

  public registerStream(
    hostId: string,
    component: NodeTunnelComponent,
    writeFrame: (chunk: string) => void,
    closeFn: () => void,
  ): () => void {
    const streamKey = streamKeyOf(hostId, component);
    const existing = this.streams.get(streamKey);
    if (existing) {
      // Suppress disconnect event on replacement so listeners do not observe a spurious offline flap.
      this.#teardownStream(existing, "Replaced by a newer outbound tunnel connection", false);
    }

    const connectionId = randomUUID();
    const pingTimer = setInterval(() => {
      const current = this.streams.get(streamKey);
      if (!current || current.connectionId !== connectionId || current.closed) {
        return;
      }
      const pingFrame = NodeTunnelHeartbeatFrameSchema.parse({
        type: "ping",
        ts: Date.now(),
      });
      try {
        current.writeFrame(formatSseEvent("ping", pingFrame));
      } catch {
        this.#teardownStream(current, "Outbound tunnel ping write failed");
      }
    }, NODE_TUNNEL_PING_INTERVAL_MS);
    pingTimer.unref();

    const stream: ActiveTunnelStream = {
      connectionId,
      streamKey,
      hostId,
      component,
      writeFrame,
      closeFn,
      pingTimer,
      closed: false,
    };

    this.streams.set(streamKey, stream);

    try {
      writeFrame(
        formatSseEvent("ready", {
          type: "ready",
          hostId,
          component,
          ts: Date.now(),
        }),
      );
    } catch {
      this.#teardownStream(stream, "Outbound tunnel ready write failed");
    }

    if (!stream.closed) {
      this.#emitStreamChange({ hostId, component, state: "connected" });
    }

    return () => {
      const current = this.streams.get(streamKey);
      if (current && current.connectionId === connectionId) {
        this.#teardownStream(current, "Outbound tunnel disconnected");
      }
    };
  }

  public isConnected(hostId: string, component?: NodeTunnelComponent): boolean {
    if (component !== undefined) {
      const stream = this.streams.get(streamKeyOf(hostId, component));
      return stream !== undefined && !stream.closed;
    }
    return (
      this.isConnected(hostId, "docker-executor") ||
      this.isConnected(hostId, "host-agent")
    );
  }

  public async invokeRpc(input: InvokeNodeTunnelRpcInput): Promise<NodeTunnelRpcReply> {
    const streamKey = streamKeyOf(input.hostId, input.component);
    const stream = this.streams.get(streamKey);
    if (!stream || stream.closed) {
      throw new TunnelRpcError(
        "NODE_TUNNEL_OFFLINE",
        503,
        `Outbound tunnel for host '${input.hostId}' (${input.component}) is offline.`,
        { ambiguousOutcome: false, retryable: true },
      );
    }

    const timeoutMs =
      input.timeoutMs !== undefined && Number.isInteger(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : DEFAULT_NODE_TUNNEL_RPC_TIMEOUT_MS;
    const isMutating = input.method !== "GET" && input.readOnly !== true;
    const requestId = `rpc_${randomUUID()}`;
    const bodyBuffer = serializeRpcBody(input.body);
    const bodyBase64 = bodyBuffer ? bodyBuffer.toString("base64") : "";

    const signedHeaders = signIpcRequest({
      method: input.method,
      pathWithQuery: input.pathWithQuery,
      body: bodyBuffer ?? null,
      key: this.identity.signingKey,
    });

    const frame: NodeTunnelRpcRequestFrame = NodeTunnelRpcRequestFrameSchema.parse({
      type: "rpc_request",
      requestId,
      component: input.component,
      method: input.method,
      pathWithQuery: input.pathWithQuery,
      headers: {
        ...signedHeaders,
        accept: "application/json",
        ...(bodyBuffer !== undefined
          ? { "content-type": "application/json; charset=utf-8" }
          : {}),
      },
      bodyBase64,
      timeoutMs,
    });

    return await new Promise<NodeTunnelRpcReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingRpcs.get(requestId);
        if (!pending) {
          return;
        }
        this.pendingRpcs.delete(requestId);
        if (pending.isMutating) {
          pending.reject(
            new TunnelRpcError(
              "OPERATION_AMBIGUOUS",
              502,
              `Timed out waiting for outbound tunnel RPC reply after mutating ${input.method} dispatch`,
              { ambiguousOutcome: true, retryable: false },
            ),
          );
        } else {
          pending.reject(
            new TunnelRpcError(
              "NODE_TUNNEL_OFFLINE",
              503,
              `Timed out waiting for outbound tunnel RPC reply on ${input.method} ${input.pathWithQuery}`,
              { ambiguousOutcome: false, retryable: true },
            ),
          );
        }
      }, timeoutMs);
      timer.unref();

      const pending: PendingTunnelRpc = {
        requestId,
        hostId: input.hostId,
        streamKey,
        connectionId: stream.connectionId,
        isMutating,
        timer,
        resolve,
        reject,
      };
      this.pendingRpcs.set(requestId, pending);

      try {
        stream.writeFrame(formatSseEvent("rpc", frame));
      } catch {
        if (this.pendingRpcs.delete(requestId)) {
          clearTimeout(timer);
          if (isMutating) {
            reject(
              new TunnelRpcError(
                "OPERATION_AMBIGUOUS",
                502,
                "Outbound tunnel stream failed while emitting mutating RPC frame",
                { ambiguousOutcome: true, retryable: false },
              ),
            );
          } else {
            reject(
              new TunnelRpcError(
                "NODE_TUNNEL_OFFLINE",
                503,
                "Outbound tunnel stream failed while emitting read RPC frame",
                { ambiguousOutcome: false, retryable: true },
              ),
            );
          }
        }
        this.#teardownStream(stream, "Outbound tunnel RPC frame write failed");
      }
    });
  }

  public handleReply(
    hostId: string,
    requestId: string,
    rawFrame: NodeTunnelRpcResponseFrame,
  ): void {
    const frame = NodeTunnelRpcResponseFrameSchema.parse(rawFrame);
    if (frame.requestId !== requestId) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "RPC reply frame requestId does not match route parameter.",
      );
    }

    const pending = this.pendingRpcs.get(requestId);
    if (!pending) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        `No pending outbound RPC found for request '${requestId}'.`,
      );
    }

    if (pending.hostId !== hostId) {
      throw new ControlPlaneError(
        "PERMISSION_DENIED",
        "Worker node is not authorized to answer another node's pending RPC.",
      );
    }

    this.pendingRpcs.delete(requestId);
    clearTimeout(pending.timer);

    pending.resolve({
      statusCode: frame.statusCode,
      headers: frame.headers,
      bodyBuffer: Buffer.from(frame.bodyBase64, "base64"),
    });
  }

  public disconnectHost(
    hostId: string,
    reason: string = "Host disconnected by Control Plane",
  ): number {
    let disconnected = 0;
    for (const stream of [...this.streams.values()]) {
      if (stream.hostId === hostId && !stream.closed) {
        this.#teardownStream(stream, reason);
        disconnected += 1;
      }
    }
    this.nonceCaches.delete(hostId);
    return disconnected;
  }

  public closeAll(): void {
    for (const stream of [...this.streams.values()]) {
      this.#teardownStream(stream, "Control Plane shutting down");
    }
  }

  public onModuleDestroy(): void {
    this.closeAll();
  }

  #teardownStream(
    stream: ActiveTunnelStream,
    reason: string,
    emitDisconnect: boolean = true,
  ): void {
    if (stream.closed) {
      return;
    }
    stream.closed = true;
    clearInterval(stream.pingTimer);

    let removedActive = false;
    if (this.streams.get(stream.streamKey) === stream) {
      this.streams.delete(stream.streamKey);
      removedActive = true;
    }

    for (const [requestId, pending] of this.pendingRpcs.entries()) {
      if (
        pending.streamKey === stream.streamKey &&
        pending.connectionId === stream.connectionId
      ) {
        this.pendingRpcs.delete(requestId);
        clearTimeout(pending.timer);
        if (pending.isMutating) {
          pending.reject(
            new TunnelRpcError(
              "OPERATION_AMBIGUOUS",
              502,
              `${reason} while mutating RPC '${requestId}' was in flight`,
              { ambiguousOutcome: true, retryable: false },
            ),
          );
        } else {
          pending.reject(
            new TunnelRpcError(
              "NODE_TUNNEL_OFFLINE",
              503,
              `${reason} while read RPC '${requestId}' was in flight`,
              { ambiguousOutcome: false, retryable: true },
            ),
          );
        }
      }
    }

    try {
      stream.closeFn();
    } catch {
      // Ignore socket close failures on teardown
    }

    if (removedActive && emitDisconnect) {
      this.#emitStreamChange({
        hostId: stream.hostId,
        component: stream.component,
        state: "disconnected",
        reason,
      });
    }
  }

  #emitStreamChange(event: NodeTunnelStreamEvent): void {
    for (const listener of [...this.streamListeners]) {
      try {
        const result: unknown = listener(event);
        if (
          result !== null &&
          typeof result === "object" &&
          "catch" in result &&
          typeof (result as { readonly catch?: unknown }).catch === "function"
        ) {
          void (result as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        // Listener failures must never disrupt tunnel registration or teardown
      }
    }
  }
}
