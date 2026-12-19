import type {
  HostAllocationStatus,
  HostDaemonStatus,
  HostStatus,
  NodeEnrollmentStatus,
  NodePoolStatus,
} from "@hosting-panel/contracts";
import type { Tone } from "@/components/ui/status-pill";

/** The tone of a server's status. A server being set up is work in progress; one taken out of rotation is at rest. */
export const HOST_STATUS_TONE: Readonly<Record<HostStatus, Tone>> = {
  ready: "ok",
  provisioning: "busy",
  maintenance: "warn",
  draining: "warn",
  drained: "idle",
  offline: "down",
};

/** The words of the Server list that name a server's status and mode, and the one for a value the console does not know. */
export interface HostWords {
  statuses: Readonly<Record<string, string>>;
  modes: Readonly<Record<string, string>>;
  unknown: string;
}

/**
 * A server's status as a pill shows it: the tone of its meaning and its word. A status this console does not know (the API
 * is newer) is at rest and says the generic word, never the raw code.
 */
export function hostStatusView(words: HostWords, status: string): { tone: Tone; label: string } {
  if (!Object.hasOwn(HOST_STATUS_TONE, status) || !Object.hasOwn(words.statuses, status)) return { tone: "idle", label: words.unknown };
  return { tone: HOST_STATUS_TONE[status as HostStatus], label: words.statuses[status]! };
}

/**
 * A server's effective status as a pill shows it: a remote-outbound node whose tunnel is disconnected
 * never displays as green Ready, surfacing a warning with the disconnected tunnel label instead.
 */
export function effectiveHostStatusView(
  words: HostWords & { tunnel: { disconnected: string } },
  host: { status: string; transportMode?: string; tunnelConnected?: boolean },
): { tone: Tone; label: string } {
  if (host.transportMode === "remote-outbound" && host.tunnelConnected === false && host.status === "ready") {
    return { tone: "warn", label: words.tunnel.disconnected };
  }
  return hostStatusView(words, host.status);
}

/**
 * A node's network exposure mode in words; an unknown or missing exposure says the generic
 * unknown word, never the raw code. Network exposure is topology configuration (rendered as a
 * neutral Tag, not a warning health pill).
 */
export function networkExposureLabel(
  words: { exposures: Readonly<Record<string, string>>; unknown: string },
  exposure: string | null | undefined,
): string {
  if (exposure == null || !Object.hasOwn(words.exposures, exposure)) {
    return words.unknown;
  }
  return words.exposures[exposure]!;
}

/**
 * Compatibility wrapper returning the network exposure label with a non-alarming tone
 * (`ok` for `public-direct`, `idle` for NAT and unknown modes — never `warn` for a valid NAT setup).
 */
export function networkExposureView(
  words: { exposures: Readonly<Record<string, string>>; unknown: string },
  exposure: string | null | undefined,
): { label: string; tone: Tone } {
  const label = networkExposureLabel(words, exposure);
  if (exposure === "public-direct" && Object.hasOwn(words.exposures, exposure)) {
    return { tone: "ok", label };
  }
  return { tone: "idle", label };
}

/** A server's hosting mode in words; a mode this console does not know says the generic word, never the raw code. */
export function hostModeLabel(words: HostWords, mode: string): string {
  return Object.hasOwn(words.modes, mode) ? words.modes[mode]! : words.unknown;
}

/** The words that name the engine a server runs on, and the one for an engine the console does not know. */
export interface BackendWords {
  backends: Readonly<Record<string, string>>;
  unknown: string;
}

/** The runtime backend as a kind of engine in words; one this console does not know says the generic word, never the raw code. */
export function runtimeBackendLabel(words: BackendWords, backend: string): string {
  return Object.hasOwn(words.backends, backend) ? words.backends[backend]! : words.unknown;
}

/** The tone of a customer's allocation on a server. A pending one is the panel at work, as a pending domain is. */
export const ALLOCATION_STATUS_TONE: Readonly<Record<HostAllocationStatus, Tone>> = {
  active: "ok",
  pending: "busy",
  suspended: "warn",
  released: "idle",
};

/** The words of a server's allocation statuses, and the one for a status the console does not know. */
export interface AllocationWords {
  statuses: Readonly<Record<string, string>>;
  unknown: string;
}

/** An allocation's status as a pill shows it: its tone and its word; a status the console does not know is at rest and says the generic word. */
export function allocationStatusView(words: AllocationWords, status: string): { tone: Tone; label: string } {
  if (!Object.hasOwn(ALLOCATION_STATUS_TONE, status) || !Object.hasOwn(words.statuses, status)) return { tone: "idle", label: words.unknown };
  return { tone: ALLOCATION_STATUS_TONE[status as HostAllocationStatus], label: words.statuses[status]! };
}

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

