import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  signIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKeyring,
  type WireguardReconcileIpcRequest,
} from "@hosting-panel/contracts";
import { Phase1DisabledHostAgent } from "@hosting-panel/host-agent-contracts";
import {
  DECOMMISSION_UNIT_NAME,
  HostAgentIpcClientError,
  HostAgentIpcServer,
  HostPolicyDeniedError,
  InMemoryHostSimulatorAdapter,
  LinuxSystemHostAdapter,
  SignedHostAgentIpcClient,
  WIREGUARD_SYNCCONF_PATH,
  buildWireguardInterfaceConfig,
  isClosedArgumentForm,
  parseWgDump,
  probeWireguardInterface,
  runAllowlistedBinary,
  type ExecFileRunner,
} from "../src/index.js";

const VALID_PRIV_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const VALID_PUB_KEY_1 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";
const VALID_PUB_KEY_2 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=";

const TEST_HMAC_SECRET = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const TEST_SIGNING_KEY: IpcSigningKey = {
  keyId: "ipc-wg-test-v1",
  algorithm: "hmac-sha256",
  secret: TEST_HMAC_SECRET,
};
const TEST_KEYRING: IpcVerificationKeyring = {
  "ipc-wg-test-v1": {
    keyId: "ipc-wg-test-v1",
    algorithm: "hmac-sha256",
    secret: TEST_HMAC_SECRET,
  },
};

function sendRawSocketHttpRequest(options: {
  readonly socketPath: string;
  readonly method: string;
  readonly pathWithQuery: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ readonly statusCode: number; readonly json: Record<string, unknown> }> {
  return new Promise((resolveReq, rejectReq) => {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(options.headers ?? {}),
    };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      headers["content-length"] = String(Buffer.byteLength(options.body, "utf8"));
    }

    const req = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.pathWithQuery,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | Uint8Array) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolveReq({
            statusCode: res.statusCode ?? 500,
            json: JSON.parse(text) as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", rejectReq);
    if (options.body !== undefined) {
      req.write(options.body, "utf8");
    }
    req.end();
  });
}

