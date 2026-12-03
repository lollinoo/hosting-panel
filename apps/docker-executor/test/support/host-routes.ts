import type { HostRouteReader, HostRouteSpan } from "../../src/host-routes.js";

/** A host with no route: the real reader would read the routing table of the machine that runs the test. */
export const noRoutes: HostRouteReader = () => Promise.resolve([]);

function spanOfCidr(cidr: string): HostRouteSpan {
  const [address = "", prefix = "32"] = cidr.split("/");
  const value = address.split(".").reduce((acc, octet) => acc * 256 + Number(octet), 0);
  const size = 2 ** (32 - Number(prefix));
  const first = value - (value % size);
  return [first, first + size - 1];
}

/** A host whose routing table holds these networks (as the reader answers them: the default route is already left out). */
export const routesOf =
  (...cidrs: string[]): HostRouteReader =>
  () =>
    Promise.resolve(cidrs.map(spanOfCidr));
