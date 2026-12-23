import { BlockList, isIP } from "node:net";

// IPv4 that is not a public unicast address: this network, private, shared by providers, loopback, link-local (the
// cloud metadata address is here), protocol assignments, documentation, benchmarking, multicast, reserved.
const DENIED_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
// IPv6 is public only inside 2000::/3, minus the special ranges there: protocol assignments (Teredo carries an IPv4
// inside), documentation, 6to4 (an IPv4 inside). Everything outside 2000::/3 is refused with it: loopback,
// IPv4-mapped and IPv4-compatible, NAT64, unique local, link-local, multicast.
const DENIED_V6: ReadonlyArray<readonly [string, number]> = [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]];

const deniedV4 = new BlockList();
for (const [net, prefix] of DENIED_V4) deniedV4.addSubnet(net, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const deniedV6 = new BlockList();
for (const [net, prefix] of DENIED_V6) deniedV6.addSubnet(net, prefix, "ipv6");

/** Whether an address, as text, is a public unicast address. Anything that is not an address is not. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !deniedV4.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !deniedV6.check(address, "ipv6");
  return false;
}
