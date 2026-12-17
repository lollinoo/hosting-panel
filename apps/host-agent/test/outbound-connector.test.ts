import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  HostAgentHealthResponseSchema,
  HostTelemetryWireSchema,
  IpcNonceReplayCache,
  NodeTunnelRpcResponseFrameSchema,
  generateEd25519IpcKeyPair,
  signIpcRequest,
  verifyIpcRequest,
  type IpcVerificationKeyring,
  type NodeTunnelRpcResponseFrame,
} from "@hosting-panel/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  HostAgentIpcServer,
  InMemoryHostSimulatorAdapter,
  OutboundHostAgentTunnelClient,
  createHostAgentDaemonFromEnv,
} from "../src/index.js";

interface MockControlPlaneTunnelServer {
  readonly url: string;
  readonly receivedStreamRequests: Array<{
    readonly url: string;
    readonly headers: http.IncomingHttpHeaders;
  }>;
  readonly receivedReplies: Array<{
    readonly requestId: string;
    readonly verified: boolean;
    readonly frame: NodeTunnelRpcResponseFrame;
  }>;
  sendSseEvent(event: string, data: unknown): void;
  closeActiveStreams(): void;
  waitForStreamConnections(count: number, timeoutMs?: number): Promise<void>;
  waitForReplies(count: number, timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

async function startMockControlPlaneServer(options: {
  readonly nodeId: string;
  readonly workerKeyring: IpcVerificationKeyring;
}): Promise<MockControlPlaneTunnelServer> {
  const nonceCache = new IpcNonceReplayCache();
  const activeStreams = new Set<http.ServerResponse>();
  const receivedStreamRequests: MockControlPlaneTunnelServer["receivedStreamRequests"] = [];
  const receivedReplies: MockControlPlaneTunnelServer["receivedReplies"] = [];
  const streamWaiters: Array<() => void> = [];
  const replyWaiters: Array<() => void> = [];

  const notifyWaiters = (waiters: Array<() => void>) => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };

  const server = http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathWithQuery = req.url ?? "/";
    const parsedUrl = new URL(pathWithQuery, "http://127.0.0.1");

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);