/** The words of a daemon's heartbeat: its statuses, the two for no heartbeat at all, and the one for a status the console does not know. */
export interface DaemonWords {
  statuses: Readonly<Record<string, string>>;
  waiting: string;
  disabled: string;
  unknown: string;
}

/**
 * A daemon's heartbeat as a pill shows it. No heartbeat is "waiting" while the runtime is on and "disabled" while it is off,
 * both at rest; a status the console does not know says the generic word, never the code.
 */
export function daemonStatusView(words: DaemonWords, status: string | undefined, runtimeEnabled: boolean): { tone: Tone; label: string } {
  if (status === undefined) return { tone: daemonTone(undefined), label: runtimeEnabled ? words.waiting : words.disabled };
  if (!Object.hasOwn(words.statuses, status)) return { tone: "idle", label: words.unknown };
  return { tone: daemonTone(status as HostDaemonStatus), label: words.statuses[status]! };
}

/** A node role in words; an unknown role from a newer API says the generic word, never the raw code. */
export function nodeRoleLabel(words: { roles: Readonly<Record<string, string>>; unknown: string }, role: string): string {
  return Object.hasOwn(words.roles, role) ? words.roles[role]! : words.unknown;
}

/** A node transport mode in words; an unknown transport says the generic word, never the raw code. */
export function hostTransportLabel(words: { transports: Readonly<Record<string, string>>; unknown: string }, mode: string): string {
  return Object.hasOwn(words.transports, mode) ? words.transports[mode]! : words.unknown;
}

/**
 * Outbound tunnel connection status pill: `ok` when connected or `local-uds`, `warn` when `remote-outbound` is disconnected.
 * An unknown mode falls back to `idle` with the generic word; `undefined` returns `null` (not configured).
 */
export function tunnelStatusView(
  words: { local: string; connected: string; disconnected: string; unknown: string },
  transportMode: string | undefined,
  tunnelConnected: boolean | undefined,
): { tone: Tone; label: string } | null {
  if (transportMode === undefined) return null;
  if (transportMode === "local-uds") return { tone: "ok", label: words.local };
  if (transportMode === "remote-outbound") {
    return tunnelConnected
      ? { tone: "ok", label: words.connected }
      : { tone: "warn", label: words.disconnected };
  }
  return { tone: "idle", label: words.unknown };
}

/** The tone of a single-use node enrollment record. */
export const ENROLLMENT_STATUS_TONE: Readonly<Record<NodeEnrollmentStatus, Tone>> = {
  pending: "busy",
  enrolled: "ok",
  revoked: "idle",
  expired: "idle",
};

/** An enrollment record's status as a pill shows it; an unknown status says the generic word. */
export function enrollmentStatusView(
  words: { statuses: Readonly<Record<string, string>>; unknown: string },
  status: string,
): { tone: Tone; label: string } {
  if (!Object.hasOwn(ENROLLMENT_STATUS_TONE, status) || !Object.hasOwn(words.statuses, status)) {
    return { tone: "idle", label: words.unknown };
  }
  return { tone: ENROLLMENT_STATUS_TONE[status as NodeEnrollmentStatus], label: words.statuses[status]! };
}

/** The tone of a scheduling node pool status. */
export const NODE_POOL_STATUS_TONE: Readonly<Record<NodePoolStatus, Tone>> = {
  active: "ok",
  draining: "warn",
  disabled: "idle",
};

/** A node pool's status as a pill; an unknown status from a newer API says the generic word at rest. */
export function poolStatusView(
  words: { statuses: Readonly<Record<string, string>>; unknown: string },
  status: string,
): { tone: Tone; label: string } {
  if (!Object.hasOwn(NODE_POOL_STATUS_TONE, status) || !Object.hasOwn(words.statuses, status)) {
    return { tone: "idle", label: words.unknown };
  }
  return { tone: NODE_POOL_STATUS_TONE[status as NodePoolStatus], label: words.statuses[status]! };
}

/** A node pool's isolation policy in words; an unknown policy says the generic word. */
export function poolIsolationLabel(
  words: { policies: Readonly<Record<string, string>>; unknown: string },
  policy: string,
): string {
  return Object.hasOwn(words.policies, policy) ? words.policies[policy]! : words.unknown;
}

/** A host's disk quota backend in words; an unknown backend says the generic word. */
export function diskQuotaBackendLabel(
  words: { backends: Readonly<Record<string, string>>; unknown: string },
  backend: string,
): string {
  return Object.hasOwn(words.backends, backend) ? words.backends[backend]! : words.unknown;
}

/** Overall shared-readiness status pill: ok when ready, warn when gated, idle when unchecked. */
export function sharedReadinessStatusView(
  words: { ready: string; gated: string; unchecked: string },
  ready: boolean | null | undefined,
): { tone: Tone; label: string } {
  if (ready === null || ready === undefined) return { tone: "idle", label: words.unchecked };
  return ready ? { tone: "ok", label: words.ready } : { tone: "warn", label: words.gated };
}
