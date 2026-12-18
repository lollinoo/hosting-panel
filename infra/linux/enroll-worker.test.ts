import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ENROLL_WORKER = path.resolve(__dirname, "enroll-worker.sh");
const TOKEN = "e".repeat(48);

const tempDirs: string[] = [];
function mkTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-enroll-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function runEnrollDry(extraArgs: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    "bash",
    [
      ENROLL_WORKER,
      "--control-plane-url",
      "https://cp.example.it",
      "--token",
      TOKEN,
      "--hostname",
      "worker-nat-01.example.it",
      ...extraArgs,
      "--dry-run",
    ],
    { encoding: "utf8" },
  );
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function runEnrollAsync(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [ENROLL_WORKER, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

function generateWireguardKeypairBase64(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return {
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64"),
    publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"),
  };
}

function generateEd25519PublicKeyPem(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

async function startMockControlPlane(
  handler: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      if (raw.length > 0) {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      }
      handler(parsed, req, res);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("enroll-worker.sh NAT detection & network exposure profiles", () => {
  it("auto-detects nat-outbound for RFC 1918 IPv4 (172.16.20.105)", () => {
    const res = runEnrollDry(["--ipv4", "172.16.20.105"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "Network exposure: nat-outbound (privateIpv4=172.16.20.105, publicIpv4=none)",
    );
    expect(res.stdout).toContain("HP_NETWORK_EXPOSURE=nat-outbound");
  });

  it("auto-detects nat-outbound for CGNAT IPv4 (100.64.10.5)", () => {
    const res = runEnrollDry(["--ipv4", "100.64.10.5"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "Network exposure: nat-outbound (privateIpv4=100.64.10.5, publicIpv4=none)",
    );
    expect(res.stdout).toContain("HP_NETWORK_EXPOSURE=nat-outbound");
  });

  it("auto-detects nat-outbound for 10/8, 192.168/16, link-local, and loopback IPv4 addresses", () => {
    for (const ip of ["10.10.0.5", "192.168.50.12", "169.254.10.20", "127.0.0.1"]) {
      const res = runEnrollDry(["--ipv4", ip]);
      expect(res.status, `${ip}: ${res.stderr}`).toBe(0);
      expect(res.stdout).toContain(`Network exposure: nat-outbound (privateIpv4=${ip}, publicIpv4=none)`);
    }
  });

  it("auto-detects public-direct for publicly routable IPv4 (203.0.113.10)", () => {
    const res = runEnrollDry(["--ipv4", "203.0.113.10"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "Network exposure: public-direct (privateIpv4=none, publicIpv4=203.0.113.10)",
    );
    expect(res.stdout).toContain("HP_NETWORK_EXPOSURE=public-direct");
  });

  it("auto-detects nat-port-forwarded when private --ipv4 is paired with publicly routable --public-ipv4", () => {
    const res = runEnrollDry(["--ipv4", "172.16.20.105", "--public-ipv4", "203.0.113.10"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "Network exposure: nat-port-forwarded (privateIpv4=172.16.20.105, publicIpv4=203.0.113.10)",
    );
    expect(res.stdout).toContain("HP_NETWORK_EXPOSURE=nat-port-forwarded");
  });

  it("accepts explicit --network-exposure nat-port-forwarded with --public-ipv4 203.0.113.10", () => {
    const res = runEnrollDry([
      "--ipv4",
      "172.16.20.105",
      "--network-exposure",
      "nat-port-forwarded",
      "--public-ipv4",
      "203.0.113.10",
    ]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "Network exposure: nat-port-forwarded (privateIpv4=172.16.20.105, publicIpv4=203.0.113.10)",
    );
  });

  it("rejects --network-exposure nat-port-forwarded without --public-ipv4 with exit 2", () => {
    const res = runEnrollDry(["--ipv4", "172.16.20.105", "--network-exposure", "nat-port-forwarded"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("nat-port-forwarded requires --public-ipv4");
  });

  it("rejects private, CGNAT, and reserved --public-ipv4 addresses with exit 2", () => {
    for (const badPublicIp of ["192.168.1.5", "10.0.0.1", "172.16.0.1", "100.64.10.5", "127.0.0.1", "224.0.0.1"]) {
      const res = runEnrollDry([
        "--ipv4",
        "172.16.20.105",
        "--network-exposure",
        "nat-port-forwarded",
        "--public-ipv4",
        badPublicIp,
      ]);
      expect(res.status, badPublicIp).toBe(2);
      expect(res.stderr).toContain("--public-ipv4 must be a publicly routable IPv4 address");
    }
  });

  it("rejects --network-exposure public-direct with a private --ipv4 and no --public-ipv4 with exit 2", () => {
    const res = runEnrollDry(["--ipv4", "172.16.20.105", "--network-exposure", "public-direct"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--network-exposure public-direct requires a publicly routable");
  });

  it("rejects unknown --network-exposure values with exit 2", () => {
    const res = runEnrollDry(["--ipv4", "203.0.113.10", "--network-exposure", "direct-invalid"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--network-exposure must be one of");
  });
});

describe("enroll-worker.sh live enrollment WireGuard MTU/port and payload rendering", () => {
  it("sends NAT profile fields and writes custom ListenPort=51825, MTU=1380, and PersistentKeepalive=25", async () => {
    const stateDir = mkTmp();
    const workerWg = generateWireguardKeypairBase64();
    const cpWg = generateWireguardKeypairBase64();
    const cpEd25519Pub = generateEd25519PublicKeyPem();

    // Pre-seed X25519 WireGuard keypair so the test does not depend on host wireguard-tools.
    writeFileSync(path.join(stateDir, "wg.key"), `${workerWg.privateKey}\n`, { mode: 0o600 });
    writeFileSync(path.join(stateDir, "wg.pub"), `${workerWg.publicKey}\n`, { mode: 0o644 });

    let receivedPayload: Record<string, unknown> | null = null;
    let receivedPath = "";

    const mock = await startMockControlPlane((body, req, res) => {
      receivedPayload = body;
      receivedPath = req.url ?? "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            nodeId: "node_worker_nat_1",
            wireguardIp: "10.210.0.2",
            wireguardCidr: "10.210.0.0/24",
            nodeRoles: ["edge", "worker"],
            wireguardListenPort: 51825,
            wireguardMtu: 1380,
            controlPlaneWireguardPublicKey: cpWg.publicKey,
            controlPlaneWireguardEndpoint: "203.0.113.1:51825",
            controlPlaneEd25519PublicKey: cpEd25519Pub,
            controlPlaneKeyId: "cp-key-1",
          },
        }),
      );
    });

    try {
      const res = await runEnrollAsync(
        [
          "--control-plane-url",
          mock.baseUrl,
          "--token",
          TOKEN,
          "--hostname",
          "worker-nat-01.example.it",
          "--ipv4",
          "172.16.20.105",
          "--network-exposure",
          "nat-port-forwarded",
          "--public-ipv4",
          "203.0.113.10",
        ],
        {
          ...process.env,
          HP_ENROLL_STATE_DIR: stateDir,
        },
      );

      expect(res.status, res.stderr).toBe(0);
      expect(receivedPath).toBe("/v1/nodes/enroll");
      expect(receivedPayload).toMatchObject({
        token: TOKEN,
        hostname: "worker-nat-01.example.it",
        ipv4Address: "172.16.20.105",
        networkExposure: "nat-port-forwarded",
        privateIpv4: "172.16.20.105",
        publicIpv4: "203.0.113.10",
        wireguardPublicKey: workerWg.publicKey,
      });

      expect(res.stdout).toContain(
        "Network exposure: nat-port-forwarded (privateIpv4=172.16.20.105, publicIpv4=203.0.113.10)",
      );

      const nodeEnvPath = path.join(stateDir, "node.env");
      const nodeEnv = readFileSync(nodeEnvPath, "utf8");
      expect(nodeEnv).toContain("HP_NODE_ROLES=edge,worker\n");
      expect(nodeEnv).toContain("HP_NETWORK_EXPOSURE=nat-port-forwarded\n");
      expect(nodeEnv).toContain("HP_WIREGUARD_PORT=51825\n");
      expect(nodeEnv).toContain("HP_WIREGUARD_MTU=1380\n");
      expect(statSync(nodeEnvPath).mode & 0o777).toBe(0o640);

      const wgConfPath = path.join(stateDir, "wireguard-hp-wg0.conf");
      const wgConf = readFileSync(wgConfPath, "utf8");
      expect(wgConf).toContain("Address = 10.210.0.2/24\n");
      expect(wgConf).toContain(`PrivateKey = ${workerWg.privateKey}\n`);
      expect(wgConf).toContain("ListenPort = 51825\n");
      expect(wgConf).toContain("MTU = 1380\n");
      expect(wgConf).toContain(`PublicKey = ${cpWg.publicKey}\n`);
      expect(wgConf).toContain("PersistentKeepalive = 25\n");
      expect(wgConf).toContain("Endpoint = 203.0.113.1:51825\n");
      expect(statSync(wgConfPath).mode & 0o777).toBe(0o600);
    } finally {
      await mock.close();
    }
  });

  it("defaults wireguardListenPort to 51820 and wireguardMtu to 1420 when omitted by Control Plane", async () => {
    const stateDir = mkTmp();
    const workerWg = generateWireguardKeypairBase64();
    const cpWg = generateWireguardKeypairBase64();
    const cpEd25519Pub = generateEd25519PublicKeyPem();

    writeFileSync(path.join(stateDir, "wg.key"), `${workerWg.privateKey}\n`, { mode: 0o600 });
    writeFileSync(path.join(stateDir, "wg.pub"), `${workerWg.publicKey}\n`, { mode: 0o644 });

    let receivedPayload: Record<string, unknown> | null = null;
    const mock = await startMockControlPlane((body, _req, res) => {
      receivedPayload = body;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            nodeId: "node_worker_cgnat_1",
            wireguardIp: "10.210.0.3",
            wireguardCidr: "10.210.0.0/24",
            controlPlaneWireguardPublicKey: cpWg.publicKey,
            controlPlaneWireguardEndpoint: "203.0.113.1:51820",
            controlPlaneEd25519PublicKey: cpEd25519Pub,
            controlPlaneKeyId: "cp-key-1",
          },
        }),
      );
    });

    try {
      const res = await runEnrollAsync(
        [
          "--control-plane-url",
          mock.baseUrl,
          "--token",
          TOKEN,
          "--hostname",
          "worker-cgnat-01.example.it",
          "--ipv4",
          "100.64.10.5",
        ],
        {
          ...process.env,
          HP_ENROLL_STATE_DIR: stateDir,
        },
      );

      expect(res.status, res.stderr).toBe(0);
      expect(receivedPayload).toMatchObject({
        networkExposure: "nat-outbound",
        privateIpv4: "100.64.10.5",
      });
      expect(receivedPayload?.publicIpv4).toBeUndefined();

      const nodeEnv = readFileSync(path.join(stateDir, "node.env"), "utf8");
      expect(nodeEnv).toContain("HP_NODE_ROLES=\n");
      expect(nodeEnv).toContain("HP_NETWORK_EXPOSURE=nat-outbound\n");
      expect(nodeEnv).toContain("HP_WIREGUARD_PORT=51820\n");
      expect(nodeEnv).toContain("HP_WIREGUARD_MTU=1420\n");

      const wgConf = readFileSync(path.join(stateDir, "wireguard-hp-wg0.conf"), "utf8");
      expect(wgConf).toContain("ListenPort = 51820\n");
      expect(wgConf).toContain("MTU = 1420\n");
      expect(wgConf).toContain("PersistentKeepalive = 25\n");
    } finally {
      await mock.close();
    }
  });

  it("rejects out-of-range wireguardListenPort or wireguardMtu returned by Control Plane", async () => {
    const stateDir = mkTmp();
    const workerWg = generateWireguardKeypairBase64();
    const cpWg = generateWireguardKeypairBase64();
    const cpEd25519Pub = generateEd25519PublicKeyPem();

    writeFileSync(path.join(stateDir, "wg.key"), `${workerWg.privateKey}\n`, { mode: 0o600 });
    writeFileSync(path.join(stateDir, "wg.pub"), `${workerWg.publicKey}\n`, { mode: 0o644 });

    const mock = await startMockControlPlane((_body, _req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            nodeId: "node_worker_bad_1",
            wireguardIp: "10.210.0.4",
            wireguardCidr: "10.210.0.0/24",
            wireguardListenPort: 51820,
            wireguardMtu: 1200,
            controlPlaneWireguardPublicKey: cpWg.publicKey,
            controlPlaneEd25519PublicKey: cpEd25519Pub,
            controlPlaneKeyId: "cp-key-1",
          },
        }),
      );
    });

    try {
      const res = await runEnrollAsync(
        [
          "--control-plane-url",
          mock.baseUrl,
          "--token",
          TOKEN,
          "--hostname",
          "worker-bad-01.example.it",
          "--ipv4",
          "203.0.113.10",
        ],
        {
          ...process.env,
          HP_ENROLL_STATE_DIR: stateDir,
        },
      );

      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Failed to parse Control Plane enrollment response");
      expect(existsSync(path.join(stateDir, "node.env"))).toBe(false);
      expect(existsSync(path.join(stateDir, "wireguard-hp-wg0.conf"))).toBe(false);
    } finally {
      await mock.close();
    }
  });

  it("accepts bracketed IPv6 controlPlaneWireguardEndpoint returned by Control Plane", async () => {
    const stateDir = mkTmp();
    const workerWg = generateWireguardKeypairBase64();
    const cpWg = generateWireguardKeypairBase64();
    const cpEd25519Pub = generateEd25519PublicKeyPem();

    writeFileSync(path.join(stateDir, "wg.key"), `${workerWg.privateKey}\n`, { mode: 0o600 });
    writeFileSync(path.join(stateDir, "wg.pub"), `${workerWg.publicKey}\n`, { mode: 0o644 });

    const mock = await startMockControlPlane((_body, _req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            nodeId: "node_worker_v6_1",
            wireguardIp: "10.210.0.5",
            wireguardCidr: "10.210.0.0/24",
            wireguardListenPort: 51820,
            wireguardMtu: 1420,
            controlPlaneWireguardPublicKey: cpWg.publicKey,
            controlPlaneWireguardEndpoint: "[2001:db8::1]:51820",
            controlPlaneEd25519PublicKey: cpEd25519Pub,
            controlPlaneKeyId: "cp-key-1",
          },
        }),
      );
    });

    try {
      const res = await runEnrollAsync(
        [
          "--control-plane-url",
          mock.baseUrl,
          "--token",
          TOKEN,
          "--hostname",
          "worker-v6-01.example.it",
          "--ipv4",
          "172.16.20.110",
        ],
        {
          ...process.env,
          HP_ENROLL_STATE_DIR: stateDir,
        },
      );

      expect(res.status, res.stderr).toBe(0);
      const wgConf = readFileSync(path.join(stateDir, "wireguard-hp-wg0.conf"), "utf8");
      expect(wgConf).toContain("Endpoint = [2001:db8::1]:51820\n");
    } finally {
      await mock.close();
    }
  });

  it("writes HP_NODE_ROLES=worker when Control Plane returns nodeRoles: ['worker']", async () => {
    const stateDir = mkTmp();
    const workerWg = generateWireguardKeypairBase64();
    const cpWg = generateWireguardKeypairBase64();
    const cpEd25519Pub = generateEd25519PublicKeyPem();

    writeFileSync(path.join(stateDir, "wg.key"), `${workerWg.privateKey}\n`, { mode: 0o600 });
    writeFileSync(path.join(stateDir, "wg.pub"), `${workerWg.publicKey}\n`, { mode: 0o644 });

    const mock = await startMockControlPlane((_body, _req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            nodeId: "node_worker_only_1",
            wireguardIp: "10.210.0.6",
            wireguardCidr: "10.210.0.0/24",
            nodeRoles: ["worker"],
            controlPlaneWireguardPublicKey: cpWg.publicKey,
            controlPlaneEd25519PublicKey: cpEd25519Pub,
            controlPlaneKeyId: "cp-key-1",
          },
        }),
      );
    });

    try {
      const res = await runEnrollAsync(
        [
          "--control-plane-url",
          mock.baseUrl,
          "--token",
          TOKEN,
          "--hostname",
          "worker-only-01.example.it",
          "--ipv4",
          "203.0.113.10",
        ],
        {
          ...process.env,
          HP_ENROLL_STATE_DIR: stateDir,
        },
      );

      expect(res.status, res.stderr).toBe(0);
      const nodeEnv = readFileSync(path.join(stateDir, "node.env"), "utf8");
      expect(nodeEnv).toContain("HP_NODE_ROLES=worker\n");
    } finally {
      await mock.close();
    }
  });

  it("rejects invalid nodeRoles and refuses edge role on nat-outbound nodes", async () => {
    const workerWg = generateWireguardKeypairBase64();
    const cpWg = generateWireguardKeypairBase64();
    const cpEd25519Pub = generateEd25519PublicKeyPem();

    for (const tc of [
      {
        label: "invalid role",
        nodeRoles: ["superadmin"],
        ipv4: "203.0.113.10",
        expectedErr: "Failed to parse Control Plane enrollment response",
      },
      {
        label: "edge on nat-outbound",
        nodeRoles: ["edge", "worker"],
        ipv4: "172.16.20.115",
        expectedErr: "NAT-outbound nodes cannot serve as public Edge nodes",
      },
    ]) {
      const stateDir = mkTmp();
      writeFileSync(path.join(stateDir, "wg.key"), `${workerWg.privateKey}\n`, { mode: 0o600 });
      writeFileSync(path.join(stateDir, "wg.pub"), `${workerWg.publicKey}\n`, { mode: 0o644 });

      const mock = await startMockControlPlane((_body, _req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              nodeId: "node_worker_reject",
              wireguardIp: "10.210.0.7",
              wireguardCidr: "10.210.0.0/24",
              nodeRoles: tc.nodeRoles,
              controlPlaneWireguardPublicKey: cpWg.publicKey,
              controlPlaneEd25519PublicKey: cpEd25519Pub,
              controlPlaneKeyId: "cp-key-1",
            },
          }),
        );
      });

      try {
        const res = await runEnrollAsync(
          [
            "--control-plane-url",
            mock.baseUrl,
            "--token",
            TOKEN,
            "--hostname",
            "worker-reject.example.it",
            "--ipv4",
            tc.ipv4,
          ],
          {
            ...process.env,
            HP_ENROLL_STATE_DIR: stateDir,
          },
        );

        expect(res.status, tc.label).toBe(1);
        expect(res.stderr, tc.label).toContain(tc.expectedErr);
        expect(existsSync(path.join(stateDir, "node.env")), tc.label).toBe(false);
        expect(existsSync(path.join(stateDir, "wireguard-hp-wg0.conf")), tc.label).toBe(false);
      } finally {
        await mock.close();
      }
    }
  });

  it("rejects non-private or malformed wireguardIp and wireguardCidr returned by Control Plane", async () => {
    const workerWg = generateWireguardKeypairBase64();
    const cpWg = generateWireguardKeypairBase64();
    const cpEd25519Pub = generateEd25519PublicKeyPem();

    const cases = [
      { label: "public wireguardIp", wireguardIp: "8.8.8.8", wireguardCidr: "10.210.0.0/24" },
      { label: "loopback wireguardIp", wireguardIp: "127.0.0.1", wireguardCidr: "10.210.0.0/24" },
      { label: "unspecified wireguardIp", wireguardIp: "0.0.0.0", wireguardCidr: "10.210.0.0/24" },
      { label: "leading-zero wireguardIp", wireguardIp: "10.210.0.01", wireguardCidr: "10.210.0.0/24" },
      { label: "out-of-range wireguardIp", wireguardIp: "10.210.0.256", wireguardCidr: "10.210.0.0/24" },
      { label: "public wireguardCidr", wireguardIp: "10.210.0.8", wireguardCidr: "8.8.8.0/24" },
      { label: "loopback wireguardCidr", wireguardIp: "10.210.0.8", wireguardCidr: "127.0.0.0/8" },
      { label: "malformed wireguardCidr", wireguardIp: "10.210.0.8", wireguardCidr: "10.210.0.01/24" },
    ];

    for (const tc of cases) {
      const stateDir = mkTmp();
      writeFileSync(path.join(stateDir, "wg.key"), `${workerWg.privateKey}\n`, { mode: 0o600 });
      writeFileSync(path.join(stateDir, "wg.pub"), `${workerWg.publicKey}\n`, { mode: 0o644 });

      const mock = await startMockControlPlane((_body, _req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              nodeId: "node_worker_bad_wg_ip",
              wireguardIp: tc.wireguardIp,
              wireguardCidr: tc.wireguardCidr,
              controlPlaneWireguardPublicKey: cpWg.publicKey,
              controlPlaneEd25519PublicKey: cpEd25519Pub,
              controlPlaneKeyId: "cp-key-1",
            },
          }),
        );
      });

      try {
        const res = await runEnrollAsync(
          [
            "--control-plane-url",
            mock.baseUrl,
            "--token",
            TOKEN,
            "--hostname",
            "worker-bad-wg.example.it",
            "--ipv4",
            "203.0.113.10",
          ],
          {
            ...process.env,
            HP_ENROLL_STATE_DIR: stateDir,
          },
        );

        expect(res.status, tc.label).toBe(1);
        expect(res.stderr, tc.label).toContain("Failed to parse Control Plane enrollment response");
        expect(existsSync(path.join(stateDir, "node.env")), tc.label).toBe(false);
        expect(existsSync(path.join(stateDir, "wireguard-hp-wg0.conf")), tc.label).toBe(false);
      } finally {
        await mock.close();
      }
    }
  });
});
