import { AppStackExecutorError } from "./app-stacks/errors.js";
import { logToStderr, readHostRouteSpans, type HostRouteReader } from "./host-routes.js";
import { ExecutorCodedError } from "./traefik-config.js";

/**
 * The range the per-site and per-application networks take their subnets from (ADR-0044). Docker's default pools
 * (172.17.0.0/16 up to 172.31.0.0/16, then 192.168.0.0/16) skip 172.16.0.0/16, and it sits inside the 172.16.0.0/12
 * that the firewall rule and the mail relay already trust. It is a constant on purpose: no setting, no override.
 */
export const PLATFORM_NETWORK_RANGE = "172.16.0.0/16";
const RANGE_FIRST = 0xac10_0000; // 172.16.0.0
const RANGE_SIZE = 2 ** 16;
const RANGE_LAST = RANGE_FIRST + RANGE_SIZE - 1; // 172.16.255.255

/** A site's networks and an application's edge network: 13 usable addresses are plenty for a few containers. */
export const SMALL_NETWORK_PREFIX = 28;
/**
 * An application's internal network holds every component (at most 8 services) and every database linked to it
 * (at most 4), so up to 12 containers beside the gateway: a /28 would be too small, a /27 (29 usable) is not.
 */
export const APP_INTERNAL_NETWORK_PREFIX = 27;
/** Blocks tried before giving up on the answers of the Engine, one per lost race with another create. */
export const NETWORK_RANGE_ATTEMPTS = 8;

export type NetworkRangeRequest = (
  method: "GET" | "POST",
  endpointPath: string,
  body?: unknown,
) => Promise<{ readonly statusCode: number; readonly body: Buffer }>;

/** What a create call says besides the subnet. */
export type NetworkCreateBody = Readonly<Record<string, unknown>>;

type Span = readonly [first: number, last: number];

/** One line of the executor's log. */
export type NetworkRangeLog = (entry: Record<string, unknown>) => void;

const fallbackLogged = new WeakSet<NetworkRangeLog>();

/** The fallback is said once per log (the default log lives as long as the executor), never with an address, a route or a name. */
function logFallbackOnce(log: NetworkRangeLog): void {
  if (fallbackLogged.has(log)) return;
  fallbackLogged.add(log);
  try {
    log({ event: "network_range_routed_fallback" });
  } catch {
    // A log that fails must not fail the deploy.
  }
}

/** The first and last address of an IPv4 CIDR; null for anything else, so an IPv6 or odd entry never blocks a block. */
function spanOf(cidr: unknown): Span | null {
  if (typeof cidr !== "string") return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (match === null) return null;
  const octets = [match[1], match[2], match[3], match[4]].map(Number);
  const prefix = Number(match[5]);
  if (octets.some((o) => o > 255) || prefix > 32) return null;
  const address = (((octets[0] ?? 0) << 24) | ((octets[1] ?? 0) << 16) | ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)) >>> 0;
  const size = 2 ** (32 - prefix);
  const first = address - (address % size);
  return [first, first + size - 1];
}

const cidrOf = (first: number): string =>
  [first >>> 24, (first >>> 16) & 255, (first >>> 8) & 255, first & 255].join(".");

function rangeFull(): AppStackExecutorError {
  return new AppStackExecutorError(
    "STACK_NETWORK_RANGE_FULL",
    "The range of addresses for site and application networks has no free block left",
  );
}

