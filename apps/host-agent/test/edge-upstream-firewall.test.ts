import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  IpcSigningKey,
  IpcVerificationKeyring,
  WireguardReconcileIpcRequest,
} from "@hosting-panel/contracts";
import {
  EDGE_WG_SET_NAME,
  HostAgentIpcServer,
  InMemoryHostSimulatorAdapter,
  LinuxSystemHostAdapter,
  PRODUCTION_DEDICATED_NFTABLES_RULESET_PATH,
  REPO_DEDICATED_NFTABLES_RULESET_PATH,
  SignedHostAgentIpcClient,
  WORKER_FIREWALL_TABLE,
  WORKER_FIREWALL_TABLE_NAME,
  buildEdgeWgAllowlistNftProgram,
  isClosedArgumentForm,
  renderWorkerEdgeNftablesRuleset,
  type ExecFileRunner,
  type WorkerEdgeFirewallSpec,
} from "../src/index.js";

const VALID_PRIV_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const VALID_PUB_KEY_1 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";
const VALID_PUB_KEY_2 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=";

const TEST_HMAC_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_SIGNING_KEY: IpcSigningKey = {
  keyId: "ipc-edge-fw-test",
  algorithm: "hmac-sha256",
  secret: TEST_HMAC_SECRET,
};
const TEST_KEYRING: IpcVerificationKeyring = {
  "ipc-edge-fw-test": {
    keyId: "ipc-edge-fw-test",
    algorithm: "hmac-sha256",
    secret: TEST_HMAC_SECRET,
  },
};

const baseReconcileRequest: WireguardReconcileIpcRequest = {
  interfaceName: "hp-wg0",
  addressCidr: "10.200.0.10/16",
  listenPort: 51820,
  mtu: 1420,
  peers: [
    {
      publicKey: VALID_PUB_KEY_1,
      allowedIps: ["10.200.0.1/32"],
      endpoint: "203.0.113.10:51820",
      persistentKeepalive: 25,
    },
    {
      publicKey: VALID_PUB_KEY_2,
      allowedIps: ["10.200.0.2/32"],
      endpoint: null,
      persistentKeepalive: null,
    },
  ],
};

function wgDumpResponse(includeHandshake = true): string {
  return [
    `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff`,
    `${VALID_PUB_KEY_1}\t(none)\t203.0.113.10:51820\t10.200.0.1/32\t${includeHandshake ? "1700000123" : "0"}\t100\t200\t25`,
  ].join("\n");
}

