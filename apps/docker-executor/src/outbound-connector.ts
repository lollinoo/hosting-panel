import { createPrivateKey, randomUUID, type KeyObject } from "node:crypto";
import {
  NodeTunnelHeartbeatFrameSchema,
  NodeTunnelRpcRequestFrameSchema,
  NodeTunnelRpcResponseFrameSchema,
  createErrorEnvelope,
  signIpcRequest,
  type IpcSigningKey,
  type NodeTunnelRpcRequestFrame,
} from "@hosting-panel/contracts";
import type { DockerExecutorIpcServer } from "./server.js";

const COMPONENT = "docker-executor" as const;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_JITTER_RATIO = 0.25;
const DEFAULT_REPLY_TIMEOUT_MS = 15_000;
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_BASE64_BODY_CHARS = 2 * 1024 * 1024;

export interface OutboundExecutorTunnelClientOptions {
  readonly server: DockerExecutorIpcServer;
  readonly controlPlaneUrl: string;
  readonly nodeId: string;
  readonly nodeSigningKey: IpcSigningKey;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly jitterRatio?: number;
  readonly replyTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly onReady?: () => void;
  readonly onError?: (error: unknown) => void;
}

interface ParsedSseEvent {
  readonly event: string;
  readonly data: string;
}

function normalizeControlPlaneOriginAndBasePath(rawUrl: string): {
  readonly origin: string;
  readonly basePath: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("controlPlaneUrl must be a valid HTTP(S) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("controlPlaneUrl must use http: or https:");
  }
  if (parsed.username || parsed.password) {
    throw new Error("controlPlaneUrl must not embed credentials");
  }
  const basePath = parsed.pathname.endsWith("/")
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;
  return {
    origin: parsed.origin,
    basePath,
  };
}

function normalizeEd25519SigningKey(key: IpcSigningKey): Extract<IpcSigningKey, { algorithm: "ed25519" }> {
  if (key.algorithm !== "ed25519") {
    throw new Error("OutboundExecutorTunnelClient requires an Ed25519 signing key");
  }
  if (!key.keyId || /[\r\n\0]/.test(key.keyId)) {
    throw new Error("OutboundExecutorTunnelClient signing keyId is invalid");
  }
  const privateKeyObj: KeyObject =
    typeof key.privateKey === "string" || Buffer.isBuffer(key.privateKey)
      ? createPrivateKey(key.privateKey)
      : key.privateKey;
  if (privateKeyObj.asymmetricKeyType !== "ed25519") {
    throw new Error("OutboundExecutorTunnelClient privateKey is not an Ed25519 key");
  }
  return {
    keyId: key.keyId,
    algorithm: "ed25519",
    privateKey: privateKeyObj,
  };
}

function computeReconnectDelayMs(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
): number {
  const baseDelay = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt));
  if (jitterRatio <= 0) {
    return Math.max(1, Math.round(baseDelay));
  }
  const spread = baseDelay * jitterRatio;
  const jittered = baseDelay - spread + Math.random() * (spread * 2);
  return Math.max(1, Math.round(jittered));
}

function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function createSseLineParser(onEvent: (evt: ParsedSseEvent) => void): {
  feed(chunkText: string): void;
} {
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];

  const processLine = (line: string): void => {
    if (line === "") {
      if (dataLines.length > 0) {
        onEvent({
          event: eventName || "message",
          data: dataLines.join("\n"),
        });
      }
      eventName = "";
      dataLines = [];
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colonIdx = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  };

  return {
    feed(chunkText: string): void {
      if (buffer.length + chunkText.length > MAX_SSE_BUFFER_BYTES) {
        throw new Error("SSE stream buffer exceeded maximum permitted size");
      }
      buffer += chunkText;

      while (buffer.length > 0) {
        const lfIdx = buffer.indexOf("\n");
        const crIdx = buffer.indexOf("\r");
        let lineEnd: number;
        let sepLen: number;

        if (crIdx !== -1 && (lfIdx === -1 || crIdx < lfIdx)) {
          if (crIdx === buffer.length - 1) {
            break;
          }
          lineEnd = crIdx;
          sepLen = buffer[crIdx + 1] === "\n" ? 2 : 1;
        } else if (lfIdx !== -1) {
          lineEnd = lfIdx;
          sepLen = 1;
        } else {
          break;
        }

        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + sepLen);
        processLine(line);
      }
    },
  };
}

export class OutboundExecutorTunnelClient {
  private readonly server: DockerExecutorIpcServer;
  private readonly origin: string;
  private readonly basePath: string;
  private readonly nodeId: string;
  private readonly nodeSigningKey: Extract<IpcSigningKey, { algorithm: "ed25519" }>;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly jitterRatio: number;
  private readonly replyTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly onReady?: () => void;
  private readonly onError?: (error: unknown) => void;

