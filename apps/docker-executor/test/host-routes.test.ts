import { describe, expect, it } from "vitest";
import { createHostRouteReader, HOST_ROUTE_MIN_PREFIX, HOST_ROUTES_FILE, parseProcNetRoute } from "../src/host-routes.js";

/** What the kernel writes: tab-separated, the header ends in blanks, destination and mask are little-endian hex. */
const HEADER = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT                                                       ";
const line = (iface: string, destination: string, mask: string, flags = "0001") =>
  `${iface}\t${destination}\t00000000\t${flags}\t0\t0\t100\t${mask}\t0\t0\t0                                                                               `;
const table = (...rows: string[]) => [HEADER, ...rows].join("\n") + "\n";

// 192.168.0.0/16 is bytes C0 A8 00 00, written as the little-endian word 0000A8C0.
const LAN = line("eth0", "0000A8C0", "0000FFFF");
const DEFAULT = line("eth0", "00000000", "00000000", "0003");
const DOCKER = line("docker0", "000011AC", "0000FFFF"); // 172.17.0.0/16
const VPN = line("tun0", "000A10AC", "00FFFFFF"); // 172.16.10.0/24
const HOST = line("eth0", "0100A8C0", "FFFFFFFF"); // 192.168.0.1/32
// A VPN that takes all traffic splits the default route in two: 0.0.0.0/1 and 128.0.0.0/1.
const TUNNEL_LOW = line("tun0", "00000000", "00000080");
const TUNNEL_HIGH = line("tun0", "00000080", "00000080");
// 10.0.0.0/8, the shortest route still taken for a network of the host.
const WIDE = line("tun1", "0000000A", "000000FF");

describe("parseProcNetRoute", () => {
  it("reads the little-endian destination and mask of each route, and skips the header", () => {
    const { routes, malformed } = parseProcNetRoute(table(DEFAULT, LAN, DOCKER, VPN, HOST));
    expect(malformed).toBe(0);
    expect(routes).toEqual([
      { first: 0, last: 0xffff_ffff, prefix: 0 },
      { first: 0xc0a8_0000, last: 0xc0a8_ffff, prefix: 16 },
      { first: 0xac11_0000, last: 0xac11_ffff, prefix: 16 },
      { first: 0xac10_0a00, last: 0xac10_0aff, prefix: 24 },
      { first: 0xc0a8_0001, last: 0xc0a8_0001, prefix: 32 },
    ]);
  });

  it("reads every prefix length from /1 to /32", () => {
    for (let prefix = 1; prefix <= 32; prefix += 1) {
      const mask = prefix === 32 ? 0xffff_ffff : (0xffff_ffff << (32 - prefix)) >>> 0;
      const littleEndian = [mask & 255, (mask >>> 8) & 255, (mask >>> 16) & 255, mask >>> 24].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      const { routes } = parseProcNetRoute(table(line("eth0", "000010AC", littleEndian)));
      expect(routes).toHaveLength(1);
      expect(routes[0]?.prefix).toBe(prefix);
    }
  });

  it("takes lower-case hex, CRLF line ends and blank lines", () => {
    const text = `${HEADER}\r\n\r\n${line("eth0", "000a10ac", "00ffffff")}\r\n\r\n`;
    expect(parseProcNetRoute(text)).toEqual({ routes: [{ first: 0xac10_0a00, last: 0xac10_0aff, prefix: 24 }], malformed: 0 });
  });

  it("answers an empty list for an empty file or a header alone", () => {
    expect(parseProcNetRoute("")).toEqual({ routes: [], malformed: 0 });
    expect(parseProcNetRoute(table())).toEqual({ routes: [], malformed: 0 });
  });

  it("counts each malformed line and keeps the good ones around it", () => {
    const text = table(
      LAN,
      "eth0\t0000A8C0", // too few fields
      line("eth0", "0000A8CZ", "0000FFFF"), // not hex
      line("eth0", "0000A8C", "0000FFFF"), // seven digits
      line("eth0", "0000A8C000", "0000FFFF"), // ten digits
      line("eth0", "000010AC", "FF00FF00"), // a mask that is not a prefix
      line("eth0", "000010AC", "00FF00FF"), // the same, the other way round
      "garbage with no tabs",
      VPN,
    );
    const { routes, malformed } = parseProcNetRoute(text);
    expect(malformed).toBe(7);
    expect(routes.map((r) => r.prefix)).toEqual([16, 24]);
  });

  it("keeps the network a route names when the destination has bits outside its mask", () => {
    const { routes, malformed } = parseProcNetRoute(table(line("eth0", "050A10AC", "00FFFFFF")));
    expect(malformed).toBe(0);
    expect(routes).toEqual([{ first: 0xac10_0a00, last: 0xac10_0aff, prefix: 24 }]);
  });

  it("does not take a line of the header's shape for a route, wherever it stands", () => {
    expect(parseProcNetRoute(`${HEADER}\n${HEADER}\n${LAN}\n`).routes).toHaveLength(1);
  });
});

