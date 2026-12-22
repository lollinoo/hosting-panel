import { eq, hosts, type HostingPanelDatabase } from "@hosting-panel/database";
import { brandingDomainOrganization } from "../branding/branding-domains.js";
import { ControlPlaneError } from "../common/control-plane.error.js";

/** Only internal calls and the installation's own addresses are unscoped. */
export async function panelHostOrganization(
  db: HostingPanelDatabase,
  host: string | string[] | undefined,
): Promise<string | null> {
  if (host === undefined) return null;
  if (typeof host === "string" && host) {
    const hostname = host.toLowerCase();
    const publicUrl = process.env["HP_CONTROL_PLANE_PUBLIC_URL"];
    // Install, update and restore probe /login on the configured Docker bridge.
    if (hostname === process.env["HP_API_INTERNAL_BIND_ADDRESS"]?.trim() ||
        hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" ||
        (publicUrl && hostname === URL.parse(publicUrl)?.hostname)) return null;

    const [local] = await db.select({
      name: hosts.hostname, ip: hosts.ipv4Address, publicIp: hosts.publicIpv4, ipv6: hosts.ipv6Address,
    }).from(hosts).where(eq(hosts.transportMode, "local-uds")).limit(1);
    if (local && (hostname === local.name.toLowerCase() || hostname === local.ip || hostname === local.publicIp ||
        (local.ipv6 && hostname === `[${local.ipv6}]`))) return null;

    const organizationId = await brandingDomainOrganization(db, hostname);
    if (organizationId) return organizationId;
  }
  throw new ControlPlaneError("NOT_FOUND", "Panel address not found.");
}
