import { Inject, Injectable, Optional, type OnModuleDestroy } from "@nestjs/common";
import type { WireguardPeersProbeResult } from "@hosting-panel/contracts";
import { and, eq, hosts, isNotNull, type DatabaseClient } from "@hosting-panel/database";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { QuorumFailoverService } from "./quorum-failover.service.js";

export const DEFAULT_QUORUM_OBSERVER_INTERVAL_MS = 10_000;
export const DEFAULT_WG_HANDSHAKE_FRESH_SECONDS = 90;

export interface QuorumObserverTickResult {
  readonly reportsRecorded: number;
  readonly failoversExecuted: number;
  readonly errors: number;
}

function readErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return undefined;
  }
  const raw = (err as { code?: unknown }).code;
  return typeof raw === "string" ? raw : undefined;
}

function hasFaultDomain(
  host: { readonly faultDomainId: string | null },
): host is { readonly faultDomainId: string } {
  return host.faultDomainId !== null && host.faultDomainId.trim().length > 0;
}

/**
 * Periodically collects independent reachability observations per cluster — Control Plane tunnel
 * status from the `local-uds` witness host and WireGuard handshake probes from enrolled peer
 * `hp-host-agent` daemons — then invokes `QuorumFailoverService.evaluateAndExecuteNodeFailover`.
 */