describe("createHostRouteReader", () => {
  const logs: Array<Record<string, unknown>> = [];
  const reader = (readText: () => Promise<string>) => {
    logs.length = 0;
    return createHostRouteReader({ readText, log: (entry) => logs.push(entry) });
  };

  it("answers the spans of the routes with a prefix longer than 0, and none for the default route", async () => {
    const spans = await reader(() => Promise.resolve(table(DEFAULT, LAN, VPN, HOST)))();
    expect(spans).toEqual([
      [0xc0a8_0000, 0xc0a8_ffff],
      [0xac10_0a00, 0xac10_0aff],
      [0xc0a8_0001, 0xc0a8_0001],
    ]);
    expect(logs).toEqual([]);
  });

  it("takes no route shorter than /8: a VPN that takes all traffic leaves every block free, a /8 network does not", async () => {
    expect(HOST_ROUTE_MIN_PREFIX).toBe(8);
    const spans = await reader(() => Promise.resolve(table(TUNNEL_LOW, TUNNEL_HIGH, WIDE, VPN)))();
    expect(spans).toEqual([
      [0x0a00_0000, 0x0aff_ffff],
      [0xac10_0a00, 0xac10_0aff],
    ]);
    expect(logs).toEqual([]);
  });

  it("reads the file again on every call, so a route that came up later is seen", async () => {
    let text = table(LAN);
    const read = reader(() => Promise.resolve(text));
    expect(await read()).toHaveLength(1);
    text = table(LAN, VPN);
    expect(await read()).toHaveLength(2);
  });

  it("falls back to no routes when the file cannot be read, and logs once, without a path", async () => {
    const failure = Object.assign(new Error(`ENOENT: no such file or directory, open '${HOST_ROUTES_FILE}'`), { code: "ENOENT" });
    const read = reader(() => Promise.reject(failure));
    expect(await read()).toEqual([]);
    expect(await read()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: "host_routes_unreadable", code: "ENOENT" });
    expect(JSON.stringify(logs)).not.toContain("proc");
    expect(JSON.stringify(logs)).not.toContain("/");
  });

  it("falls back to no routes for a read that fails with something that is not an error object", async () => {
    const read = reader(() => Promise.reject("nope"));
    expect(await read()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: "host_routes_unreadable" });
  });

  it("uses the good lines of a file with a malformed one, and logs once with the count, without the line", async () => {
    const read = reader(() => Promise.resolve(table(LAN, "garbage", "more garbage", VPN)));
    expect(await read()).toHaveLength(2);
    expect(await read()).toHaveLength(2);
    expect(logs).toEqual([{ event: "host_routes_malformed", count: 2 }]);
    expect(JSON.stringify(logs)).not.toContain("garbage");
  });

  it("logs the two failures separately, each once", async () => {
    let fail = true;
    const read = reader(() => (fail ? Promise.reject(new Error("x")) : Promise.resolve(table(LAN, "garbage"))));
    await read();
    await read();
    fail = false;
    await read();
    await read();
    expect(logs.map((l) => l.event)).toEqual(["host_routes_unreadable", "host_routes_malformed"]);
  });

  it("never fails a deploy: a log function that throws changes nothing", async () => {
    const read = createHostRouteReader({
      readText: () => Promise.reject(new Error("x")),
      log: () => {
        throw new Error("log is broken");
      },
    });
    await expect(read()).resolves.toEqual([]);
  });
});

describe("the default reader", () => {
  it("reads the file of the running host without failing, whatever it holds", async () => {
    const spans = await createHostRouteReader({ log: () => undefined })();
    expect(Array.isArray(spans)).toBe(true);
    for (const [first, last] of spans) {
      expect(first).toBeLessThanOrEqual(last);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(last).toBeLessThanOrEqual(0xffff_ffff);
    }
  });
});