  private streamAbortController: AbortController | null = null;
  private replyAbortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private readonly inFlightRpcs = new Set<Promise<void>>();
  private stopped = true;

  public constructor(options: OutboundExecutorTunnelClientOptions) {
    if (!SAFE_ID_PATTERN.test(options.nodeId)) {
      throw new Error("OutboundExecutorTunnelClient nodeId contains disallowed characters");
    }
    const { origin, basePath } = normalizeControlPlaneOriginAndBasePath(options.controlPlaneUrl);

    this.server = options.server;
    this.origin = origin;
    this.basePath = basePath;
    this.nodeId = options.nodeId;
    this.nodeSigningKey = normalizeEd25519SigningKey(options.nodeSigningKey);
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_DELAY_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.replyTimeoutMs = options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
    this.nowMs = options.nowMs ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onReady = options.onReady;
    this.onError = options.onError;
  }

  public start(): void {
    if (this.loopPromise !== null) {
      return;
    }
    this.stopped = false;
    this.streamAbortController = new AbortController();
    this.replyAbortController = new AbortController();
    const signal = this.streamAbortController.signal;
    this.loopPromise = this.runReconnectLoop(signal).finally(() => {
      this.loopPromise = null;
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.streamAbortController?.abort();
    this.replyAbortController?.abort();

    const loop = this.loopPromise;
    if (loop) {
      await loop.catch(() => undefined);
    }
    if (this.inFlightRpcs.size > 0) {
      await Promise.allSettled([...this.inFlightRpcs]);
    }
  }

  private async runReconnectLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;

    while (!signal.aborted && !this.stopped) {
      let becameReady = false;
      try {
        await this.connectAndStream(signal, () => {
          attempt = 0;
          becameReady = true;
          this.onReady?.();
        });
      } catch (err) {
        if (signal.aborted || this.stopped) {
          break;
        }
        this.logStructured("error", "tunnel_stream_disconnected", {
          message: err instanceof Error ? err.message : "Tunnel stream failed",
        });
        this.onError?.(err);
      }

      if (signal.aborted || this.stopped) {
        break;
      }

      if (becameReady) {
        attempt = 0;
      }

      const delayMs = computeReconnectDelayMs(
        attempt,
        this.initialReconnectDelayMs,
        this.maxReconnectDelayMs,
        this.jitterRatio,
      );
      attempt += 1;
      await waitWithAbort(delayMs, signal);
    }
  }

  private async connectAndStream(signal: AbortSignal, markReady: () => void): Promise<void> {
    const streamPathWithQuery = `${this.basePath}/v1/internal/node-tunnel/${encodeURIComponent(this.nodeId)}/stream?component=${COMPONENT}`;
    const streamUrl = `${this.origin}${streamPathWithQuery}`;
    const signedHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: streamPathWithQuery,
      body: null,
      key: this.nodeSigningKey,
      timestampMs: this.nowMs(),
    });