describe("WireGuard Mesh Helpers", () => {
  describe("buildWireguardInterfaceConfig", () => {
    it("builds valid WireGuard INI config with privateKey and peers", () => {
      const cfg = buildWireguardInterfaceConfig({
        interfaceName: "hp-wg0",
        addressCidr: "10.200.0.2/16",
        privateKey: VALID_PRIV_KEY,
        listenPort: 51820,
        peers: [
          {
            publicKey: VALID_PUB_KEY_1,
            endpoint: "203.0.113.10:51820",
            allowedIps: ["10.200.0.1/32", "10.200.1.0/24"],
            persistentKeepalive: 25,
          },
          {
            publicKey: VALID_PUB_KEY_2,
            endpoint: "[2001:db8::1]:51821",
            allowedIps: "10.200.0.3/32",
          },
        ],
      });

      expect(cfg).toContain("# Hosting Panel WireGuard mesh interface: hp-wg0\n");
      expect(cfg).toContain("[Interface]\nAddress = 10.200.0.2/16\nListenPort = 51820\n");
      expect(cfg).toContain(`PrivateKey = ${VALID_PRIV_KEY}\n`);
      expect(cfg).toContain(
        `[Peer]\nPublicKey = ${VALID_PUB_KEY_1}\nEndpoint = 203.0.113.10:51820\nAllowedIPs = 10.200.0.1/32, 10.200.1.0/24\nPersistentKeepalive = 25\n`,
      );
      expect(cfg).toContain(
        `[Peer]\nPublicKey = ${VALID_PUB_KEY_2}\nEndpoint = [2001:db8::1]:51821\nAllowedIPs = 10.200.0.3/32\n`,
      );
    });

    it("supports privateKeyPathPlaceholder and hostname endpoints", () => {
      const cfg = buildWireguardInterfaceConfig({
        interfaceName: "wg0",
        addressCidr: "10.210.0.5/24",
        privateKeyPathPlaceholder: "/etc/hosting-panel/wg.key",
        peers: [
          {
            publicKey: VALID_PUB_KEY_1,
            endpoint: "cp.mesh.example.com:51820",
            allowedIps: ["10.210.0.1/32"],
          },
        ],
      });

      expect(cfg).toContain("PrivateKey = /etc/hosting-panel/wg.key\n");
      expect(cfg).toContain("Endpoint = cp.mesh.example.com:51820\n");
      expect(cfg).not.toContain("ListenPort =");
      expect(cfg).not.toContain("PersistentKeepalive =");
    });

    it("rejects INI/newline injection and invalid keys, CIDRs, or endpoints", () => {
      const base = {
        interfaceName: "hp-wg0",
        addressCidr: "10.200.0.2/16",
        privateKey: VALID_PRIV_KEY,
        peers: [
          {
            publicKey: VALID_PUB_KEY_1,
            endpoint: "203.0.113.10:51820",
            allowedIps: ["10.200.0.1/32"],
          },
        ],
      };

      expect(() =>
        buildWireguardInterfaceConfig({ ...base, interfaceName: "wg0\nPostUp = id" }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({ ...base, addressCidr: "10.200.0.2/16\nPostUp = id" }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({ ...base, privateKey: `${VALID_PRIV_KEY}\nPostUp = id` }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({
          interfaceName: "wg0",
          addressCidr: "10.200.0.2/16",
          privateKeyPathPlaceholder: "/etc/wg.key\nPostUp = id",
          peers: [],
        }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({
          ...base,
          peers: [{ publicKey: "not-a-valid-wg-key", allowedIps: ["10.200.0.1/32"] }],
        }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({
          ...base,
          peers: [
            {
              publicKey: VALID_PUB_KEY_1,
              endpoint: "203.0.113.10:51820\n[Peer]\nPublicKey = evil",
              allowedIps: ["10.200.0.1/32"],
            },
          ],
        }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({
          ...base,
          peers: [
            {
              publicKey: VALID_PUB_KEY_1,
              endpoint: "203.0.113.10:99999",
              allowedIps: ["10.200.0.1/32"],
            },
          ],
        }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({
          ...base,
          peers: [
            {
              publicKey: VALID_PUB_KEY_1,
              allowedIps: ["10.200.0.1/32\nPostUp = sh"],
            },
          ],
        }),
      ).toThrow(HostPolicyDeniedError);

      expect(() =>
        buildWireguardInterfaceConfig({
          ...base,
          peers: [
            {
              publicKey: VALID_PUB_KEY_1,
              allowedIps: [],
            },
          ],
        }),
      ).toThrow(HostPolicyDeniedError);
    });
  });

  describe("parseWgDump", () => {
    it("parses `wg show <iface> dump` output into structured peer status without exposing keys", () => {
      const stdout = [
        `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff`,
        `${VALID_PUB_KEY_2}\t(none)\t203.0.113.10:51820\t10.200.0.1/32,10.200.2.0/24\t1700000123\t4096\t8192\t25`,
        `${VALID_PUB_KEY_1}\tsecret-psk-should-never-appear\t(none)\t(none)\t0\t0\t0\toff`,
      ].join("\n");

      const peers = parseWgDump(stdout);
      expect(peers).toEqual([
        {
          publicKey: VALID_PUB_KEY_2,
          endpoint: "203.0.113.10:51820",
          allowedIps: ["10.200.0.1/32", "10.200.2.0/24"],
          latestHandshakeEpoch: 1700000123,
          rxBytes: 4096,
          txBytes: 8192,
        },
        {
          publicKey: VALID_PUB_KEY_1,
          endpoint: null,
          allowedIps: [],
          latestHandshakeEpoch: 0,
          rxBytes: 0,
          txBytes: 0,
        },
      ]);
      expect(JSON.stringify(peers)).not.toContain("secret-psk-should-never-appear");
      expect(JSON.stringify(peers)).not.toContain(VALID_PRIV_KEY);
    });

    it("returns empty array for empty or interface-only dump output", () => {
      expect(parseWgDump("")).toEqual([]);
      expect(parseWgDump(`${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff\n`)).toEqual([]);
    });
  });

  describe("probeWireguardInterface", () => {
    it("rejects invalid interface names before running /usr/bin/wg", async () => {
      const spyRunner = vi.fn<ExecFileRunner>();
      for (const bad of ["", "wg0;id", "../wg0", "wg0\nshow", "wg0 dump", "interface_name_too_long"]) {
        await expect(probeWireguardInterface(bad, spyRunner)).rejects.toThrow(HostPolicyDeniedError);
      }
      expect(spyRunner).not.toHaveBeenCalled();

      expect(isClosedArgumentForm("/usr/bin/wg", ["show", "hp-wg0", "dump"])).toBe(true);
      expect(isClosedArgumentForm("/usr/bin/wg", ["show", "hp-wg0", "dump", "--extra"])).toBe(false);
      expect(isClosedArgumentForm("/usr/bin/wg", ["set", "hp-wg0", "listen-port", "51820"])).toBe(false);
      expect(isClosedArgumentForm("/usr/bin/wg", ["show", "../bad", "dump"])).toBe(false);
    });

    it("returns { available: false, peers: [] } gracefully when wg or interface is absent", async () => {
      const missingBinaryRunner: ExecFileRunner = async () => {
        const err = new Error("spawn /usr/bin/wg ENOENT") as Error & { code: string };
        err.code = "ENOENT";
        throw err;
      };
      await expect(probeWireguardInterface("hp-wg0", missingBinaryRunner)).resolves.toEqual({
        available: false,
        peers: [],
      });

      const missingInterfaceRunner: ExecFileRunner = async () => {
        throw new Error("Unable to access interface: No such device");
      };
      await expect(probeWireguardInterface("hp-wg0", missingInterfaceRunner)).resolves.toEqual({
        available: false,
        peers: [],
      });
    });

    it("invokes /usr/bin/wg with closed args ['show', iface, 'dump'] and returns parsed peers", async () => {
      const calls: Array<{ binary: string; args: readonly string[] }> = [];
      const mockRunner: ExecFileRunner = async (binary, args) => {
        calls.push({ binary, args });
        return {
          stdout: [
            `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff`,
            `${VALID_PUB_KEY_2}\t(none)\t198.51.100.5:51820\t10.200.0.1/32\t1700000500\t128\t256\t25`,
          ].join("\n"),
          stderr: "",
        };
      };

      const res = await probeWireguardInterface("hp-wg0", mockRunner);
      expect(calls).toEqual([{ binary: "/usr/bin/wg", args: ["show", "hp-wg0", "dump"] }]);
      expect(res).toEqual({
        available: true,
        peers: [
          {
            publicKey: VALID_PUB_KEY_2,
            endpoint: "198.51.100.5:51820",
            allowedIps: ["10.200.0.1/32"],
            latestHandshakeEpoch: 1700000500,
            rxBytes: 128,
            txBytes: 256,
          },
        ],
      });
    });
  });

  describe("Wave 2B: MTU, syncconf mode, NAT-safe roaming, and closed wg syncconf args", () => {
    it("exports WIREGUARD_SYNCCONF_PATH and renders optional MTU in wg-quick mode", () => {
      expect(WIREGUARD_SYNCCONF_PATH).toBe("/run/hosting-panel/hp-wg0.syncconf");

      const cfg = buildWireguardInterfaceConfig({
        interfaceName: "hp-wg0",
        addressCidr: "10.200.0.2/16",
        privateKey: VALID_PRIV_KEY,
        listenPort: 51820,
        mtu: 1380,
        peers: [
          {
            publicKey: VALID_PUB_KEY_1,
            endpoint: "203.0.113.10:51820",
            allowedIps: ["10.200.0.1/32"],
            persistentKeepalive: 25,
          },
        ],
      });

      expect(cfg).toContain("[Interface]\nAddress = 10.200.0.2/16\nMTU = 1380\nListenPort = 51820\n");
      expect(cfg).toContain(`PrivateKey = ${VALID_PRIV_KEY}\n`);

      // Boundary MTUs 1280 and 1500 succeed
      expect(
        buildWireguardInterfaceConfig({
          interfaceName: "hp-wg0",
          addressCidr: "10.200.0.2/16",
          privateKey: VALID_PRIV_KEY,
          mtu: 1280,
          peers: [],
        }),
      ).toContain("MTU = 1280\n");
      expect(
        buildWireguardInterfaceConfig({
          interfaceName: "hp-wg0",
          addressCidr: "10.200.0.2/16",
          privateKey: VALID_PRIV_KEY,
          mtu: 1500,
          peers: [],
        }),
      ).toContain("MTU = 1500\n");
    });

    it("rejects out-of-range or non-integer MTU and invalid mode with HostPolicyDeniedError", () => {
      const base = {
        interfaceName: "hp-wg0",
        addressCidr: "10.200.0.2/16",
        privateKey: VALID_PRIV_KEY,
        peers: [],
      };

      for (const badMtu of [0, 1279, 1501, 9000, 1420.5, Number.NaN, -1420]) {
        expect(() => buildWireguardInterfaceConfig({ ...base, mtu: badMtu })).toThrow(
          HostPolicyDeniedError,
        );
      }

      expect(() =>
        buildWireguardInterfaceConfig({
          ...base,
          mode: "setconf" as "syncconf",
        }),
      ).toThrow(HostPolicyDeniedError);
    });

    it("strips Address and MTU in syncconf mode and omits Endpoint for NAT-safe roaming peers (null or undefined)", () => {
      const cfg = buildWireguardInterfaceConfig({
        interfaceName: "hp-wg0",
        addressCidr: "10.200.0.1/16",
        privateKey: VALID_PRIV_KEY,
        listenPort: 51820,
        mtu: 1420,
        mode: "syncconf",
        peers: [
          {
            publicKey: VALID_PUB_KEY_1,
            endpoint: "203.0.113.10:51820",
            allowedIps: ["10.200.0.2/32"],
            persistentKeepalive: 25,
          },
          {
            publicKey: VALID_PUB_KEY_2,
            endpoint: null,
            allowedIps: ["10.200.0.3/32"],
            persistentKeepalive: null,
          },
        ],
      });

      expect(cfg).not.toContain("Address =");
      expect(cfg).not.toContain("MTU =");
      expect(cfg).toContain("[Interface]\nListenPort = 51820\n");
      expect(cfg).toContain(`PrivateKey = ${VALID_PRIV_KEY}\n`);
      expect(cfg).toContain(
        `[Peer]\nPublicKey = ${VALID_PUB_KEY_1}\nEndpoint = 203.0.113.10:51820\nAllowedIPs = 10.200.0.2/32\nPersistentKeepalive = 25\n`,
      );
      expect(cfg).toContain(`[Peer]\nPublicKey = ${VALID_PUB_KEY_2}\nAllowedIPs = 10.200.0.3/32\n`);
      expect(cfg.split("Endpoint =").length - 1).toBe(1);
    });

    it("enforces closed argument forms for /usr/bin/wg syncconf while rejecting traversal, other dirs, and wg set", async () => {
      expect(
        isClosedArgumentForm("/usr/bin/wg", [
          "syncconf",
          "hp-wg0",
          "/run/hosting-panel/hp-wg0.syncconf",
        ]),
      ).toBe(true);
      expect(isClosedArgumentForm("/usr/bin/wg", ["show", "hp-wg0", "dump"])).toBe(true);

      const rejected: string[][] = [
        ["set", "hp-wg0", "listen-port", "51820"],
        ["setconf", "hp-wg0", "/run/hosting-panel/hp-wg0.syncconf"],
        ["syncconf", "hp-wg0", "/run/hosting-panel/other.syncconf"],
        ["syncconf", "hp-wg0", "/run/hosting-panel/../etc/passwd"],
        ["syncconf", "hp-wg0", "/run/hosting-panel/../hp-wg0.syncconf"],
        ["syncconf", "../hp-wg0", "/run/hosting-panel/../hp-wg0.syncconf"],
        ["syncconf", "hp-wg0", "/tmp/hp-wg0.syncconf"],
        ["syncconf", "hp-wg0", "/etc/wireguard/hp-wg0.conf"],
        ["syncconf", "hp-wg0", "/run/hosting-panel/hp-wg0.syncconf", "--extra"],
        ["syncconf", "hp-wg0"],
      ];

      for (const args of rejected) {
        expect(isClosedArgumentForm("/usr/bin/wg", args), args.join(" ")).toBe(false);
        await expect(runAllowlistedBinary("/usr/bin/wg", args)).rejects.toThrow(
          HostPolicyDeniedError,
        );
      }
    });
  });

  describe("Wave 2B: LinuxSystemHostAdapter WireGuard reconcile & worker decommission", () => {
    const tempDirs: string[] = [];
    const activeServers: HostAgentIpcServer[] = [];

    async function makeTempDir(): Promise<string> {
      const dir = await mkdtemp(join(os.tmpdir(), "hp-wg-"));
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

    const sampleReconcileRequest: WireguardReconcileIpcRequest = {
      interfaceName: "hp-wg0",
      addressCidr: "10.200.0.1/16",
      listenPort: 51820,
      mtu: 1420,
      peers: [
        {
          publicKey: VALID_PUB_KEY_1,
          allowedIps: ["10.200.0.2/32"],
          endpoint: "203.0.113.10:51820",
          persistentKeepalive: 25,
        },
        {
          publicKey: VALID_PUB_KEY_2,
          allowedIps: ["10.200.0.3/32"],
          endpoint: null,
          persistentKeepalive: null,
        },
      ],
    };

    it("reconcileWireguardMesh writes 0600 syncconf, invokes wg syncconf, cleans up file, and reports activePeerCount", async () => {
      const dir = await makeTempDir();
      const keyPath = join(dir, "wg.key");
      const runtimeDir = join(dir, "run");
      await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

      let seenMode: number | null = null;
      let seenContent = "";
      let showCalls = 0;
      const calls: Array<{ binary: string; args: readonly string[] }> = [];

      const runner: ExecFileRunner = async (binary, args) => {
        calls.push({ binary, args: [...args] });
        if (args[0] === "show") {
          showCalls += 1;
          if (showCalls === 1) {
            return { stdout: `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff\n`, stderr: "" };
          }
          return {
            stdout: [
              `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff`,
              `${VALID_PUB_KEY_1}\t(none)\t203.0.113.10:51820\t10.200.0.2/32\t1700000123\t100\t200\t25`,
              `${VALID_PUB_KEY_2}\t(none)\t(none)\t10.200.0.3/32\t0\t0\t0\toff`,
            ].join("\n"),
            stderr: "",
          };
        }
        if (args[0] === "syncconf") {
          const confPath = args[2]!;
          seenMode = lstatSync(confPath).mode & 0o777;
          seenContent = readFileSync(confPath, "utf8");
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected command: ${binary} ${args.join(" ")}`);
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: keyPath,
        wgRuntimeDir: runtimeDir,
      });

      const result = await adapter.reconcileWireguardMesh(sampleReconcileRequest);
      expect(result).toEqual({
        interfaceName: "hp-wg0",
        applied: true,
        peerCount: 2,
        activePeerCount: 1,
        status: "applied",
        message:
          "Applied WireGuard peer and ListenPort config live via wg syncconf (interface Address and MTU changes require wg-quick@hp-wg0 reload).",
      });

      expect(seenMode).toBe(0o600);
      expect(seenContent).not.toContain("Address =");
      expect(seenContent).not.toContain("MTU =");
      expect(seenContent).toContain(`PrivateKey = ${VALID_PRIV_KEY}\n`);
      expect(seenContent).toContain("ListenPort = 51820\n");
      expect(seenContent).toContain("Endpoint = 203.0.113.10:51820\n");
      expect(seenContent).toContain(
        `[Peer]\nPublicKey = ${VALID_PUB_KEY_2}\nAllowedIPs = 10.200.0.3/32\n`,
      );
      expect(existsSync(join(runtimeDir, "hp-wg0.syncconf"))).toBe(false);
      expect(calls).toEqual([
        { binary: "/usr/bin/wg", args: ["show", "hp-wg0", "dump"] },
        { binary: "/usr/bin/wg", args: ["syncconf", "hp-wg0", join(runtimeDir, "hp-wg0.syncconf")] },
        { binary: "/usr/bin/wg", args: ["show", "hp-wg0", "dump"] },
      ]);
    });

    it("reconcileWireguardMesh skips gracefully when private key is missing (ENOENT)", async () => {
      const dir = await makeTempDir();
      const calls: Array<{ binary: string; args: readonly string[] }> = [];
      const runner: ExecFileRunner = async (binary, args) => {
        calls.push({ binary, args: [...args] });
        return { stdout: `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff\n`, stderr: "" };
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: join(dir, "missing-wg.key"),
        wgRuntimeDir: join(dir, "run"),
      });

      const result = await adapter.reconcileWireguardMesh(sampleReconcileRequest);
      expect(result).toEqual({
        interfaceName: "hp-wg0",
        applied: false,
        peerCount: 2,
        activePeerCount: 0,
        status: "skipped_no_wg",
        message: "WireGuard private key is not present on this host.",
      });
      expect(calls.some((c) => c.args[0] === "syncconf")).toBe(false);
    });

    it("reconcileWireguardMesh skips gracefully when WireGuard interface is down", async () => {
      const dir = await makeTempDir();
      const keyPath = join(dir, "wg.key");
      await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

      const calls: Array<{ binary: string; args: readonly string[] }> = [];
      const runner: ExecFileRunner = async (binary, args) => {
        calls.push({ binary, args: [...args] });
        throw new Error("Unable to access interface: No such device");
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: keyPath,
        wgRuntimeDir: join(dir, "run"),
      });

      const result = await adapter.reconcileWireguardMesh(sampleReconcileRequest);
      expect(result).toEqual({
        interfaceName: "hp-wg0",
        applied: false,
        peerCount: 2,
        activePeerCount: 0,
        status: "skipped_no_wg",
        message: "WireGuard interface hp-wg0 is not active on this host.",
      });
      expect(calls.some((c) => c.args[0] === "syncconf")).toBe(false);
    });

    it("reconcileWireguardMesh cleans up temp syncconf file and never leaks private key on wg failure", async () => {
      const dir = await makeTempDir();
      const keyPath = join(dir, "wg.key");
      const runtimeDir = join(dir, "run");
      await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

      const runner: ExecFileRunner = async (_binary, args) => {
        if (args[0] === "show") {
          return { stdout: `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff\n`, stderr: "" };
        }
        const err = Object.assign(
          new Error(`Command failed near PrivateKey = ${VALID_PRIV_KEY} in ${args[2]}`),
          { stderr: `Line error: ${VALID_PRIV_KEY} at ${dir}` },
        );
        throw err;
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: keyPath,
        wgRuntimeDir: runtimeDir,
      });

      const result = await adapter.reconcileWireguardMesh(sampleReconcileRequest);
      expect(result.applied).toBe(false);
      expect(result.status).toBe("failed");
      expect(result.peerCount).toBe(2);
      expect(result.activePeerCount).toBe(0);
      expect(result.message).toBeTruthy();
      expect(JSON.stringify(result)).not.toContain(VALID_PRIV_KEY);
      expect(JSON.stringify(result)).not.toContain(dir);
      expect(existsSync(join(runtimeDir, "hp-wg0.syncconf"))).toBe(false);
    });

    it("reconcileWireguardMesh reports CAP_NET_ADMIN error safely without leaking key", async () => {
      const dir = await makeTempDir();
      const keyPath = join(dir, "wg.key");
      const runtimeDir = join(dir, "run");
      await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

      const runner: ExecFileRunner = async (_binary, args) => {
        if (args[0] === "show") {
          return { stdout: `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff\n`, stderr: "" };
        }
        throw Object.assign(new Error(`Operation not permitted ${VALID_PRIV_KEY}`), {
          code: "EPERM",
          stderr: `Unable to modify interface: Operation not permitted (${VALID_PRIV_KEY})`,
        });
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: keyPath,
        wgRuntimeDir: runtimeDir,
      });

      const result = await adapter.reconcileWireguardMesh(sampleReconcileRequest);
      expect(result.status).toBe("failed");
      expect(result.message).toContain("CAP_NET_ADMIN");
      expect(JSON.stringify(result)).not.toContain(VALID_PRIV_KEY);
      expect(existsSync(join(runtimeDir, "hp-wg0.syncconf"))).toBe(false);
    });

    it("reconcileWireguardMesh rejects INI injection in peer endpoint with HostPolicyDeniedError before invoking wg syncconf", async () => {
      const dir = await makeTempDir();
      const keyPath = join(dir, "wg.key");
      const runtimeDir = join(dir, "run");
      await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

      const calls: Array<{ binary: string; args: readonly string[] }> = [];
      const runner: ExecFileRunner = async (binary, args) => {
        calls.push({ binary, args: [...args] });
        return { stdout: `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff\n`, stderr: "" };
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: keyPath,
        wgRuntimeDir: runtimeDir,
      });

      await expect(
        adapter.reconcileWireguardMesh({
          ...sampleReconcileRequest,
          peers: [
            {
              publicKey: VALID_PUB_KEY_1,
              allowedIps: ["10.200.0.2/32"],
              endpoint: "203.0.113.10:51820\nPostUp = id",
            },
          ],
        }),
      ).rejects.toThrow(HostPolicyDeniedError);
      expect(calls.some((c) => c.args[0] === "syncconf")).toBe(false);
      expect(existsSync(join(runtimeDir, "hp-wg0.syncconf"))).toBe(false);
    });

    it("serializes concurrent reconcileWireguardMesh calls per interface without EEXIST/ENOENT races", async () => {
      const dir = await makeTempDir();
      const keyPath = join(dir, "wg.key");
      const runtimeDir = join(dir, "run");
      await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

      let inFlightSyncconf = 0;
      let maxObservedInFlight = 0;
      const seenListenPorts: number[] = [];

      const runner: ExecFileRunner = async (_binary, args) => {
        if (args[0] === "show") {
          return {
            stdout: [
              `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff`,
              `${VALID_PUB_KEY_1}\t(none)\t203.0.113.10:51820\t10.200.0.2/32\t1700000123\t10\t20\t25`,
            ].join("\n"),
            stderr: "",
          };
        }
        if (args[0] === "syncconf") {
          inFlightSyncconf += 1;
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlightSyncconf);
          const confPath = args[2]!;
          expect(existsSync(confPath)).toBe(true);
          const contentBeforeDelay = readFileSync(confPath, "utf8");
          await new Promise((resolve) => setTimeout(resolve, 25));
          // File must remain intact and unchanged while this syncconf runs
          expect(existsSync(confPath)).toBe(true);
          expect(readFileSync(confPath, "utf8")).toBe(contentBeforeDelay);
          const portMatch = contentBeforeDelay.match(/ListenPort = (\d+)/);
          seenListenPorts.push(Number(portMatch?.[1] ?? 0));
          inFlightSyncconf -= 1;
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: keyPath,
        wgRuntimeDir: runtimeDir,
      });

      const results = await Promise.all([
        adapter.reconcileWireguardMesh({ ...sampleReconcileRequest, listenPort: 51820 }),
        adapter.reconcileWireguardMesh({ ...sampleReconcileRequest, listenPort: 51821 }),
        adapter.reconcileWireguardMesh({ ...sampleReconcileRequest, listenPort: 51822 }),
      ]);

      expect(maxObservedInFlight).toBe(1);
      expect(seenListenPorts).toEqual([51820, 51821, 51822]);
      for (const res of results) {
        expect(res.applied).toBe(true);
        expect(res.status).toBe("applied");
        expect(res.activePeerCount).toBe(1);
      }
      expect(existsSync(join(runtimeDir, "hp-wg0.syncconf"))).toBe(false);
    });

    it("decommissionWorkerNode refuses Control Plane host without worker-mode marker (or when marker is a directory)", async () => {
      const dir = await makeTempDir();
      const unitPath = join(dir, "hp-worker-decommission.path");
      const triggerPath = join(dir, "host-jobs", "hp-worker-decommission");
      await writeFile(unitPath, "[Path]\n", "utf8");

      const adapter = new LinuxSystemHostAdapter({
        workerModeMarkerPath: join(dir, "worker-mode"),
        decommissionUnitPath: unitPath,
        decommissionTriggerPath: triggerPath,
      });

      await expect(
        adapter.decommissionWorkerNode({ hostId: "node_cp_01", reason: "accidental" }),
      ).rejects.toThrow(HostPolicyDeniedError);
      await expect(
        adapter.decommissionWorkerNode({ hostId: "node_cp_01" }),
      ).rejects.toThrow("Refusing worker decommission on a non-worker (Control Plane) host");

      // A directory at worker-mode must also fail closed
      await mkdir(join(dir, "worker-mode"));
      await expect(
        adapter.decommissionWorkerNode({ hostId: "node_cp_01" }),
      ).rejects.toThrow(HostPolicyDeniedError);
      expect(existsSync(triggerPath)).toBe(false);
    });

    const decommissionSystemctlOut = (opts: {
      readonly pathLoad?: string;
      readonly pathActive?: string;
      readonly serviceLoad?: string;
    } = {}): string =>
      [
        `Id=${DECOMMISSION_UNIT_NAME}.service`,
        `LoadState=${opts.serviceLoad ?? "loaded"}`,
        "ActiveState=inactive",
        "Result=success",
        "ExecMainStartTimestamp=",
        "ExecMainExitTimestamp=",
        "ExecMainStatus=0",
        "",
        `Id=${DECOMMISSION_UNIT_NAME}.path`,
        `LoadState=${opts.pathLoad ?? "loaded"}`,
        `ActiveState=${opts.pathActive ?? "active"}`,
        "Result=success",
        "ExecMainStartTimestamp=",
        "ExecMainExitTimestamp=",
        "ExecMainStatus=0",
      ].join("\n") + "\n";

    it("decommissionWorkerNode returns accepted: false when decommission unit file is missing or path unit is inactive (R198 2.4)", async () => {
      const dir = await makeTempDir();
      const markerPath = join(dir, "worker-mode");
      const unitPath = join(dir, "hp-worker-decommission.path");
      const triggerPath = join(dir, "host-jobs", "hp-worker-decommission");
      await writeFile(markerPath, "roles=worker\n", "utf8");

      // 1. Unit file missing on disk -> accepted: false and cleans any stale trigger
      await mkdir(dirname(triggerPath), { recursive: true });
      await writeFile(triggerPath, "", { mode: 0o600 });
      const missingUnitAdapter = new LinuxSystemHostAdapter({
        workerModeMarkerPath: markerPath,
        decommissionUnitPath: join(dir, "missing-hp-worker-decommission.path"),
        decommissionTriggerPath: triggerPath,
      });

      expect(await missingUnitAdapter.decommissionWorkerNode({ hostId: "node_worker_01" })).toEqual({
        hostId: "node_worker_01",
        accepted: false,
        scheduledUnitsStopped: [],
        message:
          "hp-worker-decommission.path is not active on this host; run the manual cleanup command.",
      });
      expect(existsSync(triggerPath)).toBe(false);

      // 2. Unit file exists, but systemctl show reports ActiveState=inactive -> accepted: false & stale trigger removed
      await writeFile(unitPath, "[Path]\n", "utf8");
      await writeFile(triggerPath, "", { mode: 0o600 });
      const calls: Array<{ binary: string; args: readonly string[] }> = [];
      const inactiveAdapter = new LinuxSystemHostAdapter({
        execFileRunner: async (binary, args) => {
          calls.push({ binary, args: [...args] });
          expect(isClosedArgumentForm(binary, args)).toBe(true);
          return { stdout: decommissionSystemctlOut({ pathActive: "inactive" }), stderr: "" };
        },
        workerModeMarkerPath: markerPath,
        decommissionUnitPath: unitPath,
        decommissionTriggerPath: triggerPath,
      });

      expect(await inactiveAdapter.decommissionWorkerNode({ hostId: "node_worker_01" })).toEqual({
        hostId: "node_worker_01",
        accepted: false,
        scheduledUnitsStopped: [],
        message:
          "hp-worker-decommission.path is not active on this host; run the manual cleanup command.",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.binary).toBe("/usr/bin/systemctl");
      expect(calls[0]!.args).toContain("hp-worker-decommission.path");
      expect(existsSync(triggerPath)).toBe(false);

      // 3. systemctl show reports LoadState=not-found -> accepted: false, no trigger written
      const notFoundAdapter = new LinuxSystemHostAdapter({
        execFileRunner: async () => ({
          stdout: decommissionSystemctlOut({ pathLoad: "not-found", pathActive: "inactive" }),
          stderr: "",
        }),
        workerModeMarkerPath: markerPath,
        decommissionUnitPath: unitPath,
        decommissionTriggerPath: triggerPath,
      });

      expect(await notFoundAdapter.decommissionWorkerNode({ hostId: "node_worker_01" })).toMatchObject({
        hostId: "node_worker_01",
        accepted: false,
        scheduledUnitsStopped: [],
      });
      expect(existsSync(triggerPath)).toBe(false);
    });

    it("decommissionWorkerNode verifies active path unit and atomically writes an empty 0600 trigger file per ADR-0028", async () => {
      const dir = await makeTempDir();
      const markerPath = join(dir, "worker-mode");
      const unitPath = join(dir, "hp-worker-decommission.path");
      const triggerPath = join(dir, "host-jobs", "hp-worker-decommission");
      await writeFile(markerPath, "roles=worker\n", "utf8");
      await writeFile(unitPath, "[Path]\n", "utf8");

      const calls: Array<{ binary: string; args: readonly string[] }> = [];
      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: async (binary, args) => {
          calls.push({ binary, args: [...args] });
          expect(isClosedArgumentForm(binary, args)).toBe(true);
          return { stdout: decommissionSystemctlOut(), stderr: "" };
        },
        workerModeMarkerPath: markerPath,
        decommissionUnitPath: unitPath,
        decommissionTriggerPath: triggerPath,
      });

      const result = await adapter.decommissionWorkerNode({
        hostId: "node_worker_02",
        reason: "decommission requested by operator",
      });
      expect(result).toEqual({
        hostId: "node_worker_02",
        accepted: true,
        scheduledUnitsStopped: [
          "hp-docker-executor.service",
          "hp-host-agent.service",
          "wg-quick@hp-wg0.service",
        ],
        message: "Scheduled asynchronous worker decommission.",
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]!.binary).toBe("/usr/bin/systemctl");
      expect(calls[0]!.args).toContain("hp-worker-decommission.service");
      expect(calls[0]!.args).toContain("hp-worker-decommission.path");

      const st = await stat(triggerPath);
      expect(st.isFile()).toBe(true);
      expect(st.size).toBe(0);
      expect(st.mode & 0o777).toBe(0o600);
      expect(await readFile(triggerPath, "utf8")).toBe("");
      // Verify no leftover temp files remain after atomic rename
      expect(await readdir(dirname(triggerPath))).toEqual(["hp-worker-decommission"]);
    });

    it("round-trips POST /v1/wireguard/reconcile and POST /v1/worker/decommission across signed IPC client and server", async () => {
      const dir = await makeTempDir();
      const socketPath = join(dir, "host-agent.sock");
      const simulator = new InMemoryHostSimulatorAdapter();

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

      // 1. WireGuard reconcile round-trip
      const wgRes = await client.reconcileWireguardMesh(sampleReconcileRequest);
      expect(wgRes).toEqual({
        interfaceName: "hp-wg0",
        applied: true,
        peerCount: 2,
        activePeerCount: 2,
        status: "applied",
        message: null,
      });
      expect(simulator.getLastWireguardReconcileRequest()).toEqual(sampleReconcileRequest);

      // 2. Worker decommission accepted round-trip
      const decommRes = await client.decommissionWorkerNode({
        hostId: "node_worker_99",
        reason: "cluster scale down",
      });
      expect(decommRes).toEqual({
        hostId: "node_worker_99",
        accepted: true,
        scheduledUnitsStopped: [
          "hp-docker-executor.service",
          "hp-host-agent.service",
          "wg-quick@hp-wg0.service",
        ],
        message: "Scheduled asynchronous worker decommission.",
      });
      expect(simulator.getLastDecommissionRequest()).toEqual({
        hostId: "node_worker_99",
        reason: "cluster scale down",
      });

      // 3. Simulated unsupported & refused behaviors
      simulator.setDecommissionBehavior("unsupported");
      const unsupportedRes = await client.decommissionWorkerNode({ hostId: "node_worker_99" });
      expect(unsupportedRes.accepted).toBe(false);
      expect(unsupportedRes.scheduledUnitsStopped).toEqual([]);

      simulator.setDecommissionBehavior("refuse");
      await expect(client.decommissionWorkerNode({ hostId: "node_cp_01" })).rejects.toMatchObject({
        code: "HOST_POLICY_DENIED",
        statusCode: 403,
      });

      // 4. Unsigned requests are refused with 401
      const unsignedWg = await sendRawSocketHttpRequest({
        socketPath,
        method: "POST",
        pathWithQuery: "/v1/wireguard/reconcile",
        body: JSON.stringify(sampleReconcileRequest),
      });
      expect(unsignedWg.statusCode).toBe(401);

      const unsignedDecomm = await sendRawSocketHttpRequest({
        socketPath,
        method: "POST",
        pathWithQuery: "/v1/worker/decommission",
        body: JSON.stringify({ hostId: "node_worker_99" }),
      });
      expect(unsignedDecomm.statusCode).toBe(401);

      // 5. Invalid/extra fields are refused by closedInput with 403 HOST_POLICY_DENIED
      const badBody = JSON.stringify({
        ...sampleReconcileRequest,
        interfaceName: "wg99",
      });
      const badWgRes = await sendRawSocketHttpRequest({
        socketPath,
        method: "POST",
        pathWithQuery: "/v1/wireguard/reconcile",
        headers: signIpcRequest({
          method: "POST",
          pathWithQuery: "/v1/wireguard/reconcile",
          body: badBody,
          key: TEST_SIGNING_KEY,
        }),
        body: badBody,
      });
      expect(badWgRes.statusCode).toBe(403);
      expect((badWgRes.json.error as { code: string }).code).toBe("HOST_POLICY_DENIED");

      const extraDecommBody = JSON.stringify({ hostId: "node_1", extraField: true });
      const badDecommRes = await sendRawSocketHttpRequest({
        socketPath,
        method: "POST",
        pathWithQuery: "/v1/worker/decommission",
        headers: signIpcRequest({
          method: "POST",
          pathWithQuery: "/v1/worker/decommission",
          body: extraDecommBody,
          key: TEST_SIGNING_KEY,
        }),
        body: extraDecommBody,
      });
      expect(badDecommRes.statusCode).toBe(403);
      expect((badDecommRes.json.error as { code: string }).code).toBe("HOST_POLICY_DENIED");
    });

    it("returns 501 NOT_SUPPORTED on both new IPC routes when adapter does not implement them", async () => {
      const dir = await makeTempDir();
      const socketPath = join(dir, "disabled-agent.sock");
      const disabledAdapter = new Phase1DisabledHostAgent();

      const server = new HostAgentIpcServer({
        adapter: disabledAdapter,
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

      await expect(client.reconcileWireguardMesh(sampleReconcileRequest)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof HostAgentIpcClientError &&
          err.code === "NOT_SUPPORTED" &&
          err.statusCode === 501,
      );

      await expect(client.decommissionWorkerNode({ hostId: "node_1" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof HostAgentIpcClientError &&
          err.code === "NOT_SUPPORTED" &&
          err.statusCode === 501,
      );
    });

    it("round-trips LinuxSystemHostAdapter decommission guard (403 on Control Plane) and reconcile over signed UDS IPC", async () => {
      const dir = await makeTempDir();
      const socketPath = join(dir, "linux-agent.sock");
      const keyPath = join(dir, "wg.key");
      const runtimeDir = join(dir, "run");
      await writeFile(keyPath, `${VALID_PRIV_KEY}\n`, { mode: 0o600 });

      const runner: ExecFileRunner = async (_binary, args) => {
        if (args[0] === "show") {
          return {
            stdout: [
              `${VALID_PRIV_KEY}\t${VALID_PUB_KEY_1}\t51820\toff`,
              `${VALID_PUB_KEY_1}\t(none)\t203.0.113.10:51820\t10.200.0.2/32\t1700000123\t10\t20\t25`,
            ].join("\n"),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      };

      const adapter = new LinuxSystemHostAdapter({
        execFileRunner: runner,
        wgPrivateKeyPath: keyPath,
        wgRuntimeDir: runtimeDir,
        workerModeMarkerPath: join(dir, "missing-worker-mode"),
        decommissionUnitPath: join(dir, "missing-unit.path"),
        decommissionTriggerPath: join(dir, "host-jobs", "hp-worker-decommission"),
      });

      const server = new HostAgentIpcServer({
        adapter,
        keyring: TEST_KEYRING,
        runtimeBackend: "linux-systemd",
        transportConfig: { transport: "uds", socketPath },
      });
      activeServers.push(server);
      await server.start();

      const client = new SignedHostAgentIpcClient({
        signingKey: TEST_SIGNING_KEY,
        socketPath,
      });

      const wgRes = await client.reconcileWireguardMesh(sampleReconcileRequest);
      expect(wgRes).toEqual({
        interfaceName: "hp-wg0",
        applied: true,
        peerCount: 2,
        activePeerCount: 1,
        status: "applied",
        message:
          "Applied WireGuard peer and ListenPort config live via wg syncconf (interface Address and MTU changes require wg-quick@hp-wg0 reload).",
      });

      await expect(client.decommissionWorkerNode({ hostId: "node_cp_01" })).rejects.toMatchObject({
        code: "HOST_POLICY_DENIED",
        statusCode: 403,
      });
    });

    it("accepts 512-peer (> 64 KiB) payloads on POST /v1/wireguard/reconcile while keeping the 64 KiB cap on other routes", async () => {
      const dir = await makeTempDir();
      const socketPath = join(dir, "large-wg.sock");
      const simulator = new InMemoryHostSimulatorAdapter();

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

      // Build a valid 512-peer WireGuard reconcile payload (> 64 KiB, < 256 KiB)
      const peers512 = Array.from({ length: 512 }, (_, idx) => {
        const keyBytes = Buffer.alloc(32);
        keyBytes.writeUInt16BE(idx + 1, 0);
        const octet3 = Math.floor(idx / 250);
        const octet4 = (idx % 250) + 2;
        return {
          publicKey: keyBytes.toString("base64"),
          allowedIps: [`10.200.${octet3}.${octet4}/32`],
          endpoint: `203.0.113.${(idx % 250) + 1}:51820`,
          persistentKeepalive: 25,
        };
      });

      const largeWgRequest: WireguardReconcileIpcRequest = {
        interfaceName: "hp-wg0",
        addressCidr: "10.200.0.1/16",
        listenPort: 51820,
        mtu: 1420,
        peers: peers512,
      };
      const serializedBytes = Buffer.byteLength(JSON.stringify(largeWgRequest), "utf8");
      expect(serializedBytes).toBeGreaterThan(64 * 1024);
      expect(serializedBytes).toBeLessThan(256 * 1024);

      const largeRes = await client.reconcileWireguardMesh(largeWgRequest);
      expect(largeRes).toEqual({
        interfaceName: "hp-wg0",
        applied: true,
        peerCount: 512,
        activePeerCount: 512,
        status: "applied",
        message: null,
      });

      // Other routes MUST still enforce the 64 KiB body cap
      const oversizedOtherBody = JSON.stringify({
        hostId: "node_1",
        reason: "x".repeat(70 * 1024),
      });
      expect(Buffer.byteLength(oversizedOtherBody, "utf8")).toBeGreaterThan(64 * 1024);
      const oversizedRes = await sendRawSocketHttpRequest({
        socketPath,
        method: "POST",
        pathWithQuery: "/v1/worker/decommission",
        headers: signIpcRequest({
          method: "POST",
          pathWithQuery: "/v1/worker/decommission",
          body: oversizedOtherBody,
          key: TEST_SIGNING_KEY,
        }),
        body: oversizedOtherBody,
      });
      expect(oversizedRes.statusCode).toBe(400);
      expect((oversizedRes.json.error as { code: string }).code).toBe("VALIDATION_ERROR");

      // And /v1/wireguard/reconcile still enforces its 256 KiB ceiling
      const oversizedWgBody = JSON.stringify({
        ...sampleReconcileRequest,
        addressCidr: "x".repeat(260 * 1024),
      });
      const oversizedWgRes = await sendRawSocketHttpRequest({
        socketPath,
        method: "POST",
        pathWithQuery: "/v1/wireguard/reconcile",
        headers: signIpcRequest({
          method: "POST",
          pathWithQuery: "/v1/wireguard/reconcile",
          body: oversizedWgBody,
          key: TEST_SIGNING_KEY,
        }),
        body: oversizedWgBody,
      });
      expect(oversizedWgRes.statusCode).toBe(400);
      expect((oversizedWgRes.json.error as { code: string }).code).toBe("VALIDATION_ERROR");
    });
  });
});
