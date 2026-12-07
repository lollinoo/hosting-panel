import {
  DEFAULT_PHP_VERSION,
  resolveWordpressImage,
  type ErrorCode,
  type OperationKind,
  WORDPRESS_SITE_TYPE,
} from "@hosting-panel/contracts";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import { encryptedSecrets, operations, resourceGrants, serviceInstances, serviceTemplates, siteDatabases, sites, siteSftpUsers, tlsCertificates } from "./schema.js";
import { decryptSecretAesGcm, encryptSecretAesGcm } from "./secrets-crypto.js";
import { assertSiteLimitAvailable } from "./site-limit.js";
import { ensureBuiltInSiteTemplates } from "./site-templates-repository.js";
import { assertSiteMovable } from "./tls-coverage.js";

export const WORDPRESS_TEMPLATE_ID = WORDPRESS_SITE_TYPE.templateId;

function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: "NOT_FOUND" satisfies ErrorCode });
}

export async function ensureWordpressTemplate(db: DatabaseExecutor): Promise<void> {
  const defaultImage = resolveWordpressImage(DEFAULT_PHP_VERSION);
  await db
    .insert(serviceTemplates)
    .values({
      id: WORDPRESS_TEMPLATE_ID,
      name: "WordPress",
      slug: "site-wordpress",
      category: "site",
      defaultImage,
      defaultPort: 80,
      approvedForDedicated: true,
    })
    .onConflictDoUpdate({ target: serviceTemplates.id, set: { defaultImage, updatedAt: new Date() } });
  await ensureBuiltInSiteTemplates(db);
}

export type SiteDatabaseRow = typeof siteDatabases.$inferInsert;

export async function insertSiteDatabase(tx: DatabaseExecutor, row: SiteDatabaseRow) {
  const [inserted] = await tx.insert(siteDatabases).values(row).returning();
  return inserted!;
}

export function listSiteDatabases(
  db: DatabaseExecutor,
  input: { organizationId: string; siteId: string },
) {
  return db
    .select()
    .from(siteDatabases)
    .where(and(eq(siteDatabases.organizationId, input.organizationId), eq(siteDatabases.siteId, input.siteId)));
}

/** By resource id only, so it still works right after an ownership move. */
export async function latestSiteOperation(
  db: DatabaseExecutor,
  input: { siteId: string; kind: OperationKind },
) {
  const [row] = await db
    .select()
    .from(operations)
    .where(and(eq(operations.resourceId, input.siteId), eq(operations.kind, input.kind)))
    .orderBy(desc(operations.submittedAt), desc(operations.id))
    .limit(1);
  return row ?? null;
}

export interface MoveSiteInput {
  readonly siteId: string;
  readonly fromOrganizationId: string;
  readonly toOrganizationId: string;
  readonly toHostAllocationId: string;
  readonly masterKey: string;
}

/**
 * Moves a site and everything it owns (children via ON UPDATE CASCADE, secrets re-encrypted
 * under the new AAD, all its operations including a running one) in one transaction. Refused with
 * CERTIFICATE_IN_USE (T9) while a domain uses a manual certificate or a manual certificate of another organization
 * covers one of its hostnames, and with QUOTA_EXCEEDED (SiteLimitReachedError) when the destination is at its site limit.
 * Lock order: destination organization row, then site row, then the site's domain rows (`assertSiteMovable`), then the
 * TLS publish state (`assertNoForeignManualCoverage`).
 */
export async function moveSiteToOrganizationTransactional(
  db: HostingPanelDatabase,
  input: MoveSiteInput,
): Promise<void> {
  const { siteId, fromOrganizationId: from, toOrganizationId: to, masterKey } = input;
  await db.transaction(async (tx) => {
    // The destination's site limit, under its organization row lock (taken before the site row lock).
    await assertSiteLimitAvailable(tx, to);

    const [site] = await tx
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.organizationId, from)))
      .for("update");
    if (!site) throw notFound(`Site '${siteId}' not found in organization '${from}'`);

    await assertSiteMovable(tx, { siteId, toOrganizationId: to });
    // The provenance FK (site, organization) is ON UPDATE NO ACTION: detach the certificates created for this site.
    await tx.update(tlsCertificates).set({ createdForSiteId: null }).where(eq(tlsCertificates.createdForSiteId, siteId));

    const secrets = await tx.select().from(encryptedSecrets).where(eq(encryptedSecrets.siteId, siteId));
    const plain = secrets.map((row) => ({
      id: row.id,
      secretKey: row.secretKey,
      value: decryptSecretAesGcm({
        ciphertextBase64: row.ciphertextBase64,
        ivBase64: row.ivBase64,
        authTagBase64: row.authTagBase64,
        masterKey,
        organizationId: from,
        siteId,
        secretKey: row.secretKey,
      }),
    }));

    // SFTP logins belong to the previous owner: drop them instead of cascading organization_id.
    await tx.delete(siteSftpUsers).where(eq(siteSftpUsers.siteId, siteId));

    await tx
      .update(sites)
      .set({ organizationId: to, hostAllocationId: input.toHostAllocationId, updatedAt: new Date() })
      .where(eq(sites.id, siteId));

    for (const secret of plain) {
      const env = encryptSecretAesGcm({
        plaintext: secret.value,
        masterKey,
        organizationId: to,
        siteId,
        secretKey: secret.secretKey,
      });
      await tx
        .update(encryptedSecrets)
        .set({
          ciphertextBase64: env.ciphertextBase64,
          ivBase64: env.ivBase64,
          authTagBase64: env.authTagBase64,
          keyVersion: env.keyVersion,
          updatedAt: new Date(),
        })
        .where(eq(encryptedSecrets.id, secret.id));
    }

    const serviceIds = (
      await tx.select({ id: serviceInstances.id }).from(serviceInstances).where(eq(serviceInstances.siteId, siteId))
    ).map((s) => s.id);
    // Grants belong to the old organization's users: drop them, do not move them.
    await tx.delete(resourceGrants).where(inArray(resourceGrants.resourceId, [siteId, ...serviceIds]));
    await tx
      .update(operations)
      .set({ organizationId: to })
      .where(
        serviceIds.length > 0
          ? or(eq(operations.resourceId, siteId), inArray(operations.resourceId, serviceIds))
          : eq(operations.resourceId, siteId),
      );
  });
}

