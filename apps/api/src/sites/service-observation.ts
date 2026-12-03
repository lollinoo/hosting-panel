import { HEALTH_STALE_AFTER_MS, SITE_CONTAINER_STATES } from "@hosting-panel/contracts";

export type SiteContainerState = (typeof SITE_CONTAINER_STATES)[number];

/** What the observer keeps in an observation's raw state about restarts. */
export interface ObservationRawState {
  readonly restartCount?: unknown;
  readonly notRunningSince?: unknown;
  readonly lastRestartAt?: unknown;
}

export interface ServiceObservationReading {
  /** No observation, or one older than the health page's `HEALTH_STALE_AFTER_MS`: unseen, not down. */
  readonly stale: boolean;
  /** A running look with the restart clock running reads `degraded`. */
  readonly observed: SiteContainerState;
  /** When the service stopped running, from the clock; null when it is not running late. */
  readonly since: string | null;
  readonly raw: ObservationRawState;
}

/**
 * One reading of a service's observation, shared by the health page and the status a site shows (issue #341), so a site
 * the health page counts as restarting never shows as online.
 */
export function readServiceObservation(
  obs: { readonly observedStatus: string; readonly rawState: unknown; readonly observedAt: Date } | null | undefined,
  now: Date,
): ServiceObservationReading {
  const raw = (obs?.rawState ?? {}) as ObservationRawState;
  const since = typeof raw.notRunningSince === "string" ? raw.notRunningSince : null;
  return {
    stale: !obs || now.getTime() - obs.observedAt.getTime() > HEALTH_STALE_AFTER_MS,
    // R189 1.3: seen running while the clock runs means restarting.
    observed:
      obs?.observedStatus === "running" && since !== null
        ? "degraded"
        : (SITE_CONTAINER_STATES.find((x) => x === obs?.observedStatus) ?? "unknown"),
    since,
    raw,
  };
}