/** The spans, inside the range, of every subnet the Engine lists. */
async function usedSpans(request: NetworkRangeRequest): Promise<Span[]> {
  const res = await request("GET", "/networks");
  if (res.statusCode !== 200) {
    throw new ExecutorCodedError(`Failed to list the Docker networks (HTTP ${String(res.statusCode)})`, "DOCKER_ENGINE_UNAVAILABLE");
  }
  let list: unknown;
  try {
    list = JSON.parse(res.body.toString("utf8"));
  } catch {
    throw new ExecutorCodedError("Failed to read the list of Docker networks", "DOCKER_ENGINE_UNAVAILABLE");
  }
  const spans: Span[] = [];
  for (const network of Array.isArray(list) ? (list as Array<{ IPAM?: { Config?: Array<{ Subnet?: unknown }> | null } | null }>) : []) {
    for (const entry of network?.IPAM?.Config ?? []) {
      const span = spanOf(entry?.Subnet);
      if (span !== null && span[0] <= RANGE_LAST && span[1] >= RANGE_FIRST) spans.push(span);
    }
  }
  return spans;
}

/**
 * The Engine's answer for a subnet that another network of its own holds: a refusal that names the overlap. It is the
 * answer of a lost race with another create. It does not check a requested subnet against the host's routes: that is
 * done before the create, from the routing table (host-routes.ts).
 */
function isPoolOverlap(res: { readonly statusCode: number; readonly body: Buffer }): boolean {
  return res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 404 && res.statusCode !== 409 && /overlap/i.test(res.body.toString("utf8", 0, 2048));
}

/**
 * Creates a network with a /`prefix` subnet: the first aligned block of the platform range that no listed network
 * and no route of the host overlaps. Docker checks an explicit subnet only against its own networks (it avoids the
 * host's routes only when it picks a pool itself), so a VPN or a LAN inside the range would lose its addresses to a
 * block that Docker accepts: the executor reads the routing table and skips those blocks. The default route is
 * ignored, and so is a route that Docker made for one of its own networks (the list already holds that subnet). A
 * table that cannot be read leaves the list as the only check. A block can still be refused as overlapping (a lost
 * race with another create): the next block is tried, up to NETWORK_RANGE_ATTEMPTS times.
 *
 * When the routes alone leave no block (a LAN or VPC route that covers the whole range), the range is not full for
 * Docker: the network is created as it was before the range existed, with no subnet, so Docker picks a pool from its
 * own and avoids the host's routes by itself. That answer, whatever it is, goes back to the caller. Every other
 * answer, 201 and 409 included, goes back to the caller too. A range that Docker's own networks fill (or none that
 * the Engine accepts) is STACK_NETWORK_RANGE_FULL, never an engine outage.
 */
export async function createNetworkInRange(
  request: NetworkRangeRequest,
  body: NetworkCreateBody,
  prefix: number,
  hostRoutes: HostRouteReader = readHostRouteSpans,
  log: NetworkRangeLog = logToStderr,
): Promise<{ readonly statusCode: number; readonly body: Buffer }> {
  const used = await usedSpans(request);
  const dockerOwn = new Set(used.map(([from, to]) => `${String(from)}-${String(to)}`));
  const routed = (await hostRoutes()).filter(([from, to]) => from <= RANGE_LAST && to >= RANGE_FIRST && !dockerOwn.has(`${String(from)}-${String(to)}`));
  const taken: Span[] = [...used, ...routed];
  const size = 2 ** (32 - prefix);
  const refused: number[] = [];
  const firstFree = (blocked: readonly Span[]): number | null => {
    for (let first = RANGE_FIRST; first <= RANGE_LAST; first += size) {
      if (refused.includes(first)) continue;
      if (blocked.some(([from, to]) => from <= first + size - 1 && first <= to)) continue;
      return first;
    }
    return null;
  };
  for (let attempt = 0; attempt < NETWORK_RANGE_ATTEMPTS; attempt += 1) {
    const block = firstFree(taken);
    if (block === null) {
      if (firstFree(used) === null) throw rangeFull();
      logFallbackOnce(log);
      return request("POST", "/networks/create", body);
    }
    const res = await request("POST", "/networks/create", { ...body, IPAM: { Config: [{ Subnet: `${cidrOf(block)}/${String(prefix)}` }] } });
    if (!isPoolOverlap(res)) return res;
    refused.push(block);
  }
  throw rangeFull();
}
