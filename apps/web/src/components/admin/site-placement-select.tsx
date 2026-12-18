"use client";

import type { HostDto, NodePoolDto } from "@hosting-panel/contracts";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

export interface SitePlacementSelection {
  readonly hostId?: string;
  readonly nodePoolId?: string;
}

const PLACEMENT_ERROR_CODES = new Set<string>([
  "NODE_TUNNEL_OFFLINE",
  "DEDICATED_HOST_OCCUPIED",
  "SHARED_MODE_GATED",
  "HOST_POLICY_DENIED",
]);

const PLACEMENT_ERROR_FIELDS = new Set<string>(["hostId", "nodePoolId"]);

const PLACEMENT_ERROR_REASONS = new Set<string>([
  "host_not_found",
  "node_pool_not_found",
  "host_not_worker",
  "host_not_ready",
  "host_not_enrolled",
  "host_revoked",
  "pool_not_active",
  "pool_no_eligible_hosts",
  "placement_conflict",
  "placement_not_allowed",
  "node_tunnel_offline",
  "dedicated_host_occupied",
  "shared_mode_gated",
  "cluster_mismatch",
]);

/**
 * Worker hosts eligible to appear in the site-placement selector: ready, enrolled,
 * carrying the `worker` role, sorted deterministically by hostname.
 */
export function schedulableWorkerHosts(hosts: readonly HostDto[]): HostDto[] {
  return hosts
    .filter(
      (host) =>
        host.enrollmentStatus === "enrolled" &&
        host.status === "ready" &&
        (host.nodeRoles?.includes("worker") ?? false),
    )
    .sort((a, b) => a.hostname.localeCompare(b.hostname) || a.id.localeCompare(b.id));
}

/** Active scheduling pools eligible for site placement, sorted deterministically by name. */
export function activePlacementPools(pools: readonly NodePoolDto[]): NodePoolDto[] {
  return pools
    .filter((pool) => pool.status === "active")
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Show the target placement selector only on multi-node installations with at least two schedulable workers. */
export function shouldShowSitePlacement(hosts: readonly HostDto[]): boolean {
  return schedulableWorkerHosts(hosts).length >= 2;
}

/**
 * Decodes the combined select value (`""`, `"host:<id>"`, or `"pool:<id>"`) into request body fields.
 * Never emits empty strings and never sets both keys at once.
 */
export function parseSitePlacementValue(value: string): SitePlacementSelection {
  const trimmed = value.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("host:")) {
    const id = trimmed.slice("host:".length).trim();
    return id ? { hostId: id } : {};
  }
  if (trimmed.startsWith("pool:")) {
    const id = trimmed.slice("pool:".length).trim();
    return id ? { nodePoolId: id } : {};
  }
  return {};
}

/** Formats the selected placement value for review summary rows. */
export function formatSitePlacementSummary(
  value: string,
  hosts: readonly HostDto[],
  pools: readonly NodePoolDto[],
  autoLabel: string,
): string {
  const parsed = parseSitePlacementValue(value);
  if (parsed.hostId) {
    const host = hosts.find((entry) => entry.id === parsed.hostId);
    return host ? host.hostname : parsed.hostId;
  }
  if (parsed.nodePoolId) {
    const pool = pools.find((entry) => entry.id === parsed.nodePoolId);
    return pool ? pool.name : parsed.nodePoolId;
  }
  return autoLabel;
}

/** Returns true when an API refusal relates to site placement (host or node pool eligibility, tunnel, isolation). */
export function isSitePlacementError(
  code: string | null | undefined,
  details: readonly { readonly field?: string; readonly reason?: string }[],
): boolean {
  if (code && PLACEMENT_ERROR_CODES.has(code)) return true;
  return details.some(
    (entry) =>
      (typeof entry.field === "string" && PLACEMENT_ERROR_FIELDS.has(entry.field)) ||
      (typeof entry.reason === "string" && PLACEMENT_ERROR_REASONS.has(entry.reason)),
  );
}

export interface SitePlacementSelectProps {
  readonly id: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly hosts: readonly HostDto[];
  readonly nodePools?: readonly NodePoolDto[];
  readonly disabled?: boolean;
  readonly error?: string | null;
}

/**
 * Shared target server / node pool selector for administrator site creation flows.
 * Renders a native select with automatic placement, active pools, and schedulable worker hosts.
 */
export function SitePlacementSelect({
  id,
  value,
  onChange,
  hosts,
  nodePools = [],
  disabled = false,
  error = null,
}: SitePlacementSelectProps) {
  const t = useMessages().admin.sites;
  const workerHosts = schedulableWorkerHosts(hosts);
  const pools = activePlacementPools(nodePools);
  const noteId = `${id}-note`;

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t.placementLabel}</Label>
      <NativeSelect
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={noteId}
      >
        <option value="">{t.placementAuto}</option>
        {pools.length > 0 && (
          <optgroup label={t.placementPoolsGroup}>
            {pools.map((pool) => (
              <option key={pool.id} value={`pool:${pool.id}`}>
                {pool.name}
              </option>
            ))}
          </optgroup>
        )}
        {workerHosts.length > 0 && (
          <optgroup label={t.placementHostsGroup}>
            {workerHosts.map((host) => {
              const offline = host.transportMode === "remote-outbound" && host.tunnelConnected === false;
              const label = offline ? format(t.placementOfflineLabel, { hostname: host.hostname }) : host.hostname;
              return (
                <option key={host.id} value={`host:${host.id}`}>
                  {label}
                </option>
              );
            })}
          </optgroup>
        )}
      </NativeSelect>
      {error ? (
        <p id={noteId} className="text-caption text-down" role="alert">
          {error}
        </p>
      ) : (
        <p id={noteId} className="text-caption text-muted">
          {t.placementHint}
        </p>
      )}
    </div>
  );
}
