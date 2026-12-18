import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appStackBackupCopies,
  appStacks,
  backupTargets,
  clusters,
  createAppStackTransactional,
  createAppTemplate,
  createCluster,
  createDatabaseClient,
  createFaultDomain,
  createNodePool,
  createSiteTransactional,
  enqueueAppStackBackupTransactional,
  enqueueAppStackDownloadTransactional,
  enqueueAppStackOperationTransactional,
  enqueueAppStackResumeTransactional,
  enqueueAppStackTaskRunTransactional,
  ensureTenantBackupKey,
  eq,
  findAppStackHostInfo,
  generateSecretsMasterKeyHex,
  getLatestTenantBackupKey,
  getPolicy,
  getSiteBackup,
  getTenantBackupKeyByVersion,
  hostAllocations,
  hosts,
  insertSiteBackup,
  insertSiteBackupCopies,
  listAppStackBackupCopies,
  listAppStackHostsByStackIds,
  listRetentionCopies,
  listSiteBackupCopies,
  listSiteBackups,
  markSiteRestoreRunning,
  newAppEntityId,
  operations,
  organizations,
  outboxEvents,
  platformInstallations,
  poolAllocations,
  resolveMigrationsDirectory,
  rotateTenantBackupKey,
  setAppStackBackupCopyKeyMetadata,
  setAppStackTaskScheduleTransactional,
  setAppStackVolumeStatusTransactional,
  setPolicyTargets,
  setSiteBackupCopyKeyMetadata,
  settleAppStackBackupAggregate,
  settleAppStackBackupCopy,
  settleSiteBackup,
  settleSiteBackupCopy,
  settleSiteRestore,
  siteBackupCopies,
  siteBackups,
  sql,
  updateAppTemplate,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
  type NewAppStackRevision,
} from "../src/index.js";

const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

function pgErrorCode(err: unknown): string | undefined {
  for (let cur: unknown = err, depth = 0; cur && typeof cur === "object" && depth < 5; depth += 1) {
    const rec = cur as { code?: unknown; cause?: unknown };
    if (typeof rec.code === "string" && rec.code.length > 0) return rec.code;
    cur = rec.cause;
  }
  return undefined;
}

function makeRevision(input: {
  stackId: string;
  organizationId: string;
  hostAllocationId: string;
  templateVersionId: string;
  volumeKeys?: readonly string[];
}): NewAppStackRevision {
  const componentKeys = ["web"];
  const volumeKeys = input.volumeKeys ?? ["data"];
  const revisionId = newAppEntityId("srev");
  const planHash = hex(revisionId);
  return {
    revisionId,
    templateVersionId: input.templateVersionId,
    plan: {
      schemaVersion: 1,
      stackId: input.stackId,
      organizationId: input.organizationId,
      hostAllocationId: input.hostAllocationId,
      templateVersionId: input.templateVersionId,
      revisionId,
      planHash,
      components: componentKeys.map((key) => ({ key, resources: { cpuMilli: 250, memoryBytes: "134217728" } })),
      volumes: volumeKeys.map((key) => ({ key })),
      ingress: [{ componentKey: "web", port: 8080 }],
    },
    planHash,
    componentKeys,
    volumeKeys,
    cpuMilli: 250,
    memoryBytes: 134217728,
    parameters: [{ parameterKey: "title", value: "Test" }],
  };
}

