import { describe, expect, it, vi } from "vitest";
import {
  HostPolicyDeniedError,
  buildWireguardInterfaceConfig,
  isClosedArgumentForm,
  parseWgDump,
  probeWireguardInterface,
  type ExecFileRunner,
} from "../src/index.js";

const VALID_PRIV_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const VALID_PUB_KEY_1 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";
const VALID_PUB_KEY_2 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=";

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
});
