import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WireguardPeersProbeResultSchema,
  generateEd25519IpcKeyPair,
  signIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKeyring,
  type WireguardPeersProbeResult,
} from "@hosting-panel/contracts";
import { Phase1DisabledHostAgent } from "@hosting-panel/host-agent-contracts";
import {
  DEFAULT_WIREGUARD_INTERFACE_NAME,
  HostAgentIpcClientError,
  HostAgentIpcServer,
  HostPolicyDeniedError,
  InMemoryHostSimulatorAdapter,
  LinuxSystemHostAdapter,
  SignedHostAgentIpcClient,
  type ExecFileRunner,
} from "../src/index.js";

const VALID_PRIV_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const VALID_PUB_KEY_1 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";
const VALID_PUB_KEY_2 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=";

const TEST_HMAC_SECRET = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const TEST_SIGNING_KEY: IpcSigningKey = {
  keyId: "ipc-wg-peers-test-v1",
  algorithm: "hmac-sha256",
  secret: TEST_HMAC_SECRET,
};
const TEST_KEYRING: IpcVerificationKeyring = {
  "ipc-wg-peers-test-v1": {
    keyId: "ipc-wg-peers-test-v1",
    algorithm: "hmac-sha256",
    secret: TEST_HMAC_SECRET,
  },
};

