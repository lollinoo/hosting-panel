import { randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  BRANDING_TXT_PREFIX, PLATFORM_OPS_ORG_ID, type BrandingDomainDto,
} from "@hosting-panel/contracts";
import {
  and, appendAuditEvent, assertNoManualCapture, customerBrandingDomains as domains, eq, gt, hosts,
  isNotNull, isNull, listPublishedHostnames, not, organizations, retiringBrandingDomains, sql, TlsCoverageError,
  type DatabaseClient, type DatabaseExecutor, type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import type { DnsLookup } from "../sites/dns-check.js";
import { evaluateDns } from "../sites/domain-policy.js";
import { DATABASE_CLIENT_TOKEN, DNS_LOOKUP_TOKEN, DOCKER_EXECUTOR_TOKEN } from "../tokens.js";

/** Take this before the organization row so withdrawal cannot race an older publication. */
export function lockBrandingRoutes(tx: DatabaseExecutor) {
  return tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('hp.branding_domains'))`);
}

const liveCustomer = and(isNull(organizations.deletedAt), eq(organizations.status, "active"));
const activeDomain = and(
  eq(domains.status, "active"), gt(domains.expiresAt, sql`now()`),
  gt(domains.checkedAt, sql`now() - interval '15 minutes'`),
);

/** Login and outgoing links share the same expiry and freshness checks. */
export async function activeBrandingDomain(db: HostingPanelDatabase, orgId: string): Promise<string | null> {
  const [row] = await db.select({ hostname: domains.hostname }).from(domains)
    .innerJoin(organizations, eq(organizations.id, domains.organizationId))
    .where(and(eq(domains.organizationId, orgId), liveCustomer, activeDomain));
  return row?.hostname ?? null;
}

export async function brandingDomainOrganization(db: HostingPanelDatabase, hostname: string): Promise<string | null> {
  const [row] = await db.select({ orgId: domains.organizationId }).from(domains)
    .innerJoin(organizations, eq(organizations.id, domains.organizationId))
    .where(and(eq(domains.hostname, hostname.toLowerCase()), liveCustomer, activeDomain));
  return row?.orgId ?? null;
}

export function unavailableBrandingDomains(db: HostingPanelDatabase) {
  return db.select({ hostname: domains.hostname, organizationId: domains.organizationId }).from(domains)
    .innerJoin(organizations, eq(organizations.id, domains.organizationId))
    .where(and(liveCustomer, isNotNull(domains.checkedAt), not(activeDomain!)));
}

const missing = () => new ControlPlaneError("NOT_FOUND", "Customer or domain not found.");
const taken = () => new ControlPlaneError("DOMAIN_CONFLICT", "This hostname is already in use.");
const customer = (orgId: string) => and(eq(organizations.id, orgId), isNull(organizations.deletedAt));
type Domain = typeof domains.$inferSelect;

@Injectable()
export class BrandingDomainsService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly client: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(DNS_LOOKUP_TOKEN) private readonly dns: DnsLookup,
  ) {}

  async #target(): Promise<string> {
    // The installer and restore command use the recorded address for HP_PANEL_IPV4.
    const [host] = await this.client.db.select({ ip: hosts.ipv4Address }).from(hosts)
      .where(eq(hosts.transportMode, "local-uds")).limit(1);
    return host?.ip ?? "";
  }

  public async get(orgId: string): Promise<BrandingDomainDto | null> {
    const [row] = await this.client.db.select({ domain: domains, active: sql<boolean>`${activeDomain} AND ${liveCustomer}` })
      .from(organizations).leftJoin(domains, eq(domains.organizationId, organizations.id)).where(customer(orgId));
    if (!row || orgId === PLATFORM_OPS_ORG_ID) throw missing();
    if (!row.domain) return null;
    const { hostname, txtValue, status, problem, checkedAt, expiresAt } = row.domain;
    const stale = status === "active" && !row.active;
    return {
      hostname, target: await this.#target(), txtName: BRANDING_TXT_PREFIX + hostname, txtValue,
      status: stale ? "suspended" : status, problem: stale ? "unavailable" : problem,
      checkedAt: checkedAt?.toISOString() ?? null, expiresAt: expiresAt?.toISOString() ?? null,
    };
  }

  public async configure(orgId: string, change: { hostname: string } | { txtValue: string }, actorId: string): Promise<BrandingDomainDto | null> {
    const hostname = "hostname" in change ? change.hostname : null;
    const central = process.env["HP_CONTROL_PLANE_PUBLIC_URL"];
    if (hostname && central && URL.parse(central)?.hostname === hostname) throw taken();
    const removed = await this.client.db.transaction(async (tx) => {
      await lockBrandingRoutes(tx);
      const [org] = await tx.select({ id: organizations.id }).from(organizations).where(customer(orgId)).for("update");
      if (!org || orgId === PLATFORM_OPS_ORG_ID) throw missing();
      const [old] = await tx.select().from(domains).where(eq(domains.organizationId, orgId));
      if ((old?.hostname ?? null) === hostname) return false;
      // A stale tab must not replace a new assignment, even if it uses the same hostname.
      if (old && (!("txtValue" in change) || change.txtValue !== old.txtValue)) {
        throw new ControlPlaneError("RESOURCE_LOCKED", "Domain changed. Reload the editor.");
      }
      try {
        // Match site and stack writers: TLS state before either hostname lock.
        if (hostname) await assertNoManualCapture(tx, orgId, [hostname]);
        if (old) await tx.delete(domains).where(eq(domains.organizationId, orgId));
        if (hostname) {
          await tx.insert(domains).values({ organizationId: orgId, hostname, txtValue: randomBytes(24).toString("hex") });
          if ((await listPublishedHostnames(tx, [hostname])).length) throw taken();
        }
      } catch (error) {
        const e = error as { code?: string; cause?: { code?: string } };
        if (e.code === "23505" || e.cause?.code === "23505" || error instanceof TlsCoverageError) throw taken();
        throw error;
      }
      await appendAuditEvent(tx, {
        actorId, organizationId: orgId, action: hostname ? "admin.branding.domain.configure" : "admin.branding.domain.disable",
        targetType: "organization", targetId: orgId, details: { hostname, previous: old?.hostname ?? null },
      });
      return Boolean(old);
    });
    if (removed) this.withdraw();
    return this.get(orgId);
  }

  /** Access is already revoked in the database. The regular pass retries an unavailable executor. */
  public withdraw(): void {
    void this.reconcile().catch(() => undefined);
  }

  public async verify(orgId: string): Promise<BrandingDomainDto | null> {
    if (!await this.get(orgId)) throw missing();
    await this.reconcile();
    return this.get(orgId);
  }

  async #check(row: Domain, target: string): Promise<Domain["problem"]> {
    try {
      if (!this.dns.lookupTxt || !target) return "unavailable";
      const proof = await this.dns.lookupTxt(BRANDING_TXT_PREFIX + row.hostname);
      if (!proof.includes(row.txtValue)) return "ownership";
      return evaluateDns(await this.dns.lookup(row.hostname), target) === "ok" ? null : "destination";
    } catch {
      return "unavailable";
    }
  }

  /** Send only names that passed both DNS checks. An empty set withdraws routes left by deleted customers. */
  public async reconcile(): Promise<void> {
    const target = await this.#target();
    if (!target) return;
    await this.client.db.transaction(async (tx) => {
      await lockBrandingRoutes(tx);
      const rows = await tx.select({ domain: domains, live: sql<boolean>`${liveCustomer}` }).from(domains)
        .innerJoin(organizations, eq(organizations.id, domains.organizationId));
      // Leave installations without dedicated domains read-only. Suspensions and pending withdrawals still need a sync.
      if (!rows.length && !(await tx.select().from(retiringBrandingDomains).limit(1)).length) return;
      const checks = await Promise.all(rows.filter((row) => row.live).map(async ({ domain }) => ({
        domain, problem: await this.#check(domain, target),
      })));
      const hostnames = checks.filter((c) => !c.problem).map((c) => c.domain.hostname);
      const certs = await this.executor.syncBrandingRoutes?.({ hostnames, target }).catch(() => null);
      if (certs) await tx.delete(retiringBrandingDomains);
      const expiries = new Map(certs?.map((c) => [c.hostname, new Date(c.expiresAt)]));
      const checkedAt = new Date();
      for (const { domain, problem: dnsProblem } of checks) {
        const { hostname, organizationId, txtValue } = domain;
        const expiresAt = expiries.get(hostname);
        const valid = !dnsProblem && expiresAt && expiresAt > checkedAt;
        const problem = dnsProblem ?? (valid ? null : certs ? "certificate" : "unavailable");
        const status = valid ? "active" : domain.status === "pending" ? "pending" : "suspended";
        const [updated] = await tx.update(domains).set({ status, problem, checkedAt, expiresAt: valid ? expiresAt : null })
          .where(eq(domains.txtValue, txtValue)).returning({ id: domains.organizationId });
        if (updated && (status !== domain.status || problem !== domain.problem)) {
          await appendAuditEvent(tx, {
            actorType: "system", organizationId, action: "branding.domain.check", targetType: "organization",
            targetId: organizationId, details: { hostname, status, problem },
          });
        }
      }
    });
  }
}