describe("@hosting-panel/database — 0052 migration, tenant copy keys, cross-host restore source & app-stack host routing (FEAT-75)", () => {
  let client: DatabaseClient;
  const db = (): HostingPanelDatabase => client.db;
  const masterKeyHex = generateSecretsMasterKeyHex();
  const masterKeyBuf = Buffer.from(masterKeyHex, "hex");

  const PIN_ID = "pin_f75";
  const ORG_A = "org_f75_a";
  const ORG_B = "org_f75_b";
  const USER_ID = "usr_f75";
  const HOST_LOCAL = "hst_f75_local";
  const HOST_REMOTE = "hst_f75_remote";
  const HOST_NO_POOL = "hst_f75_nopool";
  const ALLOC_LOCAL = "alloc_f75_local";
  const ALLOC_REMOTE = "alloc_f75_remote";
  const ALLOC_NO_POOL = "alloc_f75_nopool";
  const TARGET_LOCAL = `bkt_${"9".repeat(32)}`;

  let clusterId = "";
  let faultDomainId = "";
  let hostPoolId = "";
  let stackPoolId = "";
  let stackPoolAllocId = "";
  let templateVersionId = "";
  let siteId = "";

  const outboxForOperation = async (operationId: string) =>
    (await db().select().from(outboxEvents).where(sql`${outboxEvents.payload}->>'operationId' = ${operationId}`))[0];

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();

    await db().insert(platformInstallations).values({ id: PIN_ID, name: "FEAT-75 Test Platform" });
    await db().insert(users).values({
      id: USER_ID,
      email: "f75@example.test",
      name: "FEAT-75 User",
    });

    const cluster = await createCluster(db(), { name: "EU Prod", slug: "f75-eu-prod" });
    clusterId = cluster.id;
    const fd = await createFaultDomain(db(), {
      clusterId,
      name: "Frankfurt AZ-1",
      slug: "f75-fra-az1",
      providerLabel: "hetzner",
    });
    faultDomainId = fd.id;

    const hostPool = await createNodePool(db(), {
      clusterId,
      name: "Worker Pool A",
      slug: "f75-worker-pool-a",
      isolationPolicy: "shared",
    });
    hostPoolId = hostPool.id;

    const stackPool = await createNodePool(db(), {
      clusterId,
      name: "Dedicated Stack Pool",
      slug: "f75-stack-pool",
      isolationPolicy: "shared",
    });
    stackPoolId = stackPool.id;

    await db().insert(hosts).values([
      {
        id: HOST_LOCAL,
        platformInstallationId: PIN_ID,
        name: "local-node",
        hostname: "local.f75.example",
        ipv4Address: "10.75.0.1",
        clusterId,
        faultDomainId: null,
        nodePoolId: null,
        transportMode: "local-uds",
        enrollmentStatus: "enrolled",
        status: "ready",
        totalCpuMilli: 8000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
      {
        id: HOST_REMOTE,
        platformInstallationId: PIN_ID,
        name: "remote-worker",
        hostname: "remote-1.f75.example",
        ipv4Address: "10.75.0.2",
        clusterId,
        faultDomainId,
        nodePoolId: hostPoolId,
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
        status: "ready",
        totalCpuMilli: 8000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
      {
        id: HOST_NO_POOL,
        platformInstallationId: PIN_ID,
        name: "bare-worker",
        hostname: "bare.f75.example",
        ipv4Address: "10.75.0.3",
        clusterId,
        faultDomainId: null,
        nodePoolId: null,
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
        status: "ready",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    ]);

    await db().insert(organizations).values([
      { id: ORG_A, platformInstallationId: PIN_ID, name: "Org F75 A", slug: "org-f75-a" },
      { id: ORG_B, platformInstallationId: PIN_ID, name: "Org F75 B", slug: "org-f75-b" },
    ]);

    await db().insert(hostAllocations).values([
      { id: ALLOC_LOCAL, hostId: HOST_LOCAL, organizationId: ORG_A, status: "active" },
      { id: ALLOC_REMOTE, hostId: HOST_REMOTE, organizationId: ORG_A, status: "active" },
      { id: ALLOC_NO_POOL, hostId: HOST_NO_POOL, organizationId: ORG_A, status: "active" },
    ]);

    stackPoolAllocId = "pal_f75_a";
    await db().insert(poolAllocations).values({
      id: stackPoolAllocId,
      organizationId: ORG_A,
      nodePoolId: stackPoolId,
      status: "active",
    });

    const createdSite = await createSiteTransactional(db(), {
      organizationId: ORG_A,
      hostAllocationId: ALLOC_REMOTE,
      name: "F75 Site",
      slug: "f75-site",
      siteType: "wordpress",
      phpVersion: "8.4",
    });
    siteId = createdSite.site.id;

    const tpl = await createAppTemplate(db(), {
      slug: "f75-app",
      name: "F75 App",
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: {
        source: "f75 source",
        specVersion: 1,
        compiledSchema: {},
        specHash: hex("f75-app"),
      },
    });
    await updateAppTemplate(db(), { templateId: tpl.template.id, enabled: true });
    templateVersionId = tpl.version.id;

    await db().insert(backupTargets).values({ id: TARGET_LOCAL, kind: "local", name: "F75 Local" });
    const defaultPolicy = await getPolicy(db(), "default_site");
    await setPolicyTargets(db(), defaultPolicy.id, [TARGET_LOCAL]);
  }, 120_000);

  afterAll(async () => {
    await client.close();
  });

  it("1. migration 0052 is idempotent and enforces CHECK constraints on site_backup_copies, app_stack_backup_copies, and un-FKed site_backups.restore_source_host_id", async () => {
    const migrationsDir = resolveMigrationsDirectory();
    const migrationFiles = readdirSync(migrationsDir)
      .filter((entry) => entry.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));
    const migration0052Sql = readFileSync(
      path.join(migrationsDir, "0052_backup_copy_tenant_keys.sql"),
      "utf8",
    );

    // Run migrations 0001..0051 on a fresh PGlite instance, then apply 0052 TWICE to prove additive idempotency.
    const pg = new PGlite();
    await pg.waitReady;
    try {
      for (const file of migrationFiles) {
        if (file === "0052_backup_copy_tenant_keys.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }
      await pg.exec(migration0052Sql);
      await pg.exec(migration0052Sql);

      const constraintNames = await pg.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
         WHERE conname IN (
           'chk_site_backup_copies_key_version',
           'chk_site_backup_copies_key_pair',
           'chk_app_stack_backup_copies_key_version',
           'chk_app_stack_backup_copies_key_pair'
         )
         ORDER BY conname ASC`,
      );
      expect(constraintNames.rows.map((r) => r.conname)).toEqual([
        "chk_app_stack_backup_copies_key_pair",
        "chk_app_stack_backup_copies_key_version",
        "chk_site_backup_copies_key_pair",
        "chk_site_backup_copies_key_version",
      ]);
    } finally {
      await pg.close();
    }

    // Verify site_backup_copies CHECK constraints.
    const sb = await insertSiteBackup(db(), {
      siteId,
      kind: "manual",
      status: "running",
      operationId: "op_f75_chk_site",
    });
    await insertSiteBackupCopies(db(), sb.id, "op_f75_chk_site", [
      { targetId: TARGET_LOCAL, priority: 1, required: true },
    ]);
    const [siteCopy] = (await listSiteBackupCopies(db(), [sb.id])).get(sb.id) ?? [];
    expect(siteCopy).toBeDefined();
    expect(siteCopy!.backupKeyVersion).toBeNull();
    expect(siteCopy!.backupKeyOrganizationId).toBeNull();

    // Reject version without organizationId
    await expect(
      db()
        .update(siteBackupCopies)
        .set({ backupKeyVersion: 1, backupKeyOrganizationId: null })
        .where(eq(siteBackupCopies.id, siteCopy!.id)),
    ).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === "23514");

    // Reject organizationId without version
    await expect(
      db()
        .update(siteBackupCopies)
        .set({ backupKeyVersion: null, backupKeyOrganizationId: ORG_A })
        .where(eq(siteBackupCopies.id, siteCopy!.id)),
    ).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === "23514");

    // Reject version < 1 (0 and -1)
    await expect(
      db()
        .update(siteBackupCopies)
        .set({ backupKeyVersion: 0, backupKeyOrganizationId: ORG_A })
        .where(eq(siteBackupCopies.id, siteCopy!.id)),
    ).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === "23514");

    await expect(
      db()
        .update(siteBackupCopies)
        .set({ backupKeyVersion: -2, backupKeyOrganizationId: ORG_A })
        .where(eq(siteBackupCopies.id, siteCopy!.id)),
    ).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === "23514");

    // Accept valid pair (version >= 1, orgId non-null)
    await db()
      .update(siteBackupCopies)
      .set({ backupKeyVersion: 1, backupKeyOrganizationId: ORG_A })
      .where(eq(siteBackupCopies.id, siteCopy!.id));

    // Verify app_stack_backup_copies CHECK constraints.
    const stackId = newAppEntityId("stk");
    const created = await createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_LOCAL,
      templateVersionId,
      name: "F75 Constraint Stack",
      createdBy: USER_ID,
      idempotencyKey: "f75-chk-stack",
      requestHash: hex("f75-chk-stack"),
      deploy: makeRevision({
        stackId,
        organizationId: ORG_A,
        hostAllocationId: ALLOC_LOCAL,
        templateVersionId,
      }),
    });
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.resourceId, stackId));
    await setAppStackVolumeStatusTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      volumeKeys: ["data"],
      status: "present",
    });
    await db()
      .update(appStacks)
      .set({ status: "running", appliedRevisionId: created.stack.desiredRevisionId })
      .where(eq(appStacks.id, stackId));

    const stackBackup = await enqueueAppStackBackupTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      kind: "stack.backup",
      sourceBackupId: null,
      requestedByUserId: USER_ID,
      idempotencyKey: "f75-chk-sbak",
      requestHash: hex("f75-chk-sbak"),
      limited: false,
    });
    const [appCopy] = (await listAppStackBackupCopies(db(), [stackBackup.backup.id])).get(stackBackup.backup.id) ?? [];
    expect(appCopy).toBeDefined();
    expect(appCopy!.backupKeyVersion).toBeNull();
    expect(appCopy!.backupKeyOrganizationId).toBeNull();

    // Reject version without org
    await expect(
      db()
        .update(appStackBackupCopies)
        .set({ backupKeyVersion: 1, backupKeyOrganizationId: null })
        .where(eq(appStackBackupCopies.id, appCopy!.id)),
    ).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === "23514");

    // Reject org without version
    await expect(
      db()
        .update(appStackBackupCopies)
        .set({ backupKeyVersion: null, backupKeyOrganizationId: ORG_A })
        .where(eq(appStackBackupCopies.id, appCopy!.id)),
    ).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === "23514");

    // Reject version < 1
    await expect(
      db()
        .update(appStackBackupCopies)
        .set({ backupKeyVersion: 0, backupKeyOrganizationId: ORG_A })
        .where(eq(appStackBackupCopies.id, appCopy!.id)),
    ).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === "23514");

    // site_backups.restore_source_host_id has NO FK: survives nonexistent/deleted host IDs and settles cleanly.
    const orphanSourceHostId = "hst_deleted_source_node_999";
    await markSiteRestoreRunning(db(), sb.id, "op_f75_xhost_restore_1", {
      restoreTargetId: TARGET_LOCAL,
      restoreSourceHostId: orphanSourceHostId,
    });
    const duringRestore = await getSiteBackup(db(), siteId, sb.id);
    expect(duringRestore).toMatchObject({
      restoreOperationId: "op_f75_xhost_restore_1",
      restoreStatus: "running",
      restoreTargetId: TARGET_LOCAL,
      restoreSourceHostId: orphanSourceHostId,
    });
    const listed = await listSiteBackups(db(), siteId);
    expect(listed.find((row) => row.id === sb.id)?.restoreSourceHostId).toBe(orphanSourceHostId);

    // Settling clears restoreSourceHostId while preserving restoreTargetId
    await settleSiteRestore(db(), "op_f75_xhost_restore_1", { status: "succeeded", problem: null });
    const afterSettle = await getSiteBackup(db(), siteId, sb.id);
    expect(afterSettle).toMatchObject({
      restoreStatus: "succeeded",
      restoreTargetId: TARGET_LOCAL,
      restoreSourceHostId: null,
    });

    // Re-running without options also resets restoreSourceHostId to null
    await db()
      .update(siteBackups)
      .set({ restoreSourceHostId: "hst_stale_source" })
      .where(eq(siteBackups.id, sb.id));
    await markSiteRestoreRunning(db(), sb.id, "op_f75_xhost_restore_2");
    expect((await getSiteBackup(db(), siteId, sb.id))?.restoreSourceHostId).toBeNull();

    // Clean up active operation lock on stackId
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, stackBackup.operation.id));
  });

  it("2. getTenantBackupKeyByVersion decrypts both v1 and v2 after key rotation and returns null for unknown versions", async () => {
    expect(
      await getTenantBackupKeyByVersion(db(), {
        organizationId: ORG_A,
        keyVersion: 1,
        masterKey: masterKeyBuf,
      }),
    ).toBeNull();

    // Ensure v1
    const v1Meta = await ensureTenantBackupKey(db(), {
      organizationId: ORG_A,
      masterKey: masterKeyBuf,
    });
    expect(v1Meta.keyVersion).toBe(1);

    const latestV1 = await getLatestTenantBackupKey(db(), {
      organizationId: ORG_A,
      masterKey: masterKeyBuf,
    });
    expect(latestV1).not.toBeNull();

    const byVer1BeforeRotate = await getTenantBackupKeyByVersion(db(), {
      organizationId: ORG_A,
      keyVersion: 1,
      masterKey: masterKeyBuf,
    });
    expect(byVer1BeforeRotate).toEqual(latestV1);

    // Rotate to v2
    const v2Meta = await rotateTenantBackupKey(db(), {
      organizationId: ORG_A,
      masterKey: masterKeyBuf,
    });
    expect(v2Meta.keyVersion).toBe(2);

    const latestV2 = await getLatestTenantBackupKey(db(), {
      organizationId: ORG_A,
      masterKey: masterKeyBuf,
    });
    expect(latestV2?.keyVersion).toBe(2);
    expect(latestV2?.backupKey).not.toBe(latestV1!.backupKey);

    // Must still decrypt v1 accurately after rotation!
    const decryptedV1 = await getTenantBackupKeyByVersion(db(), {
      organizationId: ORG_A,
      keyVersion: 1,
      masterKey: masterKeyBuf,
    });
    expect(decryptedV1).toEqual(latestV1);

    // Must decrypt v2 accurately (also accepting hex masterKey string)
    const decryptedV2 = await getTenantBackupKeyByVersion(db(), {
      organizationId: ORG_A,
      keyVersion: 2,
      masterKey: masterKeyHex,
    });
    expect(decryptedV2).toEqual(latestV2);

    // Nonexistent version, invalid versions, and wrong organizationId return null
    expect(
      await getTenantBackupKeyByVersion(db(), {
        organizationId: ORG_A,
        keyVersion: 3,
        masterKey: masterKeyBuf,
      }),
    ).toBeNull();
    expect(
      await getTenantBackupKeyByVersion(db(), {
        organizationId: ORG_A,
        keyVersion: 0,
        masterKey: masterKeyBuf,
      }),
    ).toBeNull();
    expect(
      await getTenantBackupKeyByVersion(db(), {
        organizationId: ORG_A,
        keyVersion: -1,
        masterKey: masterKeyBuf,
      }),
    ).toBeNull();
    expect(
      await getTenantBackupKeyByVersion(db(), {
        organizationId: ORG_A,
        keyVersion: 1.5,
        masterKey: masterKeyBuf,
      }),
    ).toBeNull();
    expect(
      await getTenantBackupKeyByVersion(db(), {
        organizationId: ORG_B,
        keyVersion: 1,
        masterKey: masterKeyBuf,
      }),
    ).toBeNull();

    // Wrong master key must fail AES-GCM decryption
    const wrongMasterKey = Buffer.from(generateSecretsMasterKeyHex(), "hex");
    await expect(
      getTenantBackupKeyByVersion(db(), {
        organizationId: ORG_A,
        keyVersion: 1,
        masterKey: wrongMasterKey,
      }),
    ).rejects.toThrow();
  });

  it("3. setSiteBackupCopyKeyMetadata and setAppStackBackupCopyKeyMetadata persist key metadata visible in copy lists and retention reads", async () => {
    // Site backup copy key metadata
    const sb = await insertSiteBackup(db(), {
      siteId,
      kind: "manual",
      status: "running",
      operationId: "op_f75_site_key_meta",
    });
    await insertSiteBackupCopies(db(), sb.id, "op_f75_site_key_meta", [
      { targetId: TARGET_LOCAL, priority: 1, required: true },
    ]);
    const [siteCopyBefore] = (await listSiteBackupCopies(db(), [sb.id])).get(sb.id) ?? [];
    expect(siteCopyBefore).toMatchObject({
      backupKeyVersion: null,
      backupKeyOrganizationId: null,
    });

    // Validation rejections
    await expect(
      setSiteBackupCopyKeyMetadata(db(), siteCopyBefore!.id, { keyVersion: 0, organizationId: ORG_A }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      setSiteBackupCopyKeyMetadata(db(), siteCopyBefore!.id, { keyVersion: 2, organizationId: "   " }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Persist key metadata BEFORE settlement / executor start
    await setSiteBackupCopyKeyMetadata(db(), siteCopyBefore!.id, {
      keyVersion: 2,
      organizationId: ORG_A,
    });

    const [siteCopyAfter] = (await listSiteBackupCopies(db(), [sb.id])).get(sb.id) ?? [];
    expect(siteCopyAfter).toMatchObject({
      id: siteCopyBefore!.id,
      backupKeyVersion: 2,
      backupKeyOrganizationId: ORG_A,
    });

    const snap = hex("site-key-meta-snap");
    await settleSiteBackupCopy(db(), siteCopyBefore!.id, {
      status: "succeeded",
      snapshotId: snap,
      sizeBytes: 2048,
    });
    await settleSiteBackup(db(), "op_f75_site_key_meta", {
      status: "succeeded",
      snapshotId: snap,
      sizeBytes: 2048,
    });

    const retentionRows = await listRetentionCopies(db(), siteId, TARGET_LOCAL);
    const matchedRetention = retentionRows.find((r) => r.copyId === siteCopyBefore!.id);
    expect(matchedRetention).toMatchObject({
      copyId: siteCopyBefore!.id,
      backupId: sb.id,
      status: "succeeded",
      snapshotId: snap,
      backupKeyVersion: 2,
      backupKeyOrganizationId: ORG_A,
    });

    // App stack backup copy key metadata
    const stackId = newAppEntityId("stk");
    const created = await createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_REMOTE,
      templateVersionId,
      name: "F75 Key Meta Stack",
      createdBy: USER_ID,
      idempotencyKey: "f75-keymeta-stack",
      requestHash: hex("f75-keymeta-stack"),
      deploy: makeRevision({
        stackId,
        organizationId: ORG_A,
        hostAllocationId: ALLOC_REMOTE,
        templateVersionId,
      }),
    });
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.resourceId, stackId));
    await setAppStackVolumeStatusTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      volumeKeys: ["data"],
      status: "present",
    });
    await db()
      .update(appStacks)
      .set({ status: "running", appliedRevisionId: created.stack.desiredRevisionId })
      .where(eq(appStacks.id, stackId));

    const backupWrite = await enqueueAppStackBackupTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      kind: "stack.backup",
      sourceBackupId: null,
      requestedByUserId: USER_ID,
      idempotencyKey: "f75-keymeta-sbak",
      requestHash: hex("f75-keymeta-sbak"),
      limited: false,
    });
    const [appCopyBefore] =
      (await listAppStackBackupCopies(db(), [backupWrite.backup.id])).get(backupWrite.backup.id) ?? [];
    expect(appCopyBefore).toMatchObject({
      backupKeyVersion: null,
      backupKeyOrganizationId: null,
    });

    await expect(
      setAppStackBackupCopyKeyMetadata(db(), appCopyBefore!.id, { keyVersion: -1, organizationId: ORG_A }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      setAppStackBackupCopyKeyMetadata(db(), appCopyBefore!.id, { keyVersion: 1, organizationId: "" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await setAppStackBackupCopyKeyMetadata(db(), appCopyBefore!.id, {
      keyVersion: 2,
      organizationId: ORG_A,
    });

    const [appCopyAfter] =
      (await listAppStackBackupCopies(db(), [backupWrite.backup.id])).get(backupWrite.backup.id) ?? [];
    expect(appCopyAfter).toMatchObject({
      id: appCopyBefore!.id,
      backupKeyVersion: 2,
      backupKeyOrganizationId: ORG_A,
    });

    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, backupWrite.operation.id));
  });

  it("4. findAppStackHostInfo and listAppStackHostsByStackIds resolve host placement, soft-deleted stacks, and stack.nodePoolId ?? host.nodePoolId", async () => {
    // Case A: stack has its own nodePoolId (overrides host's nodePoolId)
    const stackOverrideId = newAppEntityId("stk");
    await createAppStackTransactional(db(), {
      stackId: stackOverrideId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_REMOTE,
      nodePoolId: stackPoolId,
      poolAllocationId: stackPoolAllocId,
      templateVersionId,
      name: "F75 Pool Override",
      createdBy: USER_ID,
      idempotencyKey: "f75-hostinfo-override",
      requestHash: hex("f75-hostinfo-override"),
      deploy: null,
      parameters: [],
      componentKeys: ["web"],
    });

    // Case B: stack has nodePoolId=null, falls back to host.nodePoolId
    const stackFallbackId = newAppEntityId("stk");
    await createAppStackTransactional(db(), {
      stackId: stackFallbackId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_REMOTE,
      templateVersionId,
      name: "F75 Pool Fallback",
      createdBy: USER_ID,
      idempotencyKey: "f75-hostinfo-fallback",
      requestHash: hex("f75-hostinfo-fallback"),
      deploy: null,
      parameters: [],
      componentKeys: ["web"],
    });

    // Case C: both stack.nodePoolId and host.nodePoolId are null, AND stack is soft-deleted!
    const stackDeletedId = newAppEntityId("stk");
    await createAppStackTransactional(db(), {
      stackId: stackDeletedId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_NO_POOL,
      templateVersionId,
      name: "F75 Soft Deleted",
      createdBy: USER_ID,
      idempotencyKey: "f75-hostinfo-deleted",
      requestHash: hex("f75-hostinfo-deleted"),
      deploy: null,
      parameters: [],
      componentKeys: ["web"],
    });
    await db()
      .update(appStacks)
      .set({ status: "deleted", deletedAt: new Date() })
      .where(eq(appStacks.id, stackDeletedId));

    const overrideInfo = await findAppStackHostInfo(db(), stackOverrideId);
    expect(overrideInfo).toEqual({
      stackId: stackOverrideId,
      hostId: HOST_REMOTE,
      hostHostname: "remote-1.f75.example",
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
      status: "ready",
      nodePoolId: stackPoolId,
      faultDomainName: "Frankfurt AZ-1",
    });

    const fallbackInfo = await findAppStackHostInfo(db(), stackFallbackId);
    expect(fallbackInfo).toEqual({
      stackId: stackFallbackId,
      hostId: HOST_REMOTE,
      hostHostname: "remote-1.f75.example",
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
      status: "ready",
      nodePoolId: hostPoolId,
      faultDomainName: "Frankfurt AZ-1",
    });

    // Soft-deleted stack MUST still resolve!
    const deletedInfo = await findAppStackHostInfo(db(), stackDeletedId);
    expect(deletedInfo).toEqual({
      stackId: stackDeletedId,
      hostId: HOST_NO_POOL,
      hostHostname: "bare.f75.example",
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
      status: "ready",
      nodePoolId: null,
      faultDomainName: null,
    });

    // Unknown stack returns null
    expect(await findAppStackHostInfo(db(), "stk_does_not_exist")).toBeNull();

    // Empty list short-circuits cleanly
    expect((await listAppStackHostsByStackIds(db(), [])).size).toBe(0);

    // Batch lookup deduplicates IDs, includes soft-deleted stacks, and omits unknowns
    const batch = await listAppStackHostsByStackIds(db(), [
      stackOverrideId,
      stackFallbackId,
      stackDeletedId,
      stackOverrideId,
      "stk_does_not_exist",
    ]);
    expect(batch.size).toBe(3);
    expect(batch.get(stackOverrideId)).toEqual(overrideInfo);
    expect(batch.get(stackFallbackId)).toEqual(fallbackInfo);
    expect(batch.get(stackDeletedId)).toEqual(deletedInfo);
    expect(batch.has("stk_does_not_exist")).toBe(false);
  });

  it("5. createAppStackTransactional persists nodePoolId/poolAllocationId and all app-stack enqueue paths stamp targetHostId on operations and outbox_events", async () => {
    // 5a. Draft create persists nodePoolId & poolAllocationId
    const draftStackId = newAppEntityId("stk");
    const draftCreated = await createAppStackTransactional(db(), {
      stackId: draftStackId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_REMOTE,
      nodePoolId: stackPoolId,
      poolAllocationId: stackPoolAllocId,
      templateVersionId,
      name: "F75 Draft With Pool",
      createdBy: USER_ID,
      idempotencyKey: "f75-draft-pool",
      requestHash: hex("f75-draft-pool"),
      deploy: null,
      parameters: [],
      componentKeys: ["web"],
    });
    expect(draftCreated.stack.nodePoolId).toBe(stackPoolId);
    expect(draftCreated.stack.poolAllocationId).toBe(stackPoolAllocId);

    // 5b. Deploy-on-create persists nodePoolId & poolAllocationId and stamps targetHostId on op & outbox
    const stackId = newAppEntityId("stk");
    const rev1 = makeRevision({
      stackId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_REMOTE,
      templateVersionId,
      volumeKeys: ["data"],
    });
    const created = await createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG_A,
      hostAllocationId: ALLOC_REMOTE,
      nodePoolId: stackPoolId,
      poolAllocationId: stackPoolAllocId,
      templateVersionId,
      name: "F75 Remote Stack",
      createdBy: USER_ID,
      idempotencyKey: "f75-remote-create",
      requestHash: hex("f75-remote-create"),
      deploy: rev1,
    });
    expect(created.stack.nodePoolId).toBe(stackPoolId);
    expect(created.stack.poolAllocationId).toBe(stackPoolAllocId);
    expect(created.operation?.targetHostId).toBe(HOST_REMOTE);
    expect((await outboxForOperation(created.operation!.id))?.targetHostId).toBe(HOST_REMOTE);

    // Mark stack running with present volume so we can exercise lifecycle, backup, download, resume, and task ops
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, created.operation!.id));
    await setAppStackVolumeStatusTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      volumeKeys: ["data"],
      status: "present",
    });
    await db()
      .update(appStacks)
      .set({ status: "running", appliedRevisionId: rev1.revisionId })
      .where(eq(appStacks.id, stackId));

    // 5c. enqueueAppStackOperationTransactional (enqueueDeployment) stamps targetHostId
    const stopped = await enqueueAppStackOperationTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      kind: "stack.stop",
      requestedByUserId: USER_ID,
      idempotencyKey: "f75-remote-stop",
      requestHash: hex("f75-remote-stop"),
      revision: null,
      destroyData: false,
    });
    expect(stopped.operation?.targetHostId).toBe(HOST_REMOTE);
    expect((await outboxForOperation(stopped.operation!.id))?.targetHostId).toBe(HOST_REMOTE);
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, stopped.operation!.id));
    await db().update(appStacks).set({ status: "stopped" }).where(eq(appStacks.id, stackId));

    // 5d. enqueueAppStackResumeTransactional (enqueueDeployment) stamps targetHostId
    const resumed = await enqueueAppStackResumeTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      requestedByUserId: USER_ID,
      sourceOperationId: stopped.operation!.id,
    });
    expect(resumed).not.toBeNull();
    expect(resumed!.operation.targetHostId).toBe(HOST_REMOTE);
    expect((await outboxForOperation(resumed!.operation.id))?.targetHostId).toBe(HOST_REMOTE);
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, resumed!.operation.id));
    await db().update(appStacks).set({ status: "running" }).where(eq(appStacks.id, stackId));

    // 5e. enqueueAppStackBackupTransactional (stack.backup) stamps targetHostId
    const backupRes = await enqueueAppStackBackupTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      kind: "stack.backup",
      sourceBackupId: null,
      requestedByUserId: USER_ID,
      idempotencyKey: "f75-remote-backup",
      requestHash: hex("f75-remote-backup"),
      limited: false,
    });
    expect(backupRes.operation.targetHostId).toBe(HOST_REMOTE);
    expect((await outboxForOperation(backupRes.operation.id))?.targetHostId).toBe(HOST_REMOTE);

    const [copy] = (await listAppStackBackupCopies(db(), [backupRes.backup.id])).get(backupRes.backup.id) ?? [];
    await settleAppStackBackupCopy(db(), copy!.id, {
      status: "succeeded",
      snapshotId: hex("f75-remote-snap"),
      sizeBytes: 4096,
    });
    await settleAppStackBackupAggregate(db(), backupRes.backup.id);
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, backupRes.operation.id));
    await db().update(appStacks).set({ status: "running" }).where(eq(appStacks.id, stackId));

    // 5f. enqueueAppStackBackupTransactional (stack.restore) stamps targetHostId
    const restoreRes = await enqueueAppStackBackupTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      kind: "stack.restore",
      sourceBackupId: backupRes.backup.id,
      requestedByUserId: USER_ID,
      idempotencyKey: "f75-remote-restore",
      requestHash: hex("f75-remote-restore"),
      limited: false,
    });
    expect(restoreRes.operation.targetHostId).toBe(HOST_REMOTE);
    expect((await outboxForOperation(restoreRes.operation.id))?.targetHostId).toBe(HOST_REMOTE);
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, restoreRes.operation.id));
    await db().update(appStacks).set({ status: "running" }).where(eq(appStacks.id, stackId));

    // 5g. enqueueAppStackDownloadTransactional (stack.download) stamps targetHostId
    const downloadRes = await enqueueAppStackDownloadTransactional(db(), {
      stackId,
      backupId: backupRes.backup.id,
      targetId: TARGET_LOCAL,
      requestedByUserId: USER_ID,
      idempotencyKey: "f75-remote-download",
      requestHash: hex("f75-remote-download"),
    });
    expect(downloadRes.operation.targetHostId).toBe(HOST_REMOTE);
    expect((await outboxForOperation(downloadRes.operation.id))?.targetHostId).toBe(HOST_REMOTE);
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, downloadRes.operation.id));

    // 5h. enqueueAppStackTaskRunTransactional (manual) stamps targetHostId
    const manualTaskRes = await enqueueAppStackTaskRunTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      runId: newAppEntityId("srun"),
      taskKey: "cleanup",
      componentKey: "web",
      appliedRevisionId: rev1.revisionId,
      request: {
        trigger: "manual",
        requestedByUserId: USER_ID,
        idempotencyKey: "f75-remote-task-manual",
        requestHash: hex("f75-remote-task-manual"),
      },
    });
    expect(manualTaskRes.outcome).toBe("queued");
    if (manualTaskRes.outcome === "queued") {
      const [taskOp] = await db()
        .select()
        .from(operations)
        .where(eq(operations.id, manualTaskRes.operationId));
      expect(taskOp?.targetHostId).toBe(HOST_REMOTE);
      expect((await outboxForOperation(manualTaskRes.operationId))?.targetHostId).toBe(HOST_REMOTE);
      await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, manualTaskRes.operationId));
    }

    // 5i. enqueueAppStackTaskRunTransactional (schedule) stamps targetHostId
    const changedAt = new Date("2026-12-18T10:00:00.000Z");
    const slotAt = new Date("2026-12-18T11:00:00.000Z");
    await setAppStackTaskScheduleTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      taskKey: "cleanup",
      schedule: { frequency: "hourly" },
      changedBy: USER_ID,
      now: changedAt,
    });
    const scheduledTaskRes = await enqueueAppStackTaskRunTransactional(db(), {
      organizationId: ORG_A,
      stackId,
      runId: newAppEntityId("srun"),
      taskKey: "cleanup",
      componentKey: "web",
      appliedRevisionId: rev1.revisionId,
      request: {
        trigger: "schedule",
        slot: slotAt,
        changedAt,
      },
      now: slotAt,
    });
    expect(scheduledTaskRes.outcome).toBe("queued");
    if (scheduledTaskRes.outcome === "queued") {
      const [schedOp] = await db()
        .select()
        .from(operations)
        .where(eq(operations.id, scheduledTaskRes.operationId));
      expect(schedOp?.targetHostId).toBe(HOST_REMOTE);
      expect((await outboxForOperation(scheduledTaskRes.operationId))?.targetHostId).toBe(HOST_REMOTE);
      await db().update(operations).set({ status: "succeeded" }).where(eq(operations.id, scheduledTaskRes.operationId));
    }

    // Sanity check cluster reference stays valid
    const [cl] = await db().select().from(clusters).where(eq(clusters.id, clusterId));
    expect(cl?.id).toBe(clusterId);
  });
});
