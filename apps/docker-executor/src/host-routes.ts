import { readFile } from "node:fs/promises";

/**
 * The host's IPv4 routing table, as the kernel prints it. The executor runs on the host (the unit sets no
 * PrivateNetwork), so this is the table a VPN or a LAN adds its routes to. It is a file read: no program runs.
 */
export const HOST_ROUTES_FILE = "/proc/net/route";

/**
 * A route shorter than this is a split of the default route, not a network of the host: a VPN that takes all traffic
 * sends it through `0.0.0.0/1` and `128.0.0.0/1`, which cover every block. Keeping them would leave no block free, while
 * the route Docker adds for its own network is more specific and wins over them, as it wins over the default route.
 */
export const HOST_ROUTE_MIN_PREFIX = 8;

/** The first and last address of a route's network, as unsigned numbers. */
export type HostRouteSpan = readonly [first: number, last: number];

export interface HostRoute {
  readonly first: number;
  readonly last: number;
  /** 0 is the default route. */
  readonly prefix: number;
}

export interface ParsedHostRoutes {
  readonly routes: HostRoute[];
  /** Lines that are not a route: they were left out. */
  readonly malformed: number;
}

const HEX_WORD = /^[0-9a-fA-F]{8}$/;

/** The kernel prints the address as a host-order word of the big-endian bytes, so on the little-endian hosts it runs on the bytes come reversed. */
function wordOf(hex: string): number {
  const value = Number.parseInt(hex, 16);
  return (((value & 0xff) << 24) | (((value >>> 8) & 0xff) << 16) | (((value >>> 16) & 0xff) << 8) | ((value >>> 24) & 0xff)) >>> 0;
}

/** The prefix length of a mask made of ones and then zeros; null for any other mask. */
function prefixOf(mask: number): number | null {
  const host = (~mask) >>> 0; // the zero bits, as ones: 2^k - 1 for a prefix mask
  if (((host + 1) & host) !== 0) return null;
  let ones = 0;
  for (let bit = 31; bit >= 0 && ((mask >>> bit) & 1) === 1; bit -= 1) ones += 1;
  return ones;
}

/**
 * Reads the text of /proc/net/route: a header line, then one line per route with whitespace-separated fields. The
 * destination is field 2 and the mask field 8, both as 8 hex digits of a little-endian word. A line that has too
 * few fields, hex that is not 8 digits, or a mask that is not a prefix is left out and counted; the header (and a
 * blank line) is not. A destination with bits outside its mask names the network that contains it.
 */
export function parseProcNetRoute(text: string): ParsedHostRoutes {
  const routes: HostRoute[] = [];
  let malformed = 0;
  for (const raw of text.split("\n")) {
    const fields = raw.trim().split(/\s+/);
    if (fields.length === 1 && fields[0] === "") continue;
    if (fields[0] === "Iface") continue;
    const destination = fields[1];
    const maskField = fields[7];
    if (fields.length < 8 || destination === undefined || maskField === undefined || !HEX_WORD.test(destination) || !HEX_WORD.test(maskField)) {
      malformed += 1;
      continue;
    }
    const mask = wordOf(maskField);
    const prefix = prefixOf(mask);
    if (prefix === null) {
      malformed += 1;
      continue;
    }
    const first = (wordOf(destination) & mask) >>> 0;
    routes.push({ first, last: (first | (~mask >>> 0)) >>> 0, prefix });
  }
  return { routes, malformed };
}

/** Answers the networks of the host's routes, the default route left out. Never rejects: what it cannot read it leaves out. */
export type HostRouteReader = () => Promise<readonly HostRouteSpan[]>;

export interface HostRouteReaderOptions {
  readonly readText?: () => Promise<string>;
  /** One line of the executor's log; the default writes it to stderr as JSON. */
  readonly log?: (entry: Record<string, unknown>) => void;
}

export function logToStderr(entry: Record<string, unknown>): void {
  console.error(JSON.stringify({ component: "hp-docker-executor", ...entry, timestamp: new Date().toISOString() }));
}

/**
 * A reader of the host's routes. Each call reads the file again, so a route that came up since is seen. A file that
 * cannot be read gives no routes, and a malformed line is left out: the picker then behaves as it did without this
 * check. Each of the two failures is logged once per reader, never with the path or the line, and a read never stops a deploy.
 */
export function createHostRouteReader(options?: HostRouteReaderOptions): HostRouteReader {
  const readText = options?.readText ?? (() => readFile(HOST_ROUTES_FILE, "utf8"));
  const log = options?.log ?? logToStderr;
  const logged = new Set<string>();
  const logOnce = (entry: Record<string, unknown> & { event: string }): void => {
    if (logged.has(entry.event)) return;
    logged.add(entry.event);
    try {
      log(entry);
    } catch {
      // A log that fails must not fail the deploy.
    }
  };
  return async () => {
    let text: string;
    try {
      text = await readText();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      logOnce({ event: "host_routes_unreadable", ...(typeof code === "string" ? { code } : {}) });
      return [];
    }
    const { routes, malformed } = parseProcNetRoute(text);
    if (malformed > 0) logOnce({ event: "host_routes_malformed", count: malformed });
    return routes.filter((route) => route.prefix >= HOST_ROUTE_MIN_PREFIX).map((route): HostRouteSpan => [route.first, route.last]);
  };
}

/** The reader the executor uses. */
export const readHostRouteSpans: HostRouteReader = createHostRouteReader();
