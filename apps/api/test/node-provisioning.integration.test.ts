import { createHash, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  findForbiddenPublicDtoKeys,
  type ControlPlaneBootstrapInfoDto,
  type NodeProvisioningJobDto,
  type NodeSshPreflightResultDto,
} from "@hosting-panel/contracts";
import { auditEvents, desc } from "@hosting-panel/database";
import {
  createControlPlaneApp,
  type ControlPlaneAppHandle,
} from "../src/create-app.js";
import { isAllowedNodeBridgeRequest } from "../src/nodes/node-bridge-listener.js";
import {
  computeSshHostKeyFingerprint,
  sanitizeProvisioningLogLine,
  type SshConnectRequest,
  type SshExecResult,
  type SshSessionHandle,
  type SshTransportAdapter,
} from "../src/nodes/node-provisioning.service.js";
import { resolveAndValidateSshTarget } from "../src/nodes/ssh-target-guard.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";

const FAKE_HOST_KEY_BLOB = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519", "ascii"),
  Buffer.from("0123456789abcdef0123456789abcdef", "utf8"),
]);
const FAKE_HOST_KEY_FP = computeSshHostKeyFingerprint(FAKE_HOST_KEY_BLOB).fingerprintSha256;

const PREFLIGHT_STDOUT = [
  "OS_ID=ubuntu",
  "OS_VERSION=24.04",
  "OS_CODENAME=noble",
  "ARCH=x86_64",
  "KERNEL=6.8.0-49-generic",
  "HOSTNAME=worker-se-01.example.it",
  "IPV4=203.0.113.50",
  "CPUS=4",
  "MEM_KB=8388608",
  "DISK_BYTES=85899345920",
  "DOCKER=0",
  "DOCKER_API=",
  "WG=0",
  "SSH_PORTS=22",
  "SUDO=1",
].join("\n");