@Injectable()
export class QuorumObserverLoopService implements OnModuleDestroy {
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #running: Promise<void> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(QuorumFailoverService) private readonly quorumFailover: QuorumFailoverService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
  ) {}

  /** Starts the leader-elected background observer loop when configured with a positive interval. */
  public startBackgroundLoop(
    intervalMs: number = DEFAULT_QUORUM_OBSERVER_INTERVAL_MS,
  ): void {
    if (this.#stopped || this.#timer !== null || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }

    const ttlMs = loopLeaseTtlMs(intervalMs);
    const run = (): void => {
      if (this.#stopped || this.#running !== null) {
        return;
      }
      this.#running = runWithLeaderIfEnabled(
        this.leader,
        "loop:quorum-observer",
        ttlMs,
        (signal) => (this.#stopped ? undefined : this.tick(undefined, signal)),
      )
        .then(() => undefined)
        .catch((err: unknown) => {
          if (this.#stopped) {
            return;
          }
          console.warn(
            JSON.stringify({
              event: "quorum_observer_tick_failed",
              code: readErrorCode(err) ?? "INTERNAL_ERROR",
            }),
          );
        })
        .finally(() => {
          this.#running = null;
        });
    };

    run();
    this.#timer = setInterval(run, intervalMs);
    this.#timer.unref();
  }

  /** Stops the background loop and waits for any in-flight tick to settle. */
  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#running;
  }

  public async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /** Records witness and peer WireGuard observations across eligible clusters and evaluates failover. */
  public async tick(now: Date = new Date(), signal?: AbortSignal): Promise<QuorumObserverTickResult> {
    if (this.#stopped || signal?.aborted) {
      return { reportsRecorded: 0, failoversExecuted: 0, errors: 0 };
    }

    const enrolledHosts = await this.dbClient.db
      .select({
        id: hosts.id,
        clusterId: hosts.clusterId,
        faultDomainId: hosts.faultDomainId,
        status: hosts.status,
        transportMode: hosts.transportMode,
        nodeRoles: hosts.nodeRoles,
        wireguardPublicKey: hosts.wireguardPublicKey,
      })
      .from(hosts)
      .where(and(eq(hosts.enrollmentStatus, "enrolled"), isNotNull(hosts.clusterId)));

    const hostsByCluster = new Map<string, typeof enrolledHosts>();
    for (const host of enrolledHosts) {
      if (!host.clusterId) {
        continue;
      }
      const existing = hostsByCluster.get(host.clusterId);
      if (existing) {
        existing.push(host);
      } else {
        hostsByCluster.set(host.clusterId, [host]);
      }
    }

    const nowSec = Math.floor(now.getTime() / 1000);
    let reportsRecorded = 0;
    let failoversExecuted = 0;
    let errors = 0;

    for (const clusterHosts of hostsByCluster.values()) {
      if (this.#stopped || signal?.aborted) {
        break;
      }

      if (clusterHosts.length < 2) {
        continue;
      }
      const distinctFaultDomains = new Set(
        clusterHosts.filter(hasFaultDomain).map((host) => host.faultDomainId),
      );
      if (distinctFaultDomains.size < 2) {
        continue;
      }

      const eligibleTargets = clusterHosts.filter(
        (host) => host.status === "ready" || host.status === "draining",
      );
      const witnessHosts = clusterHosts.filter(
        (host) =>
          host.status === "ready" && host.transportMode === "local-uds" && hasFaultDomain(host),
      );
      const witnessObservedPairs = new Set<string>();

      // 1. Control Plane Witness observes remote peer tunnel connectivity.
      if (this.nodeRouter) {
        for (const witness of witnessHosts) {
          if (this.#stopped || signal?.aborted) {
            break;
          }
          for (const peer of eligibleTargets) {
            if (this.#stopped || signal?.aborted) {
              break;
            }
            if (peer.id === witness.id || peer.transportMode !== "remote-outbound") {
              continue;
            }
            const needsBoth =
              peer.nodeRoles.includes("worker") || peer.nodeRoles.includes("edge");
            const reachable = needsBoth
              ? this.nodeRouter.isTunnelConnected(peer.id, "docker-executor") &&
                this.nodeRouter.isTunnelConnected(peer.id, "host-agent")
              : this.nodeRouter.isTunnelConnected(peer.id);

            try {
              await this.quorumFailover.recordObserverReport({
                targetHostId: peer.id,
                observerHostId: witness.id,
                observerFaultDomainId: witness.faultDomainId!,
                observedStatus: reachable ? "healthy" : "unreachable",
                now,
              });
              witnessObservedPairs.add(`${witness.id}\0${peer.id}`);
              reportsRecorded += 1;
            } catch {
              errors += 1;
            }
          }
        }
      }

      // 2. Healthy peer observers report WireGuard handshake freshness via hp-host-agent.
      if (this.nodeRouter) {
        const hasLocalWitness = witnessHosts.length > 0;
        const candidateObservers = clusterHosts.filter((host) => {
          if (host.status !== "ready" || !hasFaultDomain(host)) {
            return false;
          }
          if (host.transportMode === "remote-outbound") {
            return this.nodeRouter!.isTunnelConnected(host.id, "host-agent");
          }
          return !hasLocalWitness;
        });

        for (const observer of candidateObservers) {
          if (this.#stopped || signal?.aborted) {
            break;
          }
          let probe: WireguardPeersProbeResult | undefined;
          try {
            const hostAgent = await this.nodeRouter.getHostAgentForHost(observer.id);
            probe = await hostAgent.probeWireguardPeers?.();
          } catch {
            errors += 1;
            continue;
          }

          if (!probe?.available) {
            continue;
          }

          const handshakeByPublicKey = new Map<string, number>();
          let observerHasActiveHandshake = false;
          for (const peerStatus of probe.peers) {
            handshakeByPublicKey.set(peerStatus.publicKey, peerStatus.latestHandshakeEpoch);
            if (peerStatus.latestHandshakeEpoch > 0) {
              observerHasActiveHandshake = true;
            }
          }

          for (const target of eligibleTargets) {
            if (this.#stopped || signal?.aborted) {
              break;
            }
            if (
              target.id === observer.id ||
              target.transportMode === "local-uds" ||
              target.wireguardPublicKey === null ||
              target.wireguardPublicKey.trim().length === 0
            ) {
              continue;
            }
            if (witnessObservedPairs.has(`${observer.id}\0${target.id}`)) {
              continue;
            }
            // Skip targets not present in the observer's WireGuard peer table (e.g. unpeered nat-outbound workers).
            if (!handshakeByPublicKey.has(target.wireguardPublicKey)) {
              continue;
            }

            const latestHandshakeEpoch = handshakeByPublicKey.get(target.wireguardPublicKey) ?? 0;
            // Treat epoch 0 conservatively on a cold mesh where the observer has zero active peer handshakes.
            if (latestHandshakeEpoch === 0 && !observerHasActiveHandshake) {
              continue;
            }
            const healthy =
              latestHandshakeEpoch > 0 &&
              nowSec - latestHandshakeEpoch <= DEFAULT_WG_HANDSHAKE_FRESH_SECONDS;

            try {
              await this.quorumFailover.recordObserverReport({
                targetHostId: target.id,
                observerHostId: observer.id,
                observerFaultDomainId: observer.faultDomainId!,
                observedStatus: healthy ? "healthy" : "unreachable",
                now,
              });
              reportsRecorded += 1;
            } catch {
              errors += 1;
            }
          }
        }
      }

      // 3. Evaluate confirmed quorum node failures for each ready/draining remote target host.
      for (const target of eligibleTargets) {
        if (this.#stopped || signal?.aborted) {
          break;
        }
        // The Control Plane host running this observer loop is alive and must never fence itself.
        if (target.transportMode === "local-uds") {
          continue;
        }
        try {
          const decision = await this.quorumFailover.evaluateAndExecuteNodeFailover({
            targetHostId: target.id,
            now,
          });
          if (decision.confirmedOffline) {
            failoversExecuted += 1;
          }
        } catch {
          errors += 1;
        }
      }
    }

    return { reportsRecorded, failoversExecuted, errors };
  }
}
