import type { HostAllocationStatus, HostDaemonStatus, HostStatus } from "@hosting-panel/contracts";
import type { Tone } from "@/components/ui/status-pill";

/** The tone of a server's status. A server being set up is work in progress; one taken out of rotation is at rest. */
export const HOST_STATUS_TONE: Readonly<Record<HostStatus, Tone>> = {
  ready: "ok",
  provisioning: "busy",
  maintenance: "warn",
  drained: "idle",
  offline: "down",
};

/** The tone of a customer's allocation on a server. A pending one is the panel at work, as a pending domain is. */
export const ALLOCATION_STATUS_TONE: Readonly<Record<HostAllocationStatus, Tone>> = {
  active: "ok",
  pending: "busy",
  suspended: "warn",
  released: "idle",
};

/** The tone of a daemon's heartbeat. No heartbeat at all (not seen yet, or the runtime is disabled) is at rest, not a failure. */
export function daemonTone(status?: HostDaemonStatus): Tone {
  switch (status) {
    case "online":
      return "ok";
    case "degraded":
      return "warn";
    case "offline":
      return "down";
    default:
      return "idle";
  }
}