const WG_DUMP_SAMPLE = [
  `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff`,
  `${VALID_PUB_KEY_1}\t(none)\t198.51.100.10:51820\t10.200.0.2/32,10.200.2.0/24\t1700000123\t4096\t8192\t25`,
  `${VALID_PUB_KEY_2}\t(none)\t(none)\t10.200.0.3/32\t0\t0\t0\toff`,
].join("\n");

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), "hp-wg-peers-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop()!;
    await close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("WireGuard peer probing", () => {
  describe("LinuxSystemHostAdapter.probeWireguardPeers", () => {
    it("parses `wg show <iface> dump` output into WireguardPeersProbeResult using default hp-wg0", async () => {
      const runner = vi.fn<ExecFileRunner>(async () => ({
        stdout: WG_DUMP_SAMPLE,
        stderr: "",
      }));
      const adapter = new LinuxSystemHostAdapter({ execFileRunner: runner });

      const result = await adapter.probeWireguardPeers();

      expect(runner).toHaveBeenCalledTimes(1);
      expect(runner).toHaveBeenCalledWith("/usr/bin/wg", [
        "show",
        DEFAULT_WIREGUARD_INTERFACE_NAME,
        "dump",
      ]);
      expect(DEFAULT_WIREGUARD_INTERFACE_NAME).toBe("hp-wg0");
      expect(WireguardPeersProbeResultSchema.parse(result)).toEqual(result);
      expect(result.available).toBe(true);
      expect(result.interfaceName).toBe("hp-wg0");
      expect(Number.isNaN(Date.parse(result.sampledAt))).toBe(false);
      expect(result.peers).toEqual([
        {
          publicKey: VALID_PUB_KEY_1,
          endpoint: "198.51.100.10:51820",
          allowedIps: ["10.200.0.2/32", "10.200.2.0/24"],
          latestHandshakeEpoch: 1_700_000_123,
          rxBytes: 4096,
          txBytes: 8192,
        },
        {
          publicKey: VALID_PUB_KEY_2,
          endpoint: null,
          allowedIps: ["10.200.0.3/32"],
          latestHandshakeEpoch: 0,
          rxBytes: 0,
          txBytes: 0,
        },
      ]);
    });

    it("supports a configured custom wgInterfaceName", async () => {
      const runner = vi.fn<ExecFileRunner>(async () => ({
        stdout: WG_DUMP_SAMPLE,
        stderr: "",
      }));
      const adapter = new LinuxSystemHostAdapter({
        wgInterfaceName: "wg0",
        execFileRunner: runner,
      });

      const result = await adapter.probeWireguardPeers();

      expect(runner).toHaveBeenCalledWith("/usr/bin/wg", ["show", "wg0", "dump"]);
      expect(result.available).toBe(true);
      expect(result.interfaceName).toBe("wg0");
      expect(result.peers).toHaveLength(2);
    });

    it("returns available: false with empty peers when wg binary is missing", async () => {
      const runner = vi.fn<ExecFileRunner>(async () => {
        const err = new Error("spawn /usr/bin/wg ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      });
      const adapter = new LinuxSystemHostAdapter({ execFileRunner: runner });

      const result = await adapter.probeWireguardPeers();

      expect(WireguardPeersProbeResultSchema.parse(result)).toEqual(result);
      expect(result.available).toBe(false);
      expect(result.interfaceName).toBe("hp-wg0");
      expect(result.peers).toEqual([]);
    });

    it("returns available: false with empty peers when interface does not exist or stdout is empty", async () => {
      const missingIfaceRunner = vi.fn<ExecFileRunner>(async () => {
        const err = new Error("Unable to access interface: No such device");
        throw err;
      });
      const missingIfaceAdapter = new LinuxSystemHostAdapter({
        execFileRunner: missingIfaceRunner,
      });
      const missingResult = await missingIfaceAdapter.probeWireguardPeers();
      expect(missingResult.available).toBe(false);
      expect(missingResult.interfaceName).toBe("hp-wg0");
      expect(missingResult.peers).toEqual([]);

      const emptyRunner = vi.fn<ExecFileRunner>(async () => ({ stdout: "   \n", stderr: "" }));
      const emptyAdapter = new LinuxSystemHostAdapter({ execFileRunner: emptyRunner });
      const emptyResult = await emptyAdapter.probeWireguardPeers();
      expect(emptyResult.available).toBe(false);
      expect(emptyResult.interfaceName).toBe("hp-wg0");
      expect(emptyResult.peers).toEqual([]);
    });

    it("rejects unsafe wgInterfaceName values", () => {
      expect(
        () => new LinuxSystemHostAdapter({ wgInterfaceName: "wg0; rm -rf /" }),
      ).toThrow(HostPolicyDeniedError);
      expect(
        () => new InMemoryHostSimulatorAdapter({ wgInterfaceName: "../wg0" }),
      ).toThrow(HostPolicyDeniedError);
    });
  });

  describe("InMemoryHostSimulatorAdapter.probeWireguardPeers", () => {
    it("defaults to available empty hp-wg0 result and supports setter override", async () => {
      const fixedNow = new Date("2026-12-19T10:00:00.000Z");
      const simulator = new InMemoryHostSimulatorAdapter({
        nowProvider: () => fixedNow,
      });

      expect(await simulator.probeWireguardPeers()).toEqual({
        available: true,
        interfaceName: "hp-wg0",
        sampledAt: "2026-12-19T10:00:00.000Z",
        peers: [],
      });

      const customProbe: WireguardPeersProbeResult = {
        available: true,
        interfaceName: "hp-wg0",
        sampledAt: "2026-12-19T10:05:00.000Z",
        peers: [
          {
            publicKey: VALID_PUB_KEY_1,
            endpoint: "203.0.113.20:51820",
            allowedIps: ["10.200.0.2/32"],
            latestHandshakeEpoch: 1_700_000_500,
            rxBytes: 1024,
            txBytes: 2048,
          },
        ],
      };
      simulator.setWireguardPeersProbe(customProbe);

      const readBack = await simulator.probeWireguardPeers();
      expect(readBack).toEqual(customProbe);

      simulator.setUnavailable(true);
      await expect(simulator.probeWireguardPeers()).rejects.toMatchObject({
        code: "HOST_AGENT_UNAVAILABLE",
      });
    });
  });

  describe("GET /v1/wireguard/peers signed IPC", () => {
    it("round-trips signed GET /v1/wireguard/peers over UDS and internal tunnel RPC and rejects unsigned requests", async () => {
      const dir = await makeTempDir();
      const socketPath = join(dir, "agent.sock");
      const fixedNow = new Date("2026-12-19T10:00:00.000Z");
      const simulator = new InMemoryHostSimulatorAdapter({
        nowProvider: () => fixedNow,
      });

      const server = new HostAgentIpcServer({
        adapter: simulator,
        keyring: TEST_KEYRING,
        runtimeBackend: "local-simulator",
        transportConfig: { transport: "uds", socketPath },
      });
      closers.push(() => server.stop());
      await server.start();

      const client = new SignedHostAgentIpcClient({
        signingKey: TEST_SIGNING_KEY,
        socketPath,
      });

      const initial = await client.probeWireguardPeers();
      expect(WireguardPeersProbeResultSchema.parse(initial)).toEqual({
        available: true,
        interfaceName: "hp-wg0",
        sampledAt: "2026-12-19T10:00:00.000Z",
        peers: [],
      });

      const configured: WireguardPeersProbeResult = {
        available: true,
        interfaceName: "hp-wg0",
        sampledAt: "2026-12-19T10:01:00.000Z",
        peers: [
          {
            publicKey: VALID_PUB_KEY_1,
            endpoint: "198.51.100.10:51820",
            allowedIps: ["10.200.0.2/32"],
            latestHandshakeEpoch: 1_700_000_200,
            rxBytes: 512,
            txBytes: 1024,
          },
        ],
      };
      simulator.setWireguardPeersProbe(configured);
      expect(await client.probeWireguardPeers()).toEqual(configured);

      // Unsigned request over UDS must be rejected with 401.
      const unsignedStatus = await new Promise<number>((resolveReq, rejectReq) => {
        const req = http.request(
          { socketPath, method: "GET", path: "/v1/wireguard/peers" },
          (res) => {
            res.resume();
            res.on("end", () => resolveReq(res.statusCode ?? 0));
          },
        );
        req.on("error", rejectReq);
        req.end();
      });
      expect(unsignedStatus).toBe(401);

      // Disabled adapter without probeWireguardPeers returns 422 NOT_SUPPORTED.
      const disabledSock = join(dir, "disabled.sock");
      const disabledServer = new HostAgentIpcServer({
        adapter: new Phase1DisabledHostAgent(),
        keyring: TEST_KEYRING,
        runtimeBackend: "disabled",
        transportConfig: { transport: "uds", socketPath: disabledSock },
      });
      closers.push(() => disabledServer.stop());
      await disabledServer.start();
      const disabledClient = new SignedHostAgentIpcClient({
        signingKey: TEST_SIGNING_KEY,
        socketPath: disabledSock,
      });
      await expect(disabledClient.probeWireguardPeers()).rejects.toMatchObject({
        name: "HostAgentIpcClientError",
        code: "NOT_SUPPORTED",
        statusCode: 422,
      } satisfies Partial<HostAgentIpcClientError>);

      // Ed25519 signed internal tunnel RPC round-trip.
      const cpKeys = generateEd25519IpcKeyPair("cp-ed25519-v1");
      const tunnelServer = new HostAgentIpcServer({
        adapter: simulator,
        keyring: { [cpKeys.keyId]: cpKeys.verificationKey },
        runtimeBackend: "local-simulator",
      });
      const signedHeaders = signIpcRequest({
        method: "GET",
        pathWithQuery: "/v1/wireguard/peers",
        body: null,
        key: cpKeys.signingKey,
      });
      const rpcRes = await tunnelServer.handleInternalRpc({
        method: "GET",
        pathWithQuery: "/v1/wireguard/peers",
        headers: signedHeaders,
        body: Buffer.alloc(0),
      });
      expect(rpcRes.statusCode).toBe(200);
      const parsedRpc = JSON.parse(rpcRes.body.toString("utf8")) as { data: unknown };
      expect(WireguardPeersProbeResultSchema.parse(parsedRpc.data)).toEqual(configured);
    });
  });
});