describe("Dual-Mode Worker Provisioning & Path-Scoped Node Bridge (ADR-0054)", () => {
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let customerToken: string;
  let lastWrittenFiles: Map<string, string>;
  let lastExecCommands: string[];
  let simulateBootstrapHook: ((envContent: string, emit: (line: string) => void) => Promise<number>) | null = null;

  const fakeTransport: SshTransportAdapter = {
    async connect(req: SshConnectRequest): Promise<SshSessionHandle> {
      if (
        req.expectedHostKeyFingerprintSha256 &&
        req.expectedHostKeyFingerprintSha256 !== FAKE_HOST_KEY_FP
      ) {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "SSH host key fingerprint mismatch.",
          {
            details: [
              {
                field: "confirmedHostKeyFingerprintSha256",
                reason: "ssh_host_key_mismatch",
                message: "Host key mismatch",
              },
            ],
          },
        );
      }

      return {
        hostKeyAlgorithm: "ssh-ed25519",
        hostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
        async writeFile(remotePath, content) {
          lastWrittenFiles.set(
            remotePath,
            Buffer.isBuffer(content) ? content.toString("utf8") : content,
          );
        },
        async exec(command, options): Promise<SshExecResult> {
          lastExecCommands.push(command);
          if (command.includes("OS_ID=")) {
            return { exitCode: 0, stdout: PREFLIGHT_STDOUT, stderr: "" };
          }
          if (command.startsWith("mkdir -p")) {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          const envEntry = [...lastWrittenFiles.entries()].find(([k]) =>
            k.endsWith("/token.env"),
          );
          const envContent = envEntry?.[1] ?? "";
          if (simulateBootstrapHook) {
            const code = await simulateBootstrapHook(envContent, (line) =>
              options?.onStdoutLine?.(line),
            );
            return { exitCode: code, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        close() {
          // no-op
        },
      };
    },
  };

  beforeAll(async () => {
    lastWrittenFiles = new Map();
    lastExecCommands = [];

    app = await createControlPlaneApp({
      runtimeBackend: "local-simulator",
      listen: true,
      host: "127.0.0.1",
      port: 0,
      internalNodeBindHost: "127.0.0.2",
      enableDevOidc: true,
      seedPhase1: true,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      sshTransportAdapter: fakeTransport,
      nodeProvisioningOptions: {
        dnsLookup: async (hostname) => {
          if (hostname === "worker-se-01.example.it") {
            return [{ address: "203.0.113.50", family: 4 }];
          }
          if (hostname === "evil-rebind.example.it") {
            return [
              { address: "203.0.113.50", family: 4 },
              { address: "169.254.169.254", family: 4 },
            ];
          }
          return [{ address: "10.20.30.40", family: 4 }];
        },
        tunnelWaitMs: 3_000,
        tunnelPollMs: 50,
      },
    });

    const mintDevToken = async (userId: string): Promise<string> => {
      const res = await fetch(`${app.baseUrl}/v1/dev/auth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      if (!res.ok) {
        throw new Error(`Failed to mint dev token for ${userId}: ${String(res.status)}`);
      }
      const body = (await res.json()) as { data: { accessToken: string } };
      return body.data.accessToken;
    };

    adminToken = await mintDevToken("usr_infra");
    customerToken = await mintDevToken("usr_elena");
  });

  afterAll(async () => {
    await app.close();
  });

  it("enforces strict path-scoped allowlist on the internal Docker-bridge listener", async () => {
    expect(isAllowedNodeBridgeRequest("POST", "/v1/nodes/enroll")).toBe(true);
    expect(isAllowedNodeBridgeRequest("GET", "/v1/nodes/bootstrap-script")).toBe(true);
    expect(
      isAllowedNodeBridgeRequest(
        "GET",
        "/v1/internal/node-tunnel/hst_01/stream?component=docker-executor",
      ),
    ).toBe(true);
    expect(
      isAllowedNodeBridgeRequest(
        "POST",
        "/v1/internal/node-tunnel/hst_01/reply/req_01",
      ),
    ).toBe(true);

    // Every non-node endpoint and traversal attempt must be rejected
    expect(isAllowedNodeBridgeRequest("GET", "/v1/me")).toBe(false);
    expect(isAllowedNodeBridgeRequest("GET", "/v1/hosts")).toBe(false);
    expect(isAllowedNodeBridgeRequest("POST", "/v1/nodes/provisioning/jobs")).toBe(false);
    expect(isAllowedNodeBridgeRequest("GET", "/v1/nodes/bootstrap-info")).toBe(false);
    expect(isAllowedNodeBridgeRequest("GET", "/v1/nodes/../me")).toBe(false);
    expect(isAllowedNodeBridgeRequest("GET", "/v1/nodes/%2e%2e/me")).toBe(false);

    // Live check on the bound bridge listener (127.0.0.2)
    expect(app.internalNodeBaseUrl).toMatch(/^http:\/\/127\.0\.0\.2:\d+$/);

    const scriptRes = await fetch(`${app.internalNodeBaseUrl}/v1/nodes/bootstrap-script`);
    expect(scriptRes.status).toBe(200);
    const scriptBody = await scriptRes.text();
    expect(scriptBody).toContain("#!/usr/bin/env bash");
    expect(scriptBody).toContain("bootstrap-worker.sh");

    const blockedMe = await fetch(`${app.internalNodeBaseUrl}/v1/me`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(blockedMe.status).toBe(404);

    const blockedProvision = await fetch(
      `${app.internalNodeBaseUrl}/v1/nodes/provisioning/jobs`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
      },
    );
    expect(blockedProvision.status).toBe(404);
  });

  it("blocks loopback, link-local, metadata, and DNS-rebind SSH targets while allowing public + RFC1918", async () => {
    for (const forbidden of [
      "127.0.0.1",
      "127.255.0.1",
      "::1",
      "localhost",
      "sub.localhost",
      "169.254.169.254",
      "fe80::1",
      "fd00:ec2::254",
      "::ffff:127.0.0.1",
      "0.0.0.0",
    ]) {
      await expect(resolveAndValidateSshTarget(forbidden)).rejects.toMatchObject({
        code: "HOST_POLICY_DENIED",
      });
    }

    await expect(
      resolveAndValidateSshTarget("evil-rebind.example.it", async () => [
        { address: "203.0.113.50", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ]),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });

    expect((await resolveAndValidateSshTarget("203.0.113.50")).resolvedIp).toBe("203.0.113.50");
    expect((await resolveAndValidateSshTarget("10.20.30.40")).resolvedIp).toBe("10.20.30.40");
    expect((await resolveAndValidateSshTarget("192.168.10.20")).resolvedIp).toBe("192.168.10.20");
    expect((await resolveAndValidateSshTarget("172.16.5.5")).resolvedIp).toBe("172.16.5.5");
  });

  it("redacts secrets from provisioning logs", () => {
    const line = sanitizeProvisioningLogLine(
      "running --token super_secret_token_1234567890 with pass=MySshPass99!",
      ["super_secret_token_1234567890", "MySshPass99!"],
    );
    expect(line).not.toContain("super_secret_token_1234567890");
    expect(line).not.toContain("MySshPass99!");
    expect(line).toContain("[REDACTED]");
  });

  it("runs SSH pre-flight TOFU inspection and enforces admin-only RBAC", async () => {
    const denied = await fetch(`${app.baseUrl}/v1/nodes/provisioning/preflight`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${customerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ssh: {
          host: "203.0.113.50",
          authMode: "password",
          sshPassword: "ephemeral-secret-password",
        },
      }),
    });
    expect(denied.status).toBe(403);

    const infoRes = await fetch(`${app.baseUrl}/v1/nodes/bootstrap-info`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(infoRes.status).toBe(200);
    const infoJson = (await infoRes.json()) as { data: ControlPlaneBootstrapInfoDto };
    expect(infoJson.data.bootstrapScriptPath).toBe("/v1/nodes/bootstrap-script");
    expect(infoJson.data.wireguardUdpPort).toBe(51820);
    expect(findForbiddenPublicDtoKeys(infoJson.data)).toEqual([]);

    const preflightRes = await fetch(`${app.baseUrl}/v1/nodes/provisioning/preflight`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ssh: {
          host: "worker-se-01.example.it",
          port: 22,
          username: "root",
          authMode: "password",
          sshPassword: "ephemeral-secret-password",
        },
      }),
    });
    expect(preflightRes.status).toBe(200);
    const preflightJson = (await preflightRes.json()) as {
      data: NodeSshPreflightResultDto;
    };
    expect(preflightJson.data.hostKeyFingerprintSha256).toBe(FAKE_HOST_KEY_FP);
    expect(preflightJson.data.osSupported).toBe(true);
    expect(preflightJson.data.osId).toBe("ubuntu");
    expect(preflightJson.data.totalCpuMilli).toBe(4000);
    expect(findForbiddenPublicDtoKeys(preflightJson.data)).toEqual([]);
  });

  it("executes full 7-step SSH provisioning, consumes enrollment, verifies tunnels, and never leaks credentials", async () => {
    lastWrittenFiles.clear();
    lastExecCommands = [];

    const sshSecret = "UltraSecretSshPass_987654!";
    const fakeWgPub = Buffer.alloc(32, 9).toString("base64");
    const { publicKey: nodePubKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const unregisterFns: Array<() => void> = [];

    simulateBootstrapHook = async (envContent, emit) => {
      const match = /HP_ENROLLMENT_TOKEN='([^']+)'/.exec(envContent);
      expect(match?.[1]).toBeTruthy();
      const token = match![1]!;

      emit("[HP-STEP preflight succeeded] Verified ubuntu noble (SSH: 22)");
      emit("[HP-STEP packages_docker succeeded] Docker CE (API 1.48) ready");
      emit("[HP-STEP node_release succeeded] Release installed");
      emit("[HP-STEP system_firewall succeeded] Worker firewall active");
      // Intentionally echo secret to verify redaction
      emit(`debug leak test ${sshSecret} ${token}`);

      // Complete enrollment against the live Control Plane bridge listener
      const enrollRes = await fetch(`${app.internalNodeBaseUrl}/v1/nodes/enroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token,
          hostname: "worker-se-01.example.it",
          ipv4Address: "203.0.113.50",
          wireguardPublicKey: fakeWgPub,
          ipcEd25519PublicKey: nodePubKey,
          totalCpuMilli: 4000,
          totalMemoryBytes: "8589934592",
          totalStorageBytes: "85899345920",
        }),
      });
      expect(enrollRes.status).toBe(201);
      const enrolled = (await enrollRes.json()) as { data: { nodeId: string } };
      emit("[HP-STEP enroll_tls succeeded] Enrolled");
      emit("[HP-WG-STATUS configured_pending_udp]");
      emit("[HP-STEP wireguard warning] WireGuard pending UDP 51820");

      // Register both outbound daemon streams to simulate worker connecting back
      unregisterFns.push(
        app.nodeTunnelHub.registerStream(
          enrolled.data.nodeId,
          "docker-executor",
          () => undefined,
          () => undefined,
        ),
        app.nodeTunnelHub.registerStream(
          enrolled.data.nodeId,
          "host-agent",
          () => undefined,
          () => undefined,
        ),
      );

      emit("[HP-STEP start_verify succeeded] Daemons active");
      return 0;
    };

    try {
      const startRes = await fetch(`${app.baseUrl}/v1/nodes/provisioning/jobs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          clusterId: "cluster_default",
          faultDomainId: "fd_default",
          label: "Worker ServerEasy 01",
          intendedRoles: ["worker"],
          ssh: {
            host: "203.0.113.50",
            port: 22,
            username: "root",
            authMode: "password",
            sshPassword: sshSecret,
          },
          confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
        }),
      });
      expect(startRes.status).toBe(202);
      const started = (await startRes.json()) as { data: NodeProvisioningJobDto };
      expect(findForbiddenPublicDtoKeys(started.data)).toEqual([]);

      // Poll until succeeded
      let finalJob = started.data;
      const deadline = Date.now() + 5_000;
      while (finalJob.status === "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        const pollRes = await fetch(
          `${app.baseUrl}/v1/nodes/provisioning/jobs/${started.data.jobId}`,
          { headers: { Authorization: `Bearer ${adminToken}` } },
        );
        expect(pollRes.status).toBe(200);
        finalJob = ((await pollRes.json()) as { data: NodeProvisioningJobDto }).data;
      }

      expect(finalJob.status).toBe("succeeded");
      expect(finalJob.enrolledHostId).toBeTruthy();
      expect(finalJob.wireguardIp).toBeTruthy();
      expect(finalJob.wireguardStatus).toBe("configured_pending_udp");
      expect(finalJob.tunnelStatus.executorConnected).toBe(true);
      expect(finalJob.tunnelStatus.hostAgentConnected).toBe(true);
      expect(findForbiddenPublicDtoKeys(finalJob)).toEqual([]);

      // Verify zero credential leaks in logs, commands, or audit events
      const serializedJob = JSON.stringify(finalJob);
      expect(serializedJob).not.toContain(sshSecret);
      expect(lastExecCommands.join("\n")).not.toContain(sshSecret);
      expect(lastExecCommands.join("\n")).not.toContain("--token");

      const recentAudits = await app.dbClient.db
        .select()
        .from(auditEvents)
        .orderBy(desc(auditEvents.timestamp))
        .limit(10);
      expect(JSON.stringify(recentAudits)).not.toContain(sshSecret);
    } finally {
      simulateBootstrapHook = null;
      for (const fn of unregisterFns) fn();
    }
  });

  it("fails provisioning job on TOFU host key mismatch before uploading anything", async () => {
    lastWrittenFiles.clear();
    const wrongFp = `SHA256:${createHash("sha256").update("wrong-host-key").digest("base64").replace(/=+$/, "")}`;

    const startRes = await fetch(`${app.baseUrl}/v1/nodes/provisioning/jobs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "MITM Test Worker",
        intendedRoles: ["worker"],
        ssh: {
          host: "203.0.113.50",
          port: 22,
          username: "root",
          authMode: "password",
          sshPassword: "ephemeral-password-123",
        },
        confirmedHostKeyFingerprintSha256: wrongFp,
      }),
    });
    expect(startRes.status).toBe(202);
    const started = (await startRes.json()) as { data: NodeProvisioningJobDto };

    let job = started.data;
    const deadline = Date.now() + 3_000;
    while (job.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
      const pollRes = await fetch(
        `${app.baseUrl}/v1/nodes/provisioning/jobs/${started.data.jobId}`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      job = ((await pollRes.json()) as { data: NodeProvisioningJobDto }).data;
    }

    expect(job.status).toBe("failed");
    expect(job.errorCode).toBe("HOST_POLICY_DENIED");
    expect(lastWrittenFiles.size).toBe(0);
  });
});
