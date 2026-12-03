/**
 * What the Engine does with an explicit subnet, for the test doubles: a network whose IPv4 subnet overlaps another
 * network's is refused with 403 and this message (the answer the executor treats as a lost race).
 */
export const POOL_OVERLAP_MESSAGE = "Pool overlaps with other one on this address space";

export interface IpamConfigEntry {
  Subnet?: string;
}
export interface IpamBody {
  Config?: IpamConfigEntry[];
}

/** [first, last] of an IPv4 CIDR as unsigned numbers; null for anything else (IPv6 included). */
function span(cidr: string): [number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (match === null) return null;
  const prefix = Number(match[5]);
  if (prefix > 32) return null;
  const address = ((Number(match[1]) << 24) | (Number(match[2]) << 16) | (Number(match[3]) << 8) | Number(match[4])) >>> 0;
  const size = 2 ** (32 - prefix);
  const first = address - (address % size);
  return [first, first + size - 1];
}

export function subnetsOverlap(a: string, b: string): boolean {
  const left = span(a);
  const right = span(b);
  return left !== null && right !== null && left[0] <= right[1] && right[0] <= left[1];
}

/** True when a subnet of `wanted` overlaps a subnet of any of the `others`. */
export function ipamOverlaps(wanted: IpamBody | undefined, others: Iterable<IpamBody | undefined>): boolean {
  const subnets = (ipam: IpamBody | undefined) => (ipam?.Config ?? []).flatMap((c) => (c.Subnet === undefined ? [] : [c.Subnet]));
  const mine = subnets(wanted);
  if (mine.length === 0) return false;
  for (const other of others) {
    const theirs = subnets(other);
    if (mine.some((m) => theirs.some((t) => subnetsOverlap(m, t)))) return true;
  }
  return false;
}