describe("worker/edge nftables baseline helpers (FEAT-76 M2-A)", () => {
  it("exports the expected worker firewall constants", () => {
    expect(WORKER_FIREWALL_TABLE_NAME).toBe("hp_worker_filter");
    expect(WORKER_FIREWALL_TABLE).toBe("inet hp_worker_filter");
    expect(EDGE_WG_SET_NAME).toBe("edge_wg_v4");
  });

  it("renders worker-only public-direct ruleset with sorted SSH ports, empty @edge_wg_v4, and no 80/443", () => {
    const ruleset = renderWorkerEdgeNftablesRuleset({
      sshPorts: [2222, 22],
      isEdge: false,
      networkExposure: "public-direct",
      wireguardPort: 51820,
    });

    expect(ruleset).toContain("table inet hp_worker_filter {");
    expect(ruleset).toContain("set edge_wg_v4 { type ipv4_addr; }");
    expect(ruleset).toContain("type filter hook input priority filter; policy drop;");
    expect(ruleset).toContain('iif "lo" accept');
    expect(ruleset).toContain("ct state established,related accept");
    expect(ruleset).toContain("ip protocol icmp accept");
    expect(ruleset).toContain("ip6 nexthdr ipv6-icmp accept");
    expect(ruleset).toContain(
      "ip6 saddr fe80::/10 ip6 daddr fe80::/10 udp sport 547 udp dport 546 accept",
    );
    expect(ruleset).toContain(
      'iifname "hp-wg0" ip saddr @edge_wg_v4 tcp dport 18000-27999 ct state new accept',
    );
    expect(ruleset).toContain("tcp dport { 22, 2222 } ct state new accept");
    expect(ruleset).toContain("udp dport 51820 accept");
    expect(ruleset).not.toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(ruleset).not.toContain("tcp dport { 80, 443 }");
    expect(ruleset).toContain('iifname "docker0" ip daddr 169.254.0.0/16 drop');
    expect(ruleset).toContain('iifname "br-*" ip6 daddr fd00:ec2::254 drop');
    expect(ruleset).not.toContain('oifname { "docker0", "br-*" }');
    expect(ruleset).toContain(
      'iifname "hp-wg0" oifname "docker0" ct state established,related accept',
    );
    expect(ruleset).toContain(
      'iifname "hp-wg0" oifname "br-*" ct state established,related accept',
    );
    expect(ruleset).toContain(
      'iifname "hp-wg0" oifname "docker0" ip saddr @edge_wg_v4 ct state new accept',
    );
    expect(ruleset).toContain(
      'iifname "hp-wg0" oifname "br-*" ip saddr @edge_wg_v4 ct state new accept',
    );
    expect(ruleset).toContain('iifname "hp-wg0" oifname "docker0" drop');
    expect(ruleset).toContain('iifname "hp-wg0" oifname "br-*" drop');
  });

  it("renders edge public-direct ruleset with 80/443 and deduped sorted edgeWireguardIps", () => {
    const ruleset = renderWorkerEdgeNftablesRuleset({
      sshPorts: [22],
      isEdge: true,
      networkExposure: "public-direct",
      wireguardPort: 51830,
      edgeWireguardIps: ["10.200.0.10", "10.200.0.2", "10.200.0.10", "100.64.0.5"],
    });

    expect(ruleset).toContain(
      "set edge_wg_v4 { type ipv4_addr; elements = { 10.200.0.10, 10.200.0.2, 100.64.0.5 }; }",
    );
    expect(ruleset).toContain("udp dport 51830 accept");
    expect(ruleset).toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(ruleset).toContain("tcp dport { 80, 443 } ct state new accept");
  });

  it("omits inbound WireGuard UDP and 80/443 on nat-outbound worker-only nodes, and permits them on nat-port-forwarded edge nodes", () => {
    const natWorker = renderWorkerEdgeNftablesRuleset({
      sshPorts: [22],
      isEdge: false,
      networkExposure: "nat-outbound",
      wireguardPort: 51820,
    });
    expect(natWorker).toContain("outbound-only WireGuard (no inbound UDP)");
    expect(natWorker).not.toContain("udp dport 51820");
    expect(natWorker).not.toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(natWorker).not.toContain("tcp dport { 80, 443 }");

    const portForwardedEdge = renderWorkerEdgeNftablesRuleset({
      sshPorts: [22],
      isEdge: true,
      networkExposure: "nat-port-forwarded",
      wireguardPort: 51840,
    });
    expect(portForwardedEdge).toContain("udp dport 51840 accept");
    expect(portForwardedEdge).toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(portForwardedEdge).toContain("tcp dport { 80, 443 } ct state new accept");
  });

  it("rejects invalid WorkerEdgeFirewallSpec inputs with coded VALIDATION_ERROR", () => {
    const valid: WorkerEdgeFirewallSpec = {
      sshPorts: [22],
      isEdge: false,
      networkExposure: "public-direct",
      wireguardPort: 51820,
    };

    const invalidCases: WorkerEdgeFirewallSpec[] = [
      { ...valid, isEdge: true, networkExposure: "nat-outbound" },
      { ...valid, sshPorts: [] },
      { ...valid, sshPorts: [22, 22] },
      { ...valid, sshPorts: [0] },
      { ...valid, sshPorts: [65536] },
      { ...valid, sshPorts: [22.5] },
      { ...valid, wireguardPort: 0 },
      { ...valid, wireguardPort: 65536 },
      { ...valid, wireguardPort: 51820.1 },
      { ...valid, networkExposure: "lan-only" as WorkerEdgeFirewallSpec["networkExposure"] },
      { ...valid, edgeWireguardIps: ["8.8.8.8"] },
      { ...valid, edgeWireguardIps: ["0.0.0.0"] },
    ];

    for (const bad of invalidCases) {
      expect(() => renderWorkerEdgeNftablesRuleset(bad)).toThrow(
        expect.objectContaining({ code: "VALIDATION_ERROR" }),
      );
    }
  });

  it("builds deterministic @edge_wg_v4 nft programs and rejects non-private/malformed IPs", () => {
    expect(buildEdgeWgAllowlistNftProgram([])).toBe(
      "flush set inet hp_worker_filter edge_wg_v4\n",
    );

    expect(
      buildEdgeWgAllowlistNftProgram([
        "192.168.10.1",
        "10.200.0.2",
        "10.200.0.10",
        "10.200.0.2",
        "172.16.5.4",
        "100.64.1.9",
      ]),
    ).toBe(
      [
        "flush set inet hp_worker_filter edge_wg_v4",
        "add element inet hp_worker_filter edge_wg_v4 { 10.200.0.10, 10.200.0.2, 100.64.1.9, 172.16.5.4, 192.168.10.1 }",
        "",
      ].join("\n"),
    );

    for (const badIp of [
      "0.0.0.0",
      "127.0.0.1",
      "8.8.8.8",
      "169.254.169.254",
      "224.0.0.1",
      "10.200.0.01",
      "10.200.0.1/32",
      "10.200.0.1 } ; flush ruleset",
      "10.200.0.1\nflush ruleset",
      "edge.example.com",
    ]) {
      expect(() => buildEdgeWgAllowlistNftProgram([badIp]), badIp).toThrow(
        expect.objectContaining({ code: "VALIDATION_ERROR" }),
      );
    }

    expect(() =>
      buildEdgeWgAllowlistNftProgram("10.200.0.1" as unknown as readonly string[]),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });
});

describe("closed nft argument forms", () => {
  it("accepts only the approved nft inspection and apply forms", () => {
    for (const bin of ["/usr/sbin/nft", "/usr/bin/nft"] as const) {
      expect(isClosedArgumentForm(bin, ["-j", "list", "table", "inet", "hp_dedicated_filter"])).toBe(
        true,
      );
      expect(isClosedArgumentForm(bin, ["-j", "list", "table", "inet", "hp_worker_filter"])).toBe(
        true,
      );
      expect(isClosedArgumentForm(bin, ["-f", PRODUCTION_DEDICATED_NFTABLES_RULESET_PATH])).toBe(
        true,
      );
      expect(isClosedArgumentForm(bin, ["-c", "-f", REPO_DEDICATED_NFTABLES_RULESET_PATH])).toBe(
        true,
      );
      expect(isClosedArgumentForm(bin, ["-f", "/tmp/hp-nft-abc123/sets.nft"])).toBe(true);
      expect(isClosedArgumentForm(bin, ["-c", "-f", "/tmp/hp-edge-wg-abc123/hp-edge-wg.nft"])).toBe(
        true,
      );

      for (const badArgs of [
        ["-f", "-"],
        ["flush", "ruleset"],
        ["-j", "list", "ruleset"],
        ["-j", "list", "table", "inet", "other_table"],
        ["-f", "/tmp/evil.nft"],
        ["-c", "-f", "/tmp/evil.nft"],
        ["-c", "-f", "/run/hosting-panel/hp-edge-wg.nft"],
        ["-f", "/run/hosting-panel/hp-edge-wg.nft"],
        ["-f", "/run/hosting-panel/sub/evil.nft"],
        ["-c", "-f", "/run/hosting-panel/sub/evil.nft"],
        ["-f", "/etc/hosting-panel/evil.nft"],
        ["-c", "-f", "/etc/hosting-panel/evil.nft"],
        ["-f", "/run/hosting-panel/../evil.nft"],
        ["-f", "/etc/hosting-panel/wg.key"],
        ["-f", "/run/hosting-panel/hp-wg0.syncconf"],
        ["-f", "/tmp/hp-edge-wg-abc123/hp-edge-wg.nft", "--extra"],
        ["-c", "-f", "/tmp/hp-edge-wg-abc123/hp-edge-wg.nft", "--extra"],
      ]) {
        expect(isClosedArgumentForm(bin, badArgs), badArgs.join(" ")).toBe(false);
      }
    }
  });
});

describe("LinuxSystemHostAdapter & InMemoryHostSimulatorAdapter edge firewall reconciliation", () => {
  const tempDirs: string[] = [];
  const activeServers: HostAgentIpcServer[] = [];

  async function makeTempDir(prefix = "hp-edge-wg-"): Promise<string> {
    const dir = await mkdtemp(join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()?.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("checks hp_worker_filter, validates with nft -c -f, applies with nft -f using 0600 file in 0700 temp dir, and cleans up", async () => {
    const dir = await makeTempDir();
    const keyPath = join(dir, "wg.key");
    const runtimeDir = join(dir, "run");
    await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const seenPaths: string[] = [];
    const seenDirModes: number[] = [];
    const seenModes: number[] = [];
    const seenTexts: string[] = [];

    const runner: ExecFileRunner = async (binary, args) => {
      if (binary.endsWith("/nft")) {
        expect(isClosedArgumentForm(binary, args), `${binary} ${args.join(" ")}`).toBe(true);
      }
      calls.push({ binary, args: [...args] });
      if (binary === "/usr/bin/wg") {
        return { stdout: args[0] === "show" ? wgDumpResponse(true) : "", stderr: "" };
      }
      if (args[0] === "-c" || args[0] === "-f") {
        const targetPath = args[args.length - 1]!;
        seenPaths.push(targetPath);
        seenDirModes.push(lstatSync(dirname(targetPath)).mode & 0o777);
        seenModes.push(lstatSync(targetPath).mode & 0o777);
        seenTexts.push(readFileSync(targetPath, "utf8"));
      }
      return { stdout: '{"nftables":[]}', stderr: "" };
    };

    const adapter = new LinuxSystemHostAdapter({
      execFileRunner: runner,
      wgPrivateKeyPath: keyPath,
      wgRuntimeDir: runtimeDir,
    });

    const result = await adapter.reconcileWireguardMesh({
      ...baseReconcileRequest,
      edgeUpstreamAllowedIps: ["10.200.0.5", "10.200.0.2", "10.200.0.5"],
    });

    expect(result).toMatchObject({
      interfaceName: "hp-wg0",
      applied: true,
      peerCount: 2,
      activePeerCount: 1,
      status: "applied",
      edgeFirewallStatus: "applied",
    });
    expect(seenPaths).toHaveLength(2);
    expect(seenPaths[0]).toBe(seenPaths[1]);
    expect(existsSync(seenPaths[0]!)).toBe(false);
    expect(existsSync(dirname(seenPaths[0]!))).toBe(false);
    expect(seenDirModes).toEqual([0o700, 0o700]);
    expect(seenModes).toEqual([0o600, 0o600]);
    const expectedProgram = [
      "flush set inet hp_worker_filter edge_wg_v4",
      "add element inet hp_worker_filter edge_wg_v4 { 10.200.0.2, 10.200.0.5 }",
      "",
    ].join("\n");
    expect(seenTexts).toEqual([expectedProgram, expectedProgram]);
    const nftCalls = calls.filter((c) => c.binary.endsWith("/nft")).map((c) => c.args);
    expect(nftCalls).toEqual([
      ["-j", "list", "table", "inet", "hp_worker_filter"],
      ["-c", "-f", seenPaths[0]!],
      ["-f", seenPaths[0]!],
    ]);
  });

  it("applies flush-only program when edgeUpstreamAllowedIps is empty and honors edgeWgTempRoot", async () => {
    const dir = await makeTempDir();
    const keyPath = join(dir, "wg.key");
    const tempRoot = await makeTempDir("hp-edge-wg-root-");
    await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

    let appliedPath = "";
    let appliedProgram = "";
    const runner: ExecFileRunner = async (binary, args) => {
      if (binary === "/usr/bin/wg") {
        return { stdout: args[0] === "show" ? wgDumpResponse(true) : "", stderr: "" };
      }
      if (args[0] === "-f") {
        appliedPath = args[1]!;
        appliedProgram = readFileSync(appliedPath, "utf8");
      }
      return { stdout: '{"nftables":[]}', stderr: "" };
    };

    const adapter = new LinuxSystemHostAdapter({
      execFileRunner: runner,
      wgPrivateKeyPath: keyPath,
      wgRuntimeDir: join(dir, "run"),
      edgeWgTempRoot: tempRoot,
    });

    const result = await adapter.reconcileWireguardMesh({
      ...baseReconcileRequest,
      edgeUpstreamAllowedIps: [],
    });

    expect(result.status).toBe("applied");
    expect(result.edgeFirewallStatus).toBe("applied");
    expect(appliedPath.startsWith(join(tempRoot, "hp-edge-wg-"))).toBe(true);
    expect(appliedProgram).toBe("flush set inet hp_worker_filter edge_wg_v4\n");
    expect(existsSync(appliedPath)).toBe(false);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("returns skipped_no_worker_table when hp_worker_filter is absent without breaking wg syncconf", async () => {
    const dir = await makeTempDir();
    const keyPath = join(dir, "wg.key");
    const tempRoot = await makeTempDir("hp-edge-wg-root-");
    await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

    const nftCalls: Array<readonly string[]> = [];
    const runner: ExecFileRunner = async (binary, args) => {
      if (binary === "/usr/bin/wg") {
        return { stdout: args[0] === "show" ? wgDumpResponse(true) : "", stderr: "" };
      }
      nftCalls.push([...args]);
      throw Object.assign(new Error("Command failed: nft"), {
        stderr: "Error: No such file or directory\nlist table inet hp_worker_filter\n",
      });
    };

    const adapter = new LinuxSystemHostAdapter({
      execFileRunner: runner,
      wgPrivateKeyPath: keyPath,
      wgRuntimeDir: join(dir, "run"),
      edgeWgTempRoot: tempRoot,
    });

    const result = await adapter.reconcileWireguardMesh({
      ...baseReconcileRequest,
      edgeUpstreamAllowedIps: ["10.200.0.1"],
    });

    expect(result).toMatchObject({
      interfaceName: "hp-wg0",
      applied: true,
      status: "applied",
      edgeFirewallStatus: "skipped_no_worker_table",
    });
    expect(nftCalls).toEqual([["-j", "list", "table", "inet", "hp_worker_filter"]]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("fails closed, cleans up temp dir, and avoids leaking stderr or paths when nft -c -f or nft -f fails", async () => {
    const dir = await makeTempDir();
    const keyPath = join(dir, "wg.key");
    const tempRoot = await makeTempDir("hp-edge-wg-root-");
    await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

    let failedCheckPath = "";
    const checkFailRunner: ExecFileRunner = async (binary, args) => {
      if (binary === "/usr/bin/wg") {
        return { stdout: args[0] === "show" ? wgDumpResponse(true) : "", stderr: "" };
      }
      if (args[0] === "-c") {
        failedCheckPath = args[2]!;
        throw Object.assign(new Error(`syntax error at ${failedCheckPath}`), {
          stderr: `secret-sentinel ${VALID_PRIV_KEY}`,
        });
      }
      return { stdout: '{"nftables":[]}', stderr: "" };
    };

    const checkFailAdapter = new LinuxSystemHostAdapter({
      execFileRunner: checkFailRunner,
      wgPrivateKeyPath: keyPath,
      wgRuntimeDir: join(dir, "run"),
      edgeWgTempRoot: tempRoot,
    });
    const checkFailRes = await checkFailAdapter.reconcileWireguardMesh({
      ...baseReconcileRequest,
      edgeUpstreamAllowedIps: ["10.200.0.1"],
    });
    expect(checkFailRes.applied).toBe(false);
    expect(checkFailRes.status).toBe("failed");
    expect(failedCheckPath).not.toBe("");
    expect(JSON.stringify(checkFailRes)).not.toContain("secret-sentinel");
    expect(JSON.stringify(checkFailRes)).not.toContain(failedCheckPath);
    expect(readdirSync(tempRoot)).toEqual([]);

    const epermRunner: ExecFileRunner = async (binary, args) => {
      if (binary === "/usr/bin/wg") {
        return { stdout: args[0] === "show" ? wgDumpResponse(true) : "", stderr: "" };
      }
      if (args[0] === "-f") {
        throw Object.assign(new Error("Operation not permitted"), {
          code: "EPERM",
          stderr: `Operation not permitted ${VALID_PRIV_KEY}`,
        });
      }
      return { stdout: '{"nftables":[]}', stderr: "" };
    };
    const epermAdapter = new LinuxSystemHostAdapter({
      execFileRunner: epermRunner,
      wgPrivateKeyPath: keyPath,
      wgRuntimeDir: join(dir, "run"),
      edgeWgTempRoot: tempRoot,
    });
    const epermRes = await epermAdapter.reconcileWireguardMesh({
      ...baseReconcileRequest,
      edgeUpstreamAllowedIps: ["10.200.0.1"],
    });
    expect(epermRes.applied).toBe(false);
    expect(epermRes.status).toBe("failed");
    expect(epermRes.message).toContain("CAP_NET_ADMIN");
    expect(JSON.stringify(epermRes)).not.toContain(VALID_PRIV_KEY);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("fails fast with VALIDATION_ERROR on invalid edgeUpstreamAllowedIps before any file or binary call", async () => {
    const dir = await makeTempDir();
    const tempRoot = await makeTempDir("hp-edge-wg-root-");
    const calls: string[] = [];
    const adapter = new LinuxSystemHostAdapter({
      execFileRunner: async (binary, args) => {
        calls.push(`${binary} ${args.join(" ")}`);
        return { stdout: "", stderr: "" };
      },
      wgPrivateKeyPath: join(dir, "missing-wg.key"),
      wgRuntimeDir: join(dir, "run"),
      edgeWgTempRoot: tempRoot,
    });

    await expect(
      adapter.reconcileWireguardMesh({
        ...baseReconcileRequest,
        edgeUpstreamAllowedIps: ["8.8.8.8"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(calls).toEqual([]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("omits edgeFirewallStatus and skips nft entirely when edgeUpstreamAllowedIps is omitted", async () => {
    const dir = await makeTempDir();
    const keyPath = join(dir, "wg.key");
    await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

    const calls: string[] = [];
    const adapter = new LinuxSystemHostAdapter({
      execFileRunner: async (binary, args) => {
        calls.push(binary);
        return { stdout: args[0] === "show" ? wgDumpResponse(true) : "", stderr: "" };
      },
      wgPrivateKeyPath: keyPath,
      wgRuntimeDir: join(dir, "run"),
    });

    const result = await adapter.reconcileWireguardMesh(baseReconcileRequest);
    expect("edgeFirewallStatus" in result).toBe(false);
    expect(calls.every((b) => b === "/usr/bin/wg")).toBe(true);
  });

  it("validates, records deduped sorted IPs, and round-trips edgeFirewallStatus in InMemoryHostSimulatorAdapter", async () => {
    const dir = await makeTempDir("hp-edge-sim-");
    const socketPath = join(dir, "agent.sock");
    const simulator = new InMemoryHostSimulatorAdapter();

    await expect(
      simulator.reconcileWireguardMesh({
        ...baseReconcileRequest,
        edgeUpstreamAllowedIps: ["8.8.8.8"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(simulator.lastEdgeUpstreamAllowedIps).toBeNull();

    const withoutIps = await simulator.reconcileWireguardMesh(baseReconcileRequest);
    expect("edgeFirewallStatus" in withoutIps).toBe(false);
    expect(simulator.lastEdgeUpstreamAllowedIps).toBeNull();

    const server = new HostAgentIpcServer({
      adapter: simulator,
      keyring: TEST_KEYRING,
      runtimeBackend: "local-simulator",
      transportConfig: { transport: "uds", socketPath },
    });
    activeServers.push(server);
    await server.start();

    const client = new SignedHostAgentIpcClient({
      signingKey: TEST_SIGNING_KEY,
      socketPath,
    });
    const ipcRes = await client.reconcileWireguardMesh({
      ...baseReconcileRequest,
      edgeUpstreamAllowedIps: ["10.200.0.10", "10.200.0.2", "10.200.0.10"],
    });
    expect(ipcRes.edgeFirewallStatus).toBe("applied");
    expect(simulator.lastEdgeUpstreamAllowedIps).toEqual(["10.200.0.10", "10.200.0.2"]);
  });
});