    const response = await this.fetchImpl(streamUrl, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        "cache-control": "no-store",
        ...signedHeaders,
      },
      signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Control Plane tunnel stream returned HTTP ${response.status}`);
    }
    if (!response.body) {
      throw new Error("Control Plane tunnel stream returned empty response body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = createSseLineParser((evt) => {
      this.handleSseEvent(evt, markReady);
    });

    let firstChunk = true;
    try {
      while (!signal.aborted && !this.stopped) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        let chunkText = decoder.decode(value, { stream: true });
        if (firstChunk) {
          firstChunk = false;
          if (chunkText.startsWith("\uFEFF")) {
            chunkText = chunkText.slice(1);
          }
        }
        if (chunkText.length > 0) {
          parser.feed(chunkText);
        }
      }
      const trailing = decoder.decode();
      if (trailing.length > 0) {
        parser.feed(trailing);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private handleSseEvent(evt: ParsedSseEvent, markReady: () => void): void {
    if (evt.event === "ready") {
      markReady();
      return;
    }

    if (evt.event === "ping") {
      if (evt.data.trim().length > 0) {
        try {
          const parsed = JSON.parse(evt.data) as unknown;
          NodeTunnelHeartbeatFrameSchema.safeParse(parsed);
        } catch {
          // Tolerate non-JSON keepalive ping payloads
        }
      }
      return;
    }

    if (evt.event !== "rpc") {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(evt.data) as unknown;
    } catch {
      this.logStructured("error", "tunnel_rpc_frame_invalid_json");
      return;
    }

    const parsedFrame = NodeTunnelRpcRequestFrameSchema.safeParse(parsedJson);
    if (!parsedFrame.success) {
      this.logStructured("error", "tunnel_rpc_frame_invalid_schema");
      return;
    }

    const frame = parsedFrame.data;
    if (!SAFE_ID_PATTERN.test(frame.requestId)) {
      this.logStructured("error", "tunnel_rpc_invalid_request_id");
      return;
    }

    const task = this.processRpcFrame(frame).finally(() => {
      this.inFlightRpcs.delete(task);
    });
    this.inFlightRpcs.add(task);
  }

  private async processRpcFrame(frame: NodeTunnelRpcRequestFrame): Promise<void> {
    let statusCode: number;
    let headers: Record<string, string>;
    let body: Buffer;

    if (frame.component !== COMPONENT) {
      const envelope = createErrorEnvelope({
        code: "VALIDATION_ERROR",
        message: `Tunnel component mismatch: expected ${COMPONENT}`,
        requestId: frame.requestId,
      });
      body = Buffer.from(JSON.stringify(envelope), "utf8");
      statusCode = 400;
      headers = {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(body.length),
        "cache-control": "no-store",
      };
    } else if (frame.bodyBase64.length > MAX_BASE64_BODY_CHARS) {
      const envelope = createErrorEnvelope({
        code: "VALIDATION_ERROR",
        message: "IPC request body exceeds maximum allowed size",
        requestId: frame.requestId,
      });
      body = Buffer.from(JSON.stringify(envelope), "utf8");
      statusCode = 400;
      headers = {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(body.length),
        "cache-control": "no-store",
      };
    } else {
      try {
        const decodedBody =
          frame.bodyBase64.length > 0 ? Buffer.from(frame.bodyBase64, "base64") : Buffer.alloc(0);
        const rpcResponse = await this.server.handleInternalRpc({
          method: frame.method,
          pathWithQuery: frame.pathWithQuery,
          headers: frame.headers,
          body: decodedBody,
        });
        statusCode = rpcResponse.statusCode;
        headers = rpcResponse.headers;
        body = rpcResponse.body;
      } catch {
        const envelope = createErrorEnvelope({
          code: "INTERNAL_ERROR",
          message: "Internal executor tunnel dispatch failure",
          requestId: `ipc_err_${randomUUID()}`,
        });
        body = Buffer.from(JSON.stringify(envelope), "utf8");
        statusCode = 500;
        headers = {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.length),
          "cache-control": "no-store",
        };
      }
    }

    const responseFrame = NodeTunnelRpcResponseFrameSchema.parse({
      type: "rpc_response",
      requestId: frame.requestId,
      statusCode,
      headers,
      bodyBase64: body.toString("base64"),
    });

    const replyBody = JSON.stringify(responseFrame);
    const replyPathWithQuery = `${this.basePath}/v1/internal/node-tunnel/${encodeURIComponent(this.nodeId)}/reply/${encodeURIComponent(frame.requestId)}`;
    const replyUrl = `${this.origin}${replyPathWithQuery}`;
    const signedHeaders = signIpcRequest({
      method: "POST",
      pathWithQuery: replyPathWithQuery,
      body: replyBody,
      key: this.nodeSigningKey,
      timestampMs: this.nowMs(),
    });

    const timeoutSignal = AbortSignal.timeout(
      Math.max(1_000, Math.min(frame.timeoutMs, this.replyTimeoutMs)),
    );
    const replySignal = this.replyAbortController
      ? AbortSignal.any([this.replyAbortController.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const replyRes = await this.fetchImpl(replyUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          accept: "application/json",
          ...signedHeaders,
        },
        body: replyBody,
        signal: replySignal,
      });
      await replyRes.body?.cancel().catch(() => undefined);
      if (!replyRes.ok) {
        this.logStructured("error", "tunnel_reply_rejected", {
          requestId: frame.requestId,
          statusCode: replyRes.status,
        });
      }
    } catch (err) {
      if (!this.stopped) {
        this.logStructured("error", "tunnel_reply_failed", {
          requestId: frame.requestId,
          message: err instanceof Error ? err.message : "Reply post failed",
        });
        this.onError?.(err);
      }
    }
  }

  private logStructured(
    level: "info" | "error",
    event: string,
    extra: Record<string, unknown> = {},
  ): void {
    const payload = JSON.stringify({
      component: "hp-docker-executor",
      event,
      nodeId: this.nodeId,
      timestamp: new Date().toISOString(),
      ...extra,
    });
    if (level === "error") {
      console.error(payload);
    } else {
      console.info(payload);
    }
  }
}