      if (
        method === "GET" &&
        parsedUrl.pathname === `/v1/internal/node-tunnel/${options.nodeId}/stream`
      ) {
        const verification = verifyIpcRequest({
          method,
          pathWithQuery,
          headers: req.headers,
          body: null,
          keyring: options.workerKeyring,
          nonceCache,
        });
        if (!verification.ok) {
          res.writeHead(verification.statusCode, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: verification.reason }));
          return;
        }

        receivedStreamRequests.push({
          url: pathWithQuery,
          headers: req.headers,
        });

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ nodeId: options.nodeId })}\n\n`);
        activeStreams.add(res);
        res.on("close", () => {
          activeStreams.delete(res);
        });
        notifyWaiters(streamWaiters);
        return;
      }

      const replyPrefix = `/v1/internal/node-tunnel/${options.nodeId}/reply/`;
      if (method === "POST" && parsedUrl.pathname.startsWith(replyPrefix)) {
        const requestId = decodeURIComponent(parsedUrl.pathname.slice(replyPrefix.length));
        const verification = verifyIpcRequest({
          method,
          pathWithQuery,
          headers: req.headers,
          body,
          keyring: options.workerKeyring,
          nonceCache,
        });
        if (!verification.ok) {
          res.writeHead(verification.statusCode, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: verification.reason }));
          return;
        }

        const frame = NodeTunnelRpcResponseFrameSchema.parse(
          JSON.parse(body.toString("utf8")) as unknown,
        );
        receivedReplies.push({
          requestId,
          verified: true,
          frame,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        notifyWaiters(replyWaiters);
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    receivedStreamRequests,
    receivedReplies,
    sendSseEvent(event: string, data: unknown) {
      const payload = typeof data === "string" ? data : JSON.stringify(data);
      for (const stream of activeStreams) {
        stream.write(`event: ${event}\ndata: ${payload}\n\n`);
      }
    },
    closeActiveStreams() {
      for (const stream of activeStreams) {
        stream.end();
      }
      activeStreams.clear();
    },
    async waitForStreamConnections(count: number, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      while (receivedStreamRequests.length < count) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for ${count} stream connection(s); got ${receivedStreamRequests.length}`);
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, Math.min(remaining, 50));
          streamWaiters.push(() => {
            clearTimeout(timer);
            resolveWait();
          });
        });
      }
    },
    async waitForReplies(count: number, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      while (receivedReplies.length < count) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for ${count} reply frame(s); got ${receivedReplies.length}`);
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, Math.min(remaining, 50));
          replyWaiters.push(() => {
            clearTimeout(timer);
            resolveWait();
          });
        });
      }
    },
    async stop() {
      for (const stream of activeStreams) {
        stream.end();
      }
      activeStreams.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}

describe("Host Agent Outbound Tunnel Connector", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const fn = cleanupTasks.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it("connects via signed SSE, handles CP-signed GET /v1/health and GET /v1/telemetry, and posts signed replies", async () => {
    const nodeId = "node_agent_01";
    const cpKeys = generateEd25519IpcKeyPair("cp-ed25519-v1");
    const workerKeys = generateEd25519IpcKeyPair(nodeId);

    const mockCp = await startMockControlPlaneServer({
      nodeId,
      workerKeyring: {
        [workerKeys.keyId]: workerKeys.verificationKey,
      },
    });
    cleanupTasks.push(() => mockCp.stop());

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp-agent-tunnel-"));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));

    const adapter = new InMemoryHostSimulatorAdapter();
    const server = new HostAgentIpcServer({
      adapter,
      keyring: {
        [cpKeys.keyId]: cpKeys.verificationKey,
      },
      runtimeBackend: "local-simulator",
      transportConfig: {
        transport: "uds",
        socketPath: path.join(tmpDir, "host-agent.sock"),
      },
    });

    const client = new OutboundHostAgentTunnelClient({
      server,
      controlPlaneUrl: mockCp.url,
      nodeId,
      nodeSigningKey: workerKeys.signingKey,
      initialReconnectDelayMs: 25,
      maxReconnectDelayMs: 100,
    });
    cleanupTasks.push(() => client.stop());

    client.start();
    await mockCp.waitForStreamConnections(1);

    expect(mockCp.receivedStreamRequests[0]?.url).toBe(
      `/v1/internal/node-tunnel/${nodeId}/stream?component=host-agent`,
    );

    mockCp.sendSseEvent("ping", { type: "ping", ts: Date.now() });

    const healthHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/health",
      body: null,
      key: cpKeys.signingKey,
    });
    mockCp.sendSseEvent("rpc", {
      type: "rpc_request",
      requestId: "req_agent_health_01",
      component: "host-agent",
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...healthHeaders },
      bodyBase64: "",
      timeoutMs: 10_000,
    });

    await mockCp.waitForReplies(1);
    const healthReply = mockCp.receivedReplies[0]!;
    expect(healthReply.verified).toBe(true);
    expect(healthReply.frame.statusCode).toBe(200);
    const parsedHealth = HostAgentHealthResponseSchema.parse(
      JSON.parse(Buffer.from(healthReply.frame.bodyBase64, "base64").toString("utf8")) as unknown,
    );
    expect(parsedHealth.component).toBe("host_agent");
    expect(parsedHealth.status).toBe("online");

    const telemetryPath = `/v1/telemetry?hostId=${nodeId}`;
    const telemetryHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: telemetryPath,
      body: null,
      key: cpKeys.signingKey,
    });
    mockCp.sendSseEvent("rpc", {
      type: "rpc_request",
      requestId: "req_agent_telemetry_01",
      component: "host-agent",
      method: "GET",
      pathWithQuery: telemetryPath,
      headers: { ...telemetryHeaders },
      bodyBase64: "",
      timeoutMs: 10_000,
    });

    await mockCp.waitForReplies(2);
    const telemetryReply = mockCp.receivedReplies[1]!;
    expect(telemetryReply.verified).toBe(true);
    expect(telemetryReply.frame.statusCode).toBe(200);
    const telemetryPayload = JSON.parse(
      Buffer.from(telemetryReply.frame.bodyBase64, "base64").toString("utf8"),
    ) as { data: unknown };
    const parsedTelemetry = HostTelemetryWireSchema.parse(telemetryPayload.data);
    expect(parsedTelemetry.hostId).toBe(nodeId);
  });

  it("rejects unsigned, forged, and replayed Control Plane RPC frames with 401/409", async () => {
    const nodeId = "node_agent_auth";
    const cpKeys = generateEd25519IpcKeyPair("cp-ed25519-v1");
    const attackerKeys = generateEd25519IpcKeyPair("cp-ed25519-v1");
    const workerKeys = generateEd25519IpcKeyPair(nodeId);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp-agent-auth-"));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));

    const server = new HostAgentIpcServer({
      adapter: new InMemoryHostSimulatorAdapter(),
      keyring: {
        [cpKeys.keyId]: cpKeys.verificationKey,
      },
      runtimeBackend: "local-simulator",
      transportConfig: {
        transport: "uds",
        socketPath: path.join(tmpDir, "host-agent.sock"),
      },
    });

    const unsignedRes = await server.handleInternalRpc({
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: {},
      body: Buffer.alloc(0),
    });
    expect(unsignedRes.statusCode).toBe(401);
    expect(
      (JSON.parse(unsignedRes.body.toString("utf8")) as { error: { code: string } }).error.code,
    ).toBe("UNAUTHENTICATED");

    const forgedHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: `/v1/telemetry?hostId=${nodeId}`,
      body: null,
      key: attackerKeys.signingKey,
    });
    const forgedRes = await server.handleInternalRpc({
      method: "GET",
      pathWithQuery: `/v1/telemetry?hostId=${nodeId}`,
      headers: { ...forgedHeaders },
      body: Buffer.alloc(0),
    });
    expect(forgedRes.statusCode).toBe(401);

    const mockCp = await startMockControlPlaneServer({
      nodeId,
      workerKeyring: {
        [workerKeys.keyId]: workerKeys.verificationKey,
      },
    });
    cleanupTasks.push(() => mockCp.stop());

    const client = new OutboundHostAgentTunnelClient({
      server,
      controlPlaneUrl: mockCp.url,
      nodeId,
      nodeSigningKey: workerKeys.signingKey,
      initialReconnectDelayMs: 25,
    });
    cleanupTasks.push(() => client.stop());

    client.start();
    await mockCp.waitForStreamConnections(1);

    mockCp.sendSseEvent("rpc", {
      type: "rpc_request",
      requestId: "req_forged_agent_01",
      component: "host-agent",
      method: "GET",
      pathWithQuery: `/v1/telemetry?hostId=${nodeId}`,
      headers: { ...forgedHeaders },
      bodyBase64: "",
      timeoutMs: 10_000,
    });

    await mockCp.waitForReplies(1);
    expect(mockCp.receivedReplies[0]?.frame.statusCode).toBe(401);

    const validOnce = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/health",
      body: null,
      key: cpKeys.signingKey,
      nonce: "agent-replay-nonce-01",
    });
    mockCp.sendSseEvent("rpc", {
      type: "rpc_request",
      requestId: "req_agent_once_1",
      component: "host-agent",
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...validOnce },
      bodyBase64: "",
      timeoutMs: 10_000,
    });
    await mockCp.waitForReplies(2);
    expect(mockCp.receivedReplies[1]?.frame.statusCode).toBe(200);

    mockCp.sendSseEvent("rpc", {
      type: "rpc_request",
      requestId: "req_agent_once_2",
      component: "host-agent",
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...validOnce },
      bodyBase64: "",
      timeoutMs: 10_000,
    });
    await mockCp.waitForReplies(3);
    expect(mockCp.receivedReplies[2]?.frame.statusCode).toBe(409);
  });

  it("wires outbound tunnel startup via createHostAgentDaemonFromEnv and reconnects on drop", async () => {
    const nodeId = "node_agent_boot";
    const cpKeys = generateEd25519IpcKeyPair("cp-ed25519-v1");
    const workerKeys = generateEd25519IpcKeyPair(nodeId);

    const mockCp = await startMockControlPlaneServer({
      nodeId,
      workerKeyring: {
        [workerKeys.keyId]: workerKeys.verificationKey,
      },
    });
    cleanupTasks.push(() => mockCp.stop());

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp-agent-boot-"));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));

    const nodeKeyFile = path.join(tmpDir, "node-ed25519.key");
    const cpPubFile = path.join(tmpDir, "cp-ed25519.pub");
    await writeFile(nodeKeyFile, workerKeys.privateKeyPem, { mode: 0o600 });
    await writeFile(cpPubFile, cpKeys.publicKeyPem, { mode: 0o644 });

    const daemon = await createHostAgentDaemonFromEnv({
      HP_RUNTIME_BACKEND: "local-simulator",
      HP_IPC_TRANSPORT: "uds",
      HP_HOST_AGENT_SOCKET_PATH: path.join(tmpDir, "host-agent.sock"),
      HP_CONTROL_PLANE_URL: mockCp.url,
      HP_NODE_ID: nodeId,
      HP_NODE_ED25519_KEY_FILE: nodeKeyFile,
      HP_CP_ED25519_PUBKEY_FILE: cpPubFile,
      HP_CP_ED25519_KEY_ID: cpKeys.keyId,
    });
    cleanupTasks.push(() => daemon.stop());

    await daemon.start();
    await mockCp.waitForStreamConnections(1);

    mockCp.closeActiveStreams();
    await mockCp.waitForStreamConnections(2, 3_500);

    const telemetryHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: `/v1/telemetry?hostId=${nodeId}`,
      body: null,
      key: cpKeys.signingKey,
    });
    mockCp.sendSseEvent("rpc", {
      type: "rpc_request",
      requestId: "req_agent_reconnected",
      component: "host-agent",
      method: "GET",
      pathWithQuery: `/v1/telemetry?hostId=${nodeId}`,
      headers: { ...telemetryHeaders },
      bodyBase64: "",
      timeoutMs: 10_000,
    });
    await mockCp.waitForReplies(1);
    expect(mockCp.receivedReplies[0]?.frame.statusCode).toBe(200);
  });
});
