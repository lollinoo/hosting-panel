import { Inject, Injectable, Optional } from "@nestjs/common";
import { SITE_TYPE_KEYS, isTerminalOperationStatus, redactSensitiveString, type CertProblem, type DnsStatus } from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  domains,
  eq,
  hostAgentHeartbeats,
  hostAllocations,
  hosts,
  inArray,
  latestSiteOperation,
  listEdgeNodes,
  listSiteDomains,
  sites,
  upsertHostAgentHeartbeat,
  type DatabaseClient,
  type DomainRow,
} from "@hosting-panel/database";
import type { CertificateStatusReport, DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { BrandingDomainsService } from "../branding/branding-domains.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DNS_LOOKUP_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import type { DnsLookup } from "./dns-check.js";
import { CERT_REQUEST_TIMEOUT_MS, certificateUsable, dnsCheckDue, evaluateDns, failedRetryAt, nextDnsCheckAt, notLaterThan, orderGapPassed, retryAfterOrderGap, routesPending } from "./domain-policy.js";
import { enqueueSiteDomainsOperation } from "./site-domains-applier.js";

const FAILURE_WINDOW_MS = 10 * 60_000;
const FAILED_APPLY_BACKOFF_MS = 10 * 60_000;

interface ManagedSite {
  readonly id: string;
  readonly organizationId: string;
  readonly hostId: string;
  readonly targetIpv4s: readonly string[];
  /** Deploying or in maintenance: only failed orders are classified, nothing else moves. */
  readonly busy: boolean;
}

function evaluateDnsAgainstTargets(
  observed: { a: readonly string[]; aaaa: readonly string[] },
  targetIpv4s: readonly string[],
): DnsStatus {
  if (targetIpv4s.length <= 1) {
    return evaluateDns(observed, targetIpv4s[0] ?? "");
  }
  if (observed.a.length === 0) return "not_found";
  const allowed = new Set(targetIpv4s);
  if (observed.a.some((ip) => !allowed.has(ip))) return "points_elsewhere";
  if (observed.aaaa.length > 0) return "ipv6_conflict";
  return "ok";
}

/**
 * Every 60 s: DNS checks, certificate state from the proxy's store, and a route apply when the
 * plan changed. Both entry points share one promise chain, so two runs never touch the same rows.
 */
@Injectable()
export class DomainReconcilerService {
  #stopped = false;
  #timer: NodeJS.Timeout | null = null;
  #serial: Promise<unknown> = Promise.resolve();
  /** A full pass queued and not started yet: a call meanwhile joins it, so a long pass is followed by one pass, not one per tick. */
  #waitingPass: Promise<void> | null = null;
  // shortcut: in memory, so after a restart a renewal failure logged <10 min before a renewal can
  // raise the problem again until the next certificate; upgrade with a stored serial + seen-at column.
  readonly #certSeenAt = new Map<string, number>();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(DNS_LOOKUP_TOKEN) private readonly dns: DnsLookup,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(BrandingDomainsService) private readonly brandingDomains?: BrandingDomainsService,
  ) {}

  public startBackgroundLoop(): void {
    const intervalMs = this.config.domainReconcileIntervalMs;
    if (this.#stopped || this.#timer || !intervalMs || intervalMs <= 0) return;
    const ttlMs = loopLeaseTtlMs(intervalMs);
    this.#timer = setInterval(() => {
      if (this.#stopped) return;
      void runWithLeaderIfEnabled(
        this.leader,
        "loop:domain-reconciler",
        ttlMs,
        () => (this.#stopped ? undefined : this.reconcileOnce()),
      ).catch(() => undefined);
    }, intervalMs);
    this.#timer.unref();
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#serial;
  }

  /** A call while a full pass waits joins that pass. Without a time, the pass takes it when it starts, not when it was queued. */
  public reconcileOnce(now?: Date): Promise<void> {
    if (this.#waitingPass !== null) return this.#waitingPass;
    const pass = this.#queue(() => {
      this.#waitingPass = null;
      // A pass that waited through a stop never starts: the stop does not run the passes behind the running one.
      if (this.#stopped) return Promise.resolve();
      return this.#run(null, now ?? new Date(), () => false);
    });
    this.#waitingPass = pass;
    return pass;
  }

  /** `forceDnsIds` looks those domains up now even when not due; `forceDnsCheck` does it for every domain. */
  public reconcileSite(
    siteId: string,
    now: Date,
    opts: { forceDnsCheck?: boolean; forceDnsIds?: readonly string[] } = {},
  ): Promise<void> {
    const force = (id: string) => opts.forceDnsCheck === true || (opts.forceDnsIds?.includes(id) ?? false);
    return this.#queue(() => this.#run(siteId, now, force));
  }

  #queue(work: () => Promise<void>): Promise<void> {
    const run = this.#serial.then(work);
    this.#serial = run.catch(() => undefined);
    return run;
  }

  async #run(onlySiteId: string | null, now: Date, forceDns: (domainId: string) => boolean): Promise<void> {
    if (this.config.runtimeBackend === "disabled") return;
    if (!onlySiteId) await this.brandingDomains?.reconcile().catch(() => undefined);
    const db = this.dbClient.db;
    const rows = await db
      .select({
        id: sites.id,
        organizationId: sites.organizationId,
        hostId: hosts.id,
        ipv4Address: hosts.ipv4Address,
        publicIpv4: hosts.publicIpv4,
        clusterId: hosts.clusterId,
        nodeRoles: hosts.nodeRoles,
        transportMode: hosts.transportMode,
        networkExposure: hosts.networkExposure,
        status: sites.status,
      })
      .from(sites)
      .innerJoin(hostAllocations, eq(hostAllocations.id, sites.hostAllocationId))
      .innerJoin(hosts, eq(hosts.id, hostAllocations.hostId))
      .where(
        and(
          inArray(sites.siteType, [...SITE_TYPE_KEYS]),
          ...(onlySiteId ? [eq(sites.id, onlySiteId)] : []),
        ),
      );
    const edgeIpsByCluster = new Map<string, readonly string[]>();
    const loadEdgeIps = async (clusterId: string): Promise<readonly string[]> => {
      const cached = edgeIpsByCluster.get(clusterId);
      if (cached) return cached;
      const edgeHosts = (await listEdgeNodes(db, clusterId)).filter(
        (edge) => edge.networkExposure !== "nat-outbound",
      );
      const ips = [
        ...new Set(
          edgeHosts
            .map((edge) => edge.publicIpv4?.trim() || edge.ipv4Address)
            .filter((ip) => ip.length > 0),
        ),
      ];
      edgeIpsByCluster.set(clusterId, ips);
      return ips;
    };
    const managed: ManagedSite[] = [];
    for (const { status, ipv4Address, publicIpv4, clusterId, nodeRoles, transportMode, networkExposure, ...r } of rows) {
      let targetIpv4s: readonly string[] = [publicIpv4?.trim() || ipv4Address];
      // Worker-only hosts, NAT-outbound workers, remote workers, and multi-Edge clusters resolve DNS against cluster public Edge nodes.
      if (clusterId !== null) {
        const edgeIps = await loadEdgeIps(clusterId);
        if (
          edgeIps.length > 0 &&
          (!nodeRoles.includes("edge") ||
            networkExposure === "nat-outbound" ||
            transportMode === "remote-outbound" ||
            edgeIps.length > 1)
        ) {
          targetIpv4s = edgeIps;
        }
      }
      managed.push({
        ...r,
        targetIpv4s,
        busy: status === "deploying" || status === "maintenance",
      });
    }

    for (const site of managed.filter((s) => !s.busy)) {
      if (onlySiteId) await this.#checkDns(site, now, forceDns);
      else await this.#checkDns(site, now, forceDns).catch(() => undefined);
    }

    const computeFailuresSince = async (targetSites: readonly ManagedSite[]): Promise<Date> => {
      const requestedAt = (
        targetSites.length === 0
          ? []
          : await db
              .select({ at: domains.certRequestedAt })
              .from(domains)
              .where(and(inArray(domains.siteId, targetSites.map((s) => s.id)), eq(domains.certStatus, "requested")))
      )
        // An order stamped later than now (a clock that was ahead) counts as placed now: its failures are asked for from now.
        .map((r) => (r.at ? notLaterThan(r.at, now).getTime() : undefined))
        .filter((t): t is number => t !== undefined);
      return new Date(requestedAt.length > 0 ? Math.min(...requestedAt) : now.getTime() - FAILURE_WINDOW_MS);
    };

    const sitesByHost = new Map<string, ManagedSite[]>();
    for (const site of managed) {
      const list = sitesByHost.get(site.hostId);
      if (list) list.push(site);
      else sitesByHost.set(site.hostId, [site]);
    }

    const resolvedByHost = new Map<string, ResolvedSiteExecutor | null>();
    for (const hostId of sitesByHost.keys()) {
      if (!this.nodeRouter) {
        resolvedByHost.set(hostId, { hostId, isRemote: false, executor: this.executor });
        continue;
      }
      try {
        resolvedByHost.set(
          hostId,
          await this.nodeRouter.resolveHostExecutor(hostId, { requireAvailable: false }),
        );
      } catch {
        // Isolate unresolvable / revoked worker hosts from healthy hosts.
        resolvedByHost.set(hostId, null);
      }
    }

    // On a full pass, probe local panel_certificate once and reuse that report for local sites.
    // On a single-site pass where the site does not exist, preserve the legacy certificate-status probe.
    let localReport: CertificateStatusReport | null = null;
    if (onlySiteId === null) {
      const localSites: ManagedSite[] = [];
      for (const [hostId, hostSites] of sitesByHost) {
        const resolved = resolvedByHost.get(hostId);
        if (resolved && !resolved.isRemote && resolved.executor === this.executor) {
          localSites.push(...hostSites);
        }
      }
      const localFailuresSince = await computeFailuresSince(localSites);
      try {
        localReport = await this.executor.getCertificateStatus({
          failuresSince: localFailuresSince.toISOString(),
        });
      } catch {
        // Steps 3 and 4 wait for the next pass; the stored panel certificate keeps its date.
        await db
          .update(hostAgentHeartbeats)
          .set({ status: "offline", updatedAt: now })
          .where(eq(hostAgentHeartbeats.component, "panel_certificate"));
      }
      if (localReport?.readable) {
        await this.#storePanelCertificate(localReport);
      }
    } else if (managed.length === 0) {
      await this.executor
        .getCertificateStatus({ failuresSince: new Date(now.getTime() - FAILURE_WINDOW_MS).toISOString() })
        .catch(() => undefined);
      return;
    }

    if (managed.length === 0) return;

    let enqueued = false;
    for (const [hostId, hostSites] of sitesByHost) {
      const resolved = resolvedByHost.get(hostId);
      if (!resolved) continue;

      let report: CertificateStatusReport | null;
      if (onlySiteId === null && !resolved.isRemote && resolved.executor === this.executor) {
        report = localReport;
      } else {
        if (resolved.executor.isRuntimeAvailable === false) continue;
        const failuresSince = await computeFailuresSince(hostSites);
        try {
          report = await resolved.executor.getCertificateStatus({
            failuresSince: failuresSince.toISOString(),
          });
        } catch {
          // Isolate unreachable / offline workers from healthy hosts.
          continue;
        }
      }
      if (!report) continue;

      for (const site of hostSites) {
        const work = async () => {
          // On remote workers without local ACME (panel === null), keep centralized broker certs intact.
          if (!resolved.isRemote || report.acmeEnabled) {
            await this.#updateCertificates(site, now, report);
          }
          if (site.busy) return;
          let effectiveAcmeEnabled = report.acmeEnabled;
          if (resolved.isRemote && !effectiveAcmeEnabled) {
            const siteRows = await listSiteDomains(db, site.id);
            effectiveAcmeEnabled = siteRows.some((r) => r.certMode === "acme" && certificateUsable(r, now));
          }
          enqueued = (await this.#applyIfChanged(site, now, effectiveAcmeEnabled)) || enqueued;
        };
        if (onlySiteId) await work();
        else await work().catch(() => undefined);
      }
    }
    if (enqueued) this.outboxWorker.triggerAsync();
  }

  /** Stores the panel certificate's end date, read on every full pass, also with no site. */
  async #storePanelCertificate(report: CertificateStatusReport): Promise<void> {
    const db = this.dbClient.db;
    const allHosts = await db
      .select({ id: hosts.id, hostname: hosts.hostname, transportMode: hosts.transportMode })
      .from(hosts);
    const host = allHosts.find((h) => h.transportMode === "local-uds") ?? allHosts[0];
    if (!host) return;
    await upsertHostAgentHeartbeat(db, {
      hostId: host.id,
      component: "panel_certificate",
      status: "online",
      version: "1",
      telemetrySnapshot: { hostname: host.hostname, notAfter: report.certificates.find((c) => c.hostname === host.hostname)?.notAfter ?? null },
    });
  }

  async #checkDns(site: ManagedSite, now: Date, force: (domainId: string) => boolean): Promise<void> {
    const db = this.dbClient.db;
    for (const row of await listSiteDomains(db, site.id)) {
      if (!force(row.id) && !dnsCheckDue(row, now)) continue;
      let observed = { a: [] as string[], aaaa: [] as string[] };
      let status: DnsStatus;
      try {
        observed = await this.dns.lookup(row.hostname);
        status = evaluateDnsAgainstTargets(observed, site.targetIpv4s);
      } catch {
        status = "lookup_failed";
      }
      await db
        .update(domains)
        .set({
          dnsStatus: status,
          dnsObserved: observed,
          dnsCheckedAt: now,
          dnsAttempts: status === "ok" ? 0 : row.dnsAttempts + 1,
          dnsNextCheckAt: nextDnsCheckAt(now, status, row.dnsAttempts),
          updatedAt: now,
        })
        .where(eq(domains.id, row.id));
    }
  }

  async #updateCertificates(site: ManagedSite, now: Date, report: CertificateStatusReport): Promise<void> {
    // CP-01: an unreadable or half-written store never moves a certificate state.
    if (!report.readable) return;
    const stored = new Map(report.certificates.map((c) => [c.hostname, c]));

    for (const row of await listSiteDomains(this.dbClient.db, site.id)) {
      // Manual certificates are owned by the TLS applier: no order, no status rewrite.
      if (row.certMode === "manual") continue;
      // An order time later than now (a clock that ran ahead) is read as now and stored as now, in any state, so the
      // 15-minute gap ends 15 minutes later instead of waiting for the clock. A failed row's retry time moves to the end
      // of that gap when it is earlier, so the page does not promise a time that has passed (#298).
      if (row.certRequestedAt && row.certRequestedAt > now) {
        const retryAt = row.certStatus === "failed" ? retryAfterOrderGap(row.certRetryAt, now) : row.certRetryAt;
        await this.#transition(row, { certRequestedAt: now, ...(retryAt === row.certRetryAt ? {} : { certRetryAt: retryAt }) }, now);
        row.certRequestedAt = now;
        row.certRetryAt = retryAt;
      }
      const cert = stored.get(row.hostname);
      // A busy site's failing name must lose its resolver, or every proxy reload re-orders it.
      if (site.busy && (row.certStatus !== "requested" || cert)) continue;
      const failures = report.failures
        .filter((f) => f.hostname === row.hostname)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      // DNS-01 needs no A record, only the proxy's DNS resolver.
      const dnsReady = row.certChallenge === "dns-01" ? report.dnsChallenge === true : row.dnsStatus === "ok";

      if (cert) {
        const expiresAt = new Date(cert.notAfter);
        // A new certificate always brings a new expiry: that stands in for the serial, which is not stored.
        const isNew = row.certStatus !== "active" || row.certExpiresAt?.getTime() !== expiresAt.getTime();
        if (isNew) {
          const ok = await this.#transition(row, {
            certStatus: "active",
            certExpiresAt: expiresAt,
            certTrusted: report.trusted,
            certProblem: null,
            certAttempts: 0,
            certRetryAt: null,
          }, now);
          if (ok) {
            this.#certSeenAt.set(row.id, now.getTime());
            await this.#audit(site, "site.certificate.issued", {
              hostname: row.hostname,
              serialNumber: cert.serialNumber,
              expiresAt: expiresAt.toISOString(),
            });
          }
          continue;
        }
        const seenAt = this.#certSeenAt.get(row.id) ?? 0;
        const renewFailure = failures.find((f) => f.kind === "renew" && Date.parse(f.at) > seenAt);
        const problem = renewFailure?.problem ?? row.certProblem;
        if (problem !== row.certProblem || report.trusted !== row.certTrusted) {
          await this.#transition(row, { certProblem: problem, certTrusted: report.trusted }, now);
        }
        continue;
      }

      if (row.certStatus === "active") {
        // The store lost it (e.g. a CA switch): Traefik re-obtains it under the same resolver.
        await this.#transition(row, { certStatus: "requested", certRequestedAt: now }, now);
        continue;
      }

      if (row.certStatus === "requested") {
        const since = row.certRequestedAt?.getTime() ?? 0;
        const failure = failures.find((f) => Date.parse(f.at) >= since);
        if (failure) {
          await this.#fail(site, row, failure.problem, failure.detail, now);
        } else if (
          now.getTime() - since >= CERT_REQUEST_TIMEOUT_MS &&
          // CP-01: a row whose real certificate is still valid keeps its resolver (e.g. the store lost it).
          !(row.certExpiresAt !== null && row.certExpiresAt > now)
        ) {
          await this.#fail(site, row, "other", "No certificate and no reported failure within 10 minutes", now);
        } else if (!dnsReady && row.certExpiresAt === null) {
          // Only a fresh request is DNS-gated; a re-request of a lost certificate (expiry kept) stays.
          await this.#transition(row, { certStatus: "none" }, now);
        }
        continue;
      }

      const due = row.certStatus === "none" || (row.certRetryAt !== null && row.certRetryAt <= now);
      // At most one order per 15 min, even when DNS flaps and requested→none is followed by "Check now".
      const gapOk = orderGapPassed(row.certRequestedAt, now);
      if (due && gapOk && dnsReady && row.status === "active" && report.acmeEnabled) {
        // certExpiresAt null marks a fresh request (see the DNS gate above).
        const ok = await this.#transition(row, { certStatus: "requested", certRequestedAt: now, certExpiresAt: null }, now);
        if (ok) await this.#audit(site, "site.certificate.requested", { hostname: row.hostname, challenge: row.certChallenge });
      }
    }
  }

  async #fail(site: ManagedSite, row: DomainRow, problem: CertProblem, detail: string, now: Date): Promise<void> {
    // Never earlier than a retry already scheduled (within the longest backoff); only "Check now" may bring it forward.
    const retryAt = failedRetryAt(now, problem, row.certAttempts, row.certRetryAt);
    const ok = await this.#transition(row, {
      certStatus: "failed",
      certProblem: problem,
      certAttempts: row.certAttempts + 1,
      certRetryAt: retryAt,
    }, now);
    // Raw ACME text is admin-only (customers lack audit.read), redacted and capped at 1 KiB.
    if (ok) {
      await this.#audit(site, "site.certificate.failed", {
        hostname: row.hostname,
        problem,
        detail: redactSensitiveString(detail).slice(0, 1024),
        challenge: row.certChallenge,
      });
    }
  }

  /** Guarded on the state we read: zero rows means another writer won, and the change is dropped. */
  async #transition(row: DomainRow, set: Partial<typeof domains.$inferInsert>, now: Date): Promise<boolean> {
    const updated = await this.dbClient.db
      .update(domains)
      .set({ ...set, updatedAt: now })
      .where(and(eq(domains.id, row.id), eq(domains.certStatus, row.certStatus)))
      .returning({ id: domains.id });
    return updated.length > 0;
  }

  #audit(site: ManagedSite, action: string, details: Record<string, unknown>) {
    return appendAuditEvent(this.dbClient.db, {
      actorId: null,
      actorType: "system",
      organizationId: site.organizationId,
      action,
      targetType: "site",
      targetId: site.id,
      details,
    });
  }

  /** Returns true when a site.domains run was queued. */
  async #applyIfChanged(site: ManagedSite, now: Date, acmeEnabled: boolean): Promise<boolean> {
    const db = this.dbClient.db;
    const [current] = await db.select().from(sites).where(eq(sites.id, site.id)).limit(1);
    if (!current || !routesPending(await listSiteDomains(db, site.id), now, current, acmeEnabled)) return false;
    const last = await latestSiteOperation(db, { siteId: site.id, kind: "site.domains" });
    if (last && !isTerminalOperationStatus(last.status)) return false;
    const lastEnded = last?.completedAt ?? last?.updatedAt;
    if (last?.status === "failed" && lastEnded && now.getTime() - lastEnded.getTime() < FAILED_APPLY_BACKOFF_MS) {
      return false;
    }
    try {
      await enqueueSiteDomainsOperation(db, {
        organizationId: site.organizationId,
        siteId: site.id,
        targetHostId: site.hostId,
      });
      return true;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "RESOURCE_LOCKED") return false; // The next pass retries.
      throw err;
    }
  }
}
