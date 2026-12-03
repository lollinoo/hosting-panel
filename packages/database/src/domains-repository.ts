import { randomUUID } from "node:crypto";
import { and, asc, eq, or, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "./client.js";
import { domains, sites, tlsCertificateVersions } from "./schema.js";

export type DomainRow = typeof domains.$inferSelect;

/** What a manual domain shows of its certificate version: the owning certificate and the last apply problem. */
export type DomainManualTlsRow = {
  domainId: string;
  certificateId: string;
  versionId: string;
  lastErrorCode: typeof tlsCertificateVersions.$inferSelect.lastErrorCode;
};

export function listSiteDomains(db: DatabaseExecutor, siteId: string): Promise<DomainRow[]> {
  return db.select().from(domains).where(eq(domains.siteId, siteId)).orderBy(asc(domains.hostname));
}

/**
 * The given names (lower case) that a site's published route file still serves: `sites.applied_routes` is that file as
 * the executor last accepted it. A removed address leaves the site's list at once but its name stays here until a file
 * without it is published, so every claim on a name asks this after it has looked at the address rows (a removal that
 * lands in between is then seen by one of the two). A site that never published a file holds nothing.
 */
export async function listPublishedHostnames(db: DatabaseExecutor, names: readonly string[]): Promise<string[]> {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  if (wanted.size === 0) return [];
  const published = await db
    .select({ routes: sites.appliedRoutes })
    .from(sites)
    .where(or(...[...wanted].map((name) => sql`${sites.appliedRoutes} @> ${JSON.stringify([{ hostname: name }])}::jsonb`)));
  const held = new Set<string>();
  for (const { routes } of published) {
    for (const route of routes ?? []) {
      const name = route.hostname.toLowerCase();
      if (wanted.has(name)) held.add(name);
    }
  }
  return [...held];
}

/** One row per manual domain of the site; the composite FK on `domains` guarantees the version exists in the same organization. */
export function listSiteManualTls(db: DatabaseExecutor, siteId: string): Promise<DomainManualTlsRow[]> {
  return db
    .select({
      domainId: domains.id,
      certificateId: tlsCertificateVersions.certificateId,
      versionId: tlsCertificateVersions.id,
      lastErrorCode: tlsCertificateVersions.lastErrorCode,
    })
    .from(domains)
    .innerJoin(tlsCertificateVersions, eq(tlsCertificateVersions.id, domains.manualCertificateVersionId))
    .where(and(eq(domains.siteId, siteId), eq(domains.certMode, "manual")));
}

export async function insertSiteDomains(
  db: DatabaseExecutor,
  input: { siteId: string; organizationId: string; hostnames: readonly string[]; routed: boolean },
): Promise<DomainRow[]> {
  if (input.hostnames.length === 0) return [];
  return db
    .insert(domains)
    .values(
      input.hostnames.map((hostname) => ({
        id: `dom_${randomUUID().replace(/-/g, "")}`,
        siteId: input.siteId,
        organizationId: input.organizationId,
        hostname,
        status: input.routed ? ("active" as const) : ("pending" as const),
      })),
    )
    .returning();
}
