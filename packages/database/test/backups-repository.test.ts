import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { HEAVY_ACTION_WINDOW_MS } from "@hosting-panel/contracts";
import {
  BACKUP_SECRET_AAD,
  clearSiteArchive,
  countNightlyRunResults,
  createDatabaseClient,
  createSiteTransactional,
  decryptSecretAesGcm,
  deleteAllSiteBackups,
  deleteBackupSettings,
  deleteSiteBackups,
  ensurePresetRolesAndPermissions,
  findNextNightlySite,
  finishNightlyRun,
  getBackupSettingsPublic,
  getBackupTarget,
  getSiteBackup,
  heavyActionRetryAt,
  inArray,
  hostAllocations,
  hosts,
  insertSiteBackup,
  listAdminBackupStatus,
  listOrphanSiteIdsWithBackupsBefore,
  listSiteBackups,
  lockNightlyRunState,
  markSiteArchivePreparing,
  markSiteRestoreRunning,
  operations,
  organizations,
  backupSettings,
  permissions,
  platformInstallations,
  recordBackupTest,
  recordPanelBackupOutcome,
  repairLegacyBackupCopies,
  rolePermissions,
  settleSiteArchive,
  settleSiteBackup,
  settleSiteRestore,
  siteBackups,
  sites,
  sql,
  startNightlyRun,
  sumNewestBackupSizes,
  updatePolicySettings,
  upsertBackupSettings,
  users,
  type DatabaseClient,
} from "../src/index.js";

const KEY = "b".repeat(64);
const SECRET_1 = "canary-Backup:S3-Secret#1";
const SECRET_2 = "canary-Backup:S3-Secret#2";

describe("@hosting-panel/database — 0009 backups repository", () => {
  let client: DatabaseClient;
  const db = () => client.db;

  const orgId = "org_bkp_1";
  let liveSiteId = "";
  let deletedSiteId = "";

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await ensurePresetRolesAndPermissions(db());

    await db().insert(platformInstallations).values({ id: "pin_bkp", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_bkp",
      platformInstallationId: "pin_bkp",
      name: "backup-host",
      hostname: "backup-host.local",
      ipv4Address: "10.0.0.20",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    await db().insert(organizations).values({
      id: orgId,
      platformInstallationId: "pin_bkp",
      name: "Backup Org",
      slug: "backup-org",
    });
    await db().insert(hostAllocations).values({
      id: "alloc_bkp",
      hostId: "hst_bkp",
      organizationId: orgId,
      status: "active",
    });
    await db().insert(users).values({
      id: "usr_bkp_admin",
      email: "bkp-admin@example.com",
      name: "Backup Admin",
      passwordHash: "hash",
    });

    const live = await createSiteTransactional(db(), {
      organizationId: orgId,
      hostAllocationId: "alloc_bkp",
      name: "Live Site",
      slug: "live-site",
      phpVersion: "8.4",
      siteType: "wordpress",
    });
    liveSiteId = live.site.id;

    const doomed = await createSiteTransactional(db(), {
      organizationId: orgId,
      hostAllocationId: "alloc_bkp",
      name: "Doomed Site",
      slug: "doomed-site",
      phpVersion: "8.4",
      siteType: "wordpress",
    });
    deletedSiteId = doomed.site.id;
  });

  afterAll(async () => {
    await client.close();
  });

  it("returns null before configuration and rejects initial save without a secret", async () => {
    expect(await getBackupSettingsPublic(db())).toBeNull();
    expect(await getBackupTarget(db(), KEY)).toBeNull();
    // The nightly state lives on the default_site policy, seeded by 0022 on every install: no S3 settings needed (BKP-02).
    expect(await db().transaction((tx) => lockNightlyRunState(tx))).toEqual({
      scheduleHourUtc: 2,
      retentionDays: 14,
      lastNightlyRunOn: null,
      nightlyRunStartedAt: null,
    });
    expect(await startNightlyRun(db(), "2026-11-15", 1)).toBeNull(); // the seeded hour (2) is not reached

    await expect(
      upsertBackupSettings(db(), KEY, {
        endpoint: "https://s3.example.com",
        region: "eu-central-1",
        bucket: "panel-backups",
        prefix: "prod",
        accessKeyId: "AKIA1234",
        scheduleHourUtc: 2,
        retentionDays: 14,
        updatedByUserId: "usr_bkp_admin",
      }),
    ).rejects.toThrow();
  });

  it("encrypts secret with AAD, hides plaintext from raw rows and public reads, and enforces singleton id", async () => {
    const first = await upsertBackupSettings(db(), KEY, {
      endpoint: "https://s3.example.com",
      region: "eu-central-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA1234",
      secretAccessKey: SECRET_1,
      scheduleHourUtc: 3,
      retentionDays: 14,
      updatedByUserId: "usr_bkp_admin",
    });
    expect(first).toEqual({ targetChanged: false });

    const pub = await getBackupSettingsPublic(db());
    expect(pub).toMatchObject({
      endpoint: "https://s3.example.com",
      region: "eu-central-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA1234",
      scheduleHourUtc: 3,
      retentionDays: 14,
      lastNightlyRunOn: null,
      lastTestAt: null,
      lastTestOutcome: null,
      lastTestProblem: null,
      lastPanelBackupAt: null,
      lastPanelBackupStatus: null,
      lastPanelBackupProblem: null,
    });
    expect(pub).not.toHaveProperty("secretAccessKey");
    expect(pub).not.toHaveProperty("secretAccessKeyCiphertextBase64");

    const target = await getBackupTarget(db(), KEY);
    expect(target).toEqual({
      endpoint: "https://s3.example.com",
      region: "eu-central-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA1234",
      secretAccessKey: SECRET_1,
    });

    const raw = await db().execute(sql`SELECT row_to_json(b)::text AS j FROM backup_settings b`);
    expect(JSON.stringify(raw.rows)).not.toContain(SECRET_1);

    const enc = await db().execute(
      sql`SELECT secret_access_key_ciphertext_base64 c, secret_access_key_iv_base64 i, secret_access_key_auth_tag_base64 t FROM backup_settings`,
    );
    const row = enc.rows[0] as { c: string; i: string; t: string };
    expect(
      decryptSecretAesGcm({
        ciphertextBase64: row.c,
        ivBase64: row.i,
        authTagBase64: row.t,
        masterKey: KEY,
        ...BACKUP_SECRET_AAD,
      }),
    ).toBe(SECRET_1);
    expect(() =>
      decryptSecretAesGcm({
        ciphertextBase64: row.c,
        ivBase64: row.i,
        authTagBase64: row.t,
        masterKey: KEY,
        ...BACKUP_SECRET_AAD,
        secretKey: "OTHER_KEY",
      }),
    ).toThrow();

    await expect(
      db().execute(
        sql`INSERT INTO backup_settings (id, endpoint, region, bucket, prefix, access_key_id, secret_access_key_ciphertext_base64, secret_access_key_iv_base64, secret_access_key_auth_tag_base64) VALUES ('other', 'https://x.com', 'us-east-1', 'bkt', '', 'k', 'c', 'i', 't')`,
      ),
    ).rejects.toThrow();
  });

  it("preserves secret when omitted, tracks targetChanged strictly, and clears last test result on target/credential edits", async () => {
    const testedAt = new Date("2026-11-15T01:00:00.000Z");
    await recordBackupTest(db(), testedAt, "ok", null);
    expect((await getBackupSettingsPublic(db()))?.lastTestOutcome).toBe("ok");

    // Schedule / retention edit only: keeps secret and keeps lastTest*
    const schedOnly = await upsertBackupSettings(db(), KEY, {
      endpoint: "https://s3.example.com",
      region: "eu-central-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA1234",
      scheduleHourUtc: 4,
      retentionDays: 21,
      updatedByUserId: "usr_bkp_admin",
    });
    expect(schedOnly).toEqual({ targetChanged: false });
    expect((await getBackupTarget(db(), KEY))?.secretAccessKey).toBe(SECRET_1);
    expect((await getBackupSettingsPublic(db()))?.lastTestOutcome).toBe("ok");

    // Region / accessKeyId / secret changes: targetChanged=false, clears lastTest*
    await recordBackupTest(db(), testedAt, "ok", null);
    const regionOnly = await upsertBackupSettings(db(), KEY, {
      endpoint: "https://s3.example.com",
      region: "eu-west-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA1234",
      scheduleHourUtc: 4,
      retentionDays: 21,
      updatedByUserId: "usr_bkp_admin",
    });
    expect(regionOnly).toEqual({ targetChanged: false });
    expect((await getBackupSettingsPublic(db()))?.lastTestAt).toBeNull();
    expect((await getBackupSettingsPublic(db()))?.lastTestOutcome).toBeNull();
    expect((await getBackupTarget(db(), KEY))?.secretAccessKey).toBe(SECRET_1);

    await recordBackupTest(db(), testedAt, "failed", "auth_failed");
    const accessKeyOnly = await upsertBackupSettings(db(), KEY, {
      endpoint: "https://s3.example.com",
      region: "eu-west-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA9999",
      scheduleHourUtc: 4,
      retentionDays: 21,
      updatedByUserId: "usr_bkp_admin",
    });
    expect(accessKeyOnly).toEqual({ targetChanged: false });
    expect((await getBackupSettingsPublic(db()))?.lastTestOutcome).toBeNull();
    expect((await getBackupSettingsPublic(db()))?.lastTestProblem).toBeNull();

    await recordBackupTest(db(), testedAt, "ok", null);
    const secretOnly = await upsertBackupSettings(db(), KEY, {
      endpoint: "https://s3.example.com",
      region: "eu-west-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA9999",
      secretAccessKey: SECRET_2,
      scheduleHourUtc: 4,
      retentionDays: 21,
      updatedByUserId: "usr_bkp_admin",
    });
    expect(secretOnly).toEqual({ targetChanged: false });
    expect((await getBackupSettingsPublic(db()))?.lastTestAt).toBeNull();
    expect((await getBackupTarget(db(), KEY))?.secretAccessKey).toBe(SECRET_2);

    // Endpoint / bucket / prefix changes: targetChanged=true AND clears lastTest*
    const base = {
      endpoint: "https://s3-2.example.com",
      region: "eu-west-1",
      bucket: "panel-backups-2",
      prefix: "prod/v2",
      accessKeyId: "AKIA9999",
      scheduleHourUtc: 4,
      retentionDays: 21,
      updatedByUserId: "usr_bkp_admin",
    };
    await recordBackupTest(db(), testedAt, "ok", null);
    expect(await upsertBackupSettings(db(), KEY, { ...base, endpoint: "https://s3-3.example.com" })).toEqual({
      targetChanged: true,
    });
    expect((await getBackupSettingsPublic(db()))?.lastTestAt).toBeNull();

    await recordBackupTest(db(), testedAt, "ok", null);
    expect(
      await upsertBackupSettings(db(), KEY, {
        ...base,
        endpoint: "https://s3-3.example.com",
        bucket: "panel-backups-3",
      }),
    ).toEqual({ targetChanged: true });
    expect((await getBackupSettingsPublic(db()))?.lastTestAt).toBeNull();

    await recordBackupTest(db(), testedAt, "ok", null);
    expect(
      await upsertBackupSettings(db(), KEY, {
        ...base,
        endpoint: "https://s3-3.example.com",
        bucket: "panel-backups-3",
        prefix: "prod/v3",
      }),
    ).toEqual({ targetChanged: true });
    expect((await getBackupSettingsPublic(db()))?.lastTestAt).toBeNull();
  });

  it("locks, starts, finishes nightly runs cleanly by UTC hour, date, and clock correction", async () => {
    // scheduleHourUtc is currently 4, retentionDays is 21: the settings service writes them on the policy
    await updatePolicySettings(db(), "default_site", { scheduleHourUtc: 4, retentionDays: 21 }, null);
    const initialLocked = await db().transaction((tx) => lockNightlyRunState(tx));
    expect(initialLocked).toEqual({
      scheduleHourUtc: 4,
      retentionDays: 21,
      lastNightlyRunOn: null,
      nightlyRunStartedAt: null,
    });

    const tDay1 = new Date("2026-11-15T04:00:00.000Z");
    expect(await startNightlyRun(db(), "2026-11-15", 3, tDay1)).toBeNull();
    expect(await startNightlyRun(db(), "2026-11-15", 4, tDay1)).toEqual({
      scheduleHourUtc: 4,
      retentionDays: 21,
      lastNightlyRunOn: "2026-11-15",
      nightlyRunStartedAt: tDay1,
    });

    // While nightlyRunStartedAt is non-null, a new run cannot start even on a later day
    const tDay2 = new Date("2026-11-16T04:00:00.000Z");
    expect(await startNightlyRun(db(), "2026-11-16", 4, tDay2)).toBeNull();
    expect((await db().transaction((tx) => lockNightlyRunState(tx)))?.nightlyRunStartedAt).toEqual(
      tDay1,
    );

    // Finishing clears nightly_run_started_at while keeping last_nightly_run_on
    await finishNightlyRun(db());
    expect(await db().transaction((tx) => lockNightlyRunState(tx))).toEqual({
      scheduleHourUtc: 4,
      retentionDays: 21,
      lastNightlyRunOn: "2026-11-15",
      nightlyRunStartedAt: null,
    });

    // Same UTC day remains blocked; next UTC day starts normally
    expect(await startNightlyRun(db(), "2026-11-15", 10, tDay1)).toBeNull();
    expect(await startNightlyRun(db(), "2026-11-16", 3, tDay2)).toBeNull();
    expect(await startNightlyRun(db(), "2026-11-16", 4, tDay2)).toEqual({
      scheduleHourUtc: 4,
      retentionDays: 21,
      lastNightlyRunOn: "2026-11-16",
      nightlyRunStartedAt: tDay2,
    });
    await finishNightlyRun(db());
    expect((await getBackupSettingsPublic(db()))?.lastNightlyRunOn).toBe("2026-11-16");

    // Clock correction: a future date recorded when the clock was ahead must not block today's run.
    const tDay3 = new Date("2026-11-17T04:00:00.000Z");
    await db().execute(
      sql`UPDATE backup_policies SET last_nightly_run_on = '2026-12-01' WHERE scope = 'default_site'`,
    );
    expect(await startNightlyRun(db(), "2026-11-17", 4, tDay3)).toEqual({
      scheduleHourUtc: 4,
      retentionDays: 21,
      lastNightlyRunOn: "2026-11-17",
      nightlyRunStartedAt: tDay3,
    });
    await finishNightlyRun(db());
    expect((await getBackupSettingsPublic(db()))?.lastNightlyRunOn).toBe("2026-11-17");
  });

  it("starts nightly runs after any existing nightly row when clock was corrected (R74)", async () => {
    try {
      // 1. With no nightly rows (even if a manual row lies in the future), startNightlyRun uses now.
      await insertSiteBackup(db(), {
        siteId: liveSiteId,
        kind: "manual",
        status: "running",
        operationId: "op_r74_manual_future",
        startedAt: new Date("2026-12-10T02:00:00.000Z"),
      });
      const tNoNightly = new Date("2026-11-18T04:00:00.000Z");
      const startedNoNightly = await startNightlyRun(db(), "2026-11-18", 4, tNoNightly);
      expect(startedNoNightly?.nightlyRunStartedAt).toEqual(tNoNightly);
      expect((await db().transaction((tx) => lockNightlyRunState(tx)))?.nightlyRunStartedAt).toEqual(
        tNoNightly,
      );
      await finishNightlyRun(db());

      // 2. With only nightly rows in the past, startNightlyRun still uses now.
      await insertSiteBackup(db(), {
        siteId: liveSiteId,
        kind: "nightly",
        status: "running",
        operationId: "op_r74_past",
        startedAt: new Date("2026-11-14T04:00:00.000Z"),
      });
      const tPastOnly = new Date("2026-11-19T04:00:00.000Z");
      const startedPastOnly = await startNightlyRun(db(), "2026-11-19", 4, tPastOnly);
      expect(startedPastOnly?.nightlyRunStartedAt).toEqual(tPastOnly);
      expect((await db().transaction((tx) => lockNightlyRunState(tx)))?.nightlyRunStartedAt).toEqual(
        tPastOnly,
      );
      await finishNightlyRun(db());

      // 3. With a future nightly row from an ahead clock, startNightlyRun starts strictly after it.
      const futureNightlyAt = new Date("2026-12-01T04:00:00.000Z");
      await insertSiteBackup(db(), {
        siteId: liveSiteId,
        kind: "nightly",
        status: "running",
        operationId: "op_r74_future",
        startedAt: futureNightlyAt,
      });
      await db().execute(
        sql`UPDATE backup_policies SET last_nightly_run_on = '2026-12-01' WHERE scope = 'default_site'`,
      );
      const tCorrected = new Date("2026-11-20T04:00:00.000Z");
      const startedAfterFuture = await startNightlyRun(db(), "2026-11-20", 4, tCorrected);
      expect(startedAfterFuture).not.toBeNull();
      expect(startedAfterFuture!.nightlyRunStartedAt!.getTime()).toBeGreaterThan(
        futureNightlyAt.getTime(),
      );
      expect(startedAfterFuture!.nightlyRunStartedAt).toEqual(
        new Date(futureNightlyAt.getTime() + 1),
      );
      expect((await db().transaction((tx) => lockNightlyRunState(tx)))?.nightlyRunStartedAt).toEqual(
        startedAfterFuture!.nightlyRunStartedAt,
      );
    } finally {
      await finishNightlyRun(db());
      await deleteAllSiteBackups(db());
    }
  });

  it("finds next eligible site without a nightly row since run start and counts run outcomes", async () => {
    const third = await createSiteTransactional(db(), {
      organizationId: orgId,
      hostAllocationId: "alloc_bkp",
      name: "Deploying Site",
      slug: "deploying-site",
      phpVersion: "8.4",
      siteType: "wordpress",
    });

    // A site is scheduled only when its effective policy has a usable target: the legacy S3 target of the settings.
    await repairLegacyBackupCopies(db());

    await db().update(sites).set({ status: "ready" }).where(eq(sites.id, liveSiteId));
    await db().update(sites).set({ status: "stopped" }).where(eq(sites.id, deletedSiteId));
    await db().update(sites).set({ status: "deploying" }).where(eq(sites.id, third.site.id));

    const runStartedAt = new Date("2026-11-17T04:00:00.000Z");
    const beforeRun = new Date("2026-11-16T04:00:00.000Z");
    const expectedOrder = [liveSiteId, deletedSiteId].sort();

    expect(await countNightlyRunResults(db(), runStartedAt)).toEqual({ enqueued: 0, busy: 0 });

    // Older nightly rows and manual rows in the current window do not satisfy or count for this run
    await insertSiteBackup(db(), {
      siteId: expectedOrder[0]!,
      kind: "nightly",
      status: "running",
      operationId: "op_old_n",
      startedAt: beforeRun,
    });
    await settleSiteBackup(db(), "op_old_n", { status: "succeeded", snapshotId: "snap_old" });
    await insertSiteBackup(db(), {
      siteId: expectedOrder[0]!,
      kind: "manual",
      status: "running",
      operationId: "op_man_cur",
      startedAt: runStartedAt,
    });
    await settleSiteBackup(db(), "op_man_cur", { status: "succeeded", snapshotId: "snap_man" });

    expect((await findNextNightlySite(db(), runStartedAt))?.id).toBe(expectedOrder[0]);
    expect(await countNightlyRunResults(db(), runStartedAt)).toEqual({ enqueued: 0, busy: 0 });

    // Mark first site busy (operationId: null) -> findNextNightlySite advances to second site
    await insertSiteBackup(db(), {
      siteId: expectedOrder[0]!,
      kind: "nightly",
      status: "failed",
      operationId: null,
      problem: "site_busy",
      startedAt: new Date("2026-11-17T04:00:05.000Z"),
    });
    expect((await findNextNightlySite(db(), runStartedAt))?.id).toBe(expectedOrder[1]);

    // Enqueue second site and simulate executor RESOURCE_LOCKED settled as site_busy (operationId !== null)
    await insertSiteBackup(db(), {
      siteId: expectedOrder[1]!,
      kind: "nightly",
      status: "running",
      operationId: "op_cur_2",
      startedAt: new Date("2026-11-17T04:00:10.000Z"),
    });
    await settleSiteBackup(db(), "op_cur_2", { status: "failed", problem: "site_busy" });

    // Deploying site is excluded, so no site remains
    expect(await findNextNightlySite(db(), runStartedAt)).toBeNull();
    expect(await countNightlyRunResults(db(), runStartedAt)).toEqual({ enqueued: 1, busy: 1 });

    // Clean up temporary rows so downstream tests start with clean site_backups
    await deleteAllSiteBackups(db());
    await db().delete(sites).where(eq(sites.id, third.site.id));
    await db().update(sites).set({ status: "deploying" }).where(eq(sites.id, liveSiteId));
    await db().update(sites).set({ status: "deploying" }).where(eq(sites.id, deletedSiteId));
  });

  it("never picks a nightly site without a known site type", async () => {
    const make = async (slug: string, siteType: string | null) => {
      const created = await createSiteTransactional(db(), {
        organizationId: orgId,
        hostAllocationId: "alloc_bkp",
        name: slug,
        slug,
        phpVersion: "8.4",
        siteType: "wordpress",
      });
      await db().update(sites).set({ status: "ready", siteType }).where(eq(sites.id, created.site.id));
      return created.site.id;
    };
    const untyped = await make("untyped-site", null);
    const unknown = await make("unknown-type-site", "no-such-type");
    const runStartedAt = new Date("2026-11-17T04:00:00.000Z");
    try {
      expect(await findNextNightlySite(db(), runStartedAt)).toBeNull();
      await db().update(sites).set({ siteType: "wordpress" }).where(eq(sites.id, unknown));
      expect((await findNextNightlySite(db(), runStartedAt))?.id).toBe(unknown);
    } finally {
      await db().delete(sites).where(inArray(sites.id, [untyped, unknown]));
    }
  });

  it("leaves a site without a known site type out of the admin status list, with its failed attempt and failed restore", async () => {
    const make = async (slug: string, siteType: string | null) => {
      const created = await createSiteTransactional(db(), {
        organizationId: orgId,
        hostAllocationId: "alloc_bkp",
        name: slug,
        slug,
        phpVersion: "8.4",
        siteType: "wordpress",
      });
      await db().update(sites).set({ status: "ready", siteType }).where(eq(sites.id, created.site.id));
      return created.site.id;
    };
    const untyped = await make("status-untyped-site", null);
    const unknown = await make("status-unknown-type-site", "no-such-type");
    const typed = await make("status-typed-site", "wordpress");
    const at = new Date("2026-11-18T02:00:00.000Z");
    const rowIds: string[] = [];
    try {
      for (const siteId of [untyped, unknown, typed]) {
        const failed = await insertSiteBackup(db(), { siteId, kind: "manual", status: "failed", operationId: null, problem: "other", startedAt: at });
        rowIds.push(failed.id);
        await db()
          .update(siteBackups)
          .set({ restoreStatus: "failed", restoreProblem: "undo_incomplete", restoredAt: at })
          .where(eq(siteBackups.id, failed.id));
      }
      const listed = (await listAdminBackupStatus(db())).map((r) => r.siteId);
      expect(listed).toContain(typed);
      expect(listed).not.toContain(untyped);
      expect(listed).not.toContain(unknown);
      await db().update(sites).set({ siteType: "wordpress" }).where(eq(sites.id, untyped));
      expect((await listAdminBackupStatus(db())).map((r) => r.siteId)).toContain(untyped);
    } finally {
      await deleteSiteBackups(db(), rowIds);
      await db().delete(sites).where(inArray(sites.id, [untyped, unknown, typed]));
    }
  });

  it("inserts, settles only running rows, lists newest first, and computes admin status", async () => {
    const t1 = new Date("2026-11-10T02:00:00.000Z");
    const t2 = new Date("2026-11-12T02:00:00.000Z");
    const t3 = new Date("2026-11-14T10:00:00.000Z");
    const t4 = new Date("2026-11-15T02:00:00.000Z");

    const b1 = await insertSiteBackup(db(), {
      siteId: liveSiteId,
      kind: "nightly",
      status: "running",
      operationId: "op_bkp_1",
      startedAt: t1,
    });
    expect(b1.id).toMatch(/^bkp_[0-9a-f]{32}$/);
    await settleSiteBackup(db(), "op_bkp_1", {
      status: "succeeded",
      snapshotId: "snap_01",
      sizeBytes: 1024,
    });
    // Settling again when no longer running must be a no-op
    await settleSiteBackup(db(), "op_bkp_1", {
      status: "failed",
      snapshotId: "snap_other",
      sizeBytes: 0,
      problem: "other",
    });

    await insertSiteBackup(db(), {
      siteId: liveSiteId,
      kind: "manual",
      status: "running",
      operationId: "op_bkp_2",
      startedAt: t2,
    });
    await settleSiteBackup(db(), "op_bkp_2", {
      status: "failed",
      problem: "timeout",
    });

    await insertSiteBackup(db(), {
      siteId: liveSiteId,
      kind: "manual",
      status: "running",
      operationId: "op_bkp_3",
      startedAt: t3,
    });
    await insertSiteBackup(db(), {
      siteId: liveSiteId,
      kind: "nightly",
      status: "failed",
      operationId: null,
      problem: "site_busy",
      startedAt: t4,
    });

    const list = await listSiteBackups(db(), liveSiteId);
    expect(list.map((r) => r.operationId)).toEqual([null, "op_bkp_3", "op_bkp_2", "op_bkp_1"]);
    expect(list[3]).toMatchObject({
      status: "succeeded",
      snapshotId: "snap_01",
      sizeBytes: 1024,
      problem: null,
    });
    expect(list[2]).toMatchObject({
      status: "failed",
      problem: "timeout",
    });

    const adminRows = await listAdminBackupStatus(db());
    const liveAdmin = adminRows.find((r) => r.siteId === liveSiteId);
    expect(liveAdmin).toMatchObject({
      siteId: liveSiteId,
      siteName: "Live Site",
      organizationId: orgId,
      organizationName: "Backup Org",
      lastAttemptAt: t4.toISOString(),
      lastStatus: "failed",
      problem: "site_busy",
      runningOperationId: "op_bkp_3",
    });
    expect(liveAdmin?.lastSuccessAt).toBeTruthy();

    const doomedAdmin = adminRows.find((r) => r.siteId === deletedSiteId);
    expect(doomedAdmin).toMatchObject({
      siteId: deletedSiteId,
      lastSuccessAt: null,
      lastAttemptAt: null,
      lastStatus: null,
      problem: null,
      runningOperationId: null,
    });
  });

  it("keeps backup rows when a site is deleted, lists orphan sites before cutoff, and supports deletes", async () => {
    const oldDate = new Date("2026-10-01T02:00:00.000Z");
    const newDate = new Date("2026-11-15T02:00:00.000Z");
    const cutoff = new Date("2026-11-01T00:00:00.000Z");

    const oldDooomed = await insertSiteBackup(db(), {
      siteId: deletedSiteId,
      kind: "nightly",
      status: "running",
      operationId: "op_doomed_1",
      startedAt: oldDate,
    });
    await settleSiteBackup(db(), "op_doomed_1", { status: "succeeded", snapshotId: "snap_d1", sizeBytes: 512 });

    await insertSiteBackup(db(), {
      siteId: deletedSiteId,
      kind: "manual",
      status: "running",
      operationId: "op_doomed_2",
      startedAt: newDate,
    });
    await settleSiteBackup(db(), "op_doomed_2", { status: "succeeded", snapshotId: "snap_d2", sizeBytes: 768 });

    // Even liveSiteId gets a backup older than cutoff; it must NOT be reported as an orphan
    const oldLive = await insertSiteBackup(db(), {
      siteId: liveSiteId,
      kind: "nightly",
      status: "running",
      operationId: "op_live_old",
      startedAt: oldDate,
    });
    await settleSiteBackup(db(), "op_live_old", { status: "succeeded", snapshotId: "snap_l0", sizeBytes: 256 });

    await db().delete(sites).where(eq(sites.id, deletedSiteId));

    expect(await listSiteBackups(db(), deletedSiteId)).toHaveLength(2);
    expect((await listAdminBackupStatus(db())).map((r) => r.siteId)).toEqual([liveSiteId]);

    expect(await listOrphanSiteIdsWithBackupsBefore(db(), cutoff)).toEqual([deletedSiteId]);

    await deleteSiteBackups(db(), []);
    await deleteSiteBackups(db(), [oldDooomed.id, oldLive.id]);
    expect(await listOrphanSiteIdsWithBackupsBefore(db(), cutoff)).toEqual([]);
    expect(await listSiteBackups(db(), deletedSiteId)).toHaveLength(1);

    await deleteAllSiteBackups(db());
    expect(await listSiteBackups(db(), liveSiteId)).toEqual([]);
    expect(await listSiteBackups(db(), deletedSiteId)).toEqual([]);

    await deleteBackupSettings(db());
    expect(await getBackupSettingsPublic(db())).toBeNull();
  });

  it("idempotently provisions site.backups.manage on pre-existing installations via ensurePresetRolesAndPermissions", async () => {
    // Simulate an installation upgraded from prior code where permissions table lacked site.backups.manage
    await db().delete(rolePermissions).where(eq(rolePermissions.permissionKey, "site.backups.manage"));
    await db().delete(permissions).where(eq(permissions.key, "site.backups.manage"));

    await ensurePresetRolesAndPermissions(db());

    const rows = await db()
      .select()
      .from(rolePermissions)
      .where(eq(rolePermissions.permissionKey, "site.backups.manage"));
    const grantedRoleIds = rows.map((r) => r.roleId).sort();
    expect(grantedRoleIds).toEqual(["role_customer_owner", "role_hosting_admin"]);
  });

  it("tracks siteUrl, restore lifecycle, archive lifecycle, and site-scoped backup lookup (0010)", async () => {
    const otherSite = await createSiteTransactional(db(), {
      organizationId: orgId,
      hostAllocationId: "alloc_bkp",
      name: "Other Site",
      slug: "other-bkp-site",
      phpVersion: "8.4",
      siteType: "wordpress",
    });
    const otherSiteId = otherSite.site.id;

    try {
      const b1 = await insertSiteBackup(db(), {
        siteId: liveSiteId,
        kind: "manual",
        status: "running",
        operationId: "op_0010_b1",
        siteUrl: "https://live.example.com",
        startedAt: new Date("2026-11-15T01:00:00.000Z"),
      });
      await settleSiteBackup(db(), "op_0010_b1", {
        status: "succeeded",
        snapshotId: "a".repeat(64),
        sizeBytes: 2048,
      });

      const b2 = await insertSiteBackup(db(), {
        siteId: liveSiteId,
        kind: "nightly",
        status: "running",
        operationId: "op_0010_b2",
        startedAt: new Date("2026-11-15T02:00:00.000Z"),
      });
      await settleSiteBackup(db(), "op_0010_b2", {
        status: "succeeded",
        snapshotId: "b".repeat(64),
        sizeBytes: 4096,
      });

      const bOther = await insertSiteBackup(db(), {
        siteId: otherSiteId,
        kind: "manual",
        status: "running",
        operationId: "op_0010_other",
        startedAt: new Date("2026-11-15T03:00:00.000Z"),
      });
      await settleSiteBackup(db(), "op_0010_other", {
        status: "succeeded",
        snapshotId: "c".repeat(64),
        sizeBytes: 1024,
      });

      // getSiteBackup scopes by siteId and returns all 9 new fields.
      expect(await getSiteBackup(db(), otherSiteId, b1.id)).toBeNull();
      expect(await getSiteBackup(db(), liveSiteId, "bkp_missing")).toBeNull();
      const fetchedB1 = await getSiteBackup(db(), liveSiteId, b1.id);
      expect(fetchedB1).toMatchObject({
        id: b1.id,
        siteId: liveSiteId,
        siteUrl: "https://live.example.com",
        restoreOperationId: null,
        restoreStatus: null,
        restoreProblem: null,
        restoredAt: null,
        archiveOperationId: null,
        archiveStatus: null,
        archiveProblem: null,
        archiveReadyUntil: null,
      });

      const listed = await listSiteBackups(db(), liveSiteId);
      expect(listed).toHaveLength(2);
      expect(listed[1]?.siteUrl).toBe("https://live.example.com");
      expect(listed[0]?.siteUrl).toBeNull();

      // Restore lifecycle: markSiteRestoreRunning and settleSiteRestore only change matching running row.
      await markSiteRestoreRunning(db(), b1.id, "op_rst_1");
      expect(await getSiteBackup(db(), liveSiteId, b1.id)).toMatchObject({
        restoreOperationId: "op_rst_1",
        restoreStatus: "running",
        restoreProblem: null,
        restoredAt: null,
      });

      // Mismatched operationId must not settle b1.
      await settleSiteRestore(db(), "op_rst_wrong", {
        status: "failed",
        problem: "switch_undone",
      });
      expect((await getSiteBackup(db(), liveSiteId, b1.id))?.restoreStatus).toBe("running");

      await settleSiteRestore(db(), "op_rst_1", {
        status: "succeeded",
        problem: "address_not_updated",
      });
      const settledRestore = await getSiteBackup(db(), liveSiteId, b1.id);
      expect(settledRestore).toMatchObject({
        restoreOperationId: "op_rst_1",
        restoreStatus: "succeeded",
        restoreProblem: "address_not_updated",
      });
      expect(settledRestore?.restoredAt).toBeInstanceOf(Date);

      // Re-settling after it is no longer running is a no-op.
      await settleSiteRestore(db(), "op_rst_1", {
        status: "failed",
        problem: "undo_incomplete",
      });
      expect(await getSiteBackup(db(), liveSiteId, b1.id)).toMatchObject({
        restoreStatus: "succeeded",
        restoreProblem: "address_not_updated",
      });

      // Re-running clears restoreProblem and restoredAt.
      await markSiteRestoreRunning(db(), b1.id, "op_rst_2");
      expect(await getSiteBackup(db(), liveSiteId, b1.id)).toMatchObject({
        restoreOperationId: "op_rst_2",
        restoreStatus: "running",
        restoreProblem: null,
        restoredAt: null,
      });

      // Archive lifecycle: prepare on b1 then otherSite, then b2 clears only same site's other rows.
      const readyUntil1 = new Date("2026-11-15T04:00:00.000Z");
      await markSiteArchivePreparing(db(), liveSiteId, b1.id, "op_arc_1");
      await markSiteArchivePreparing(db(), otherSiteId, bOther.id, "op_arc_other");
      await settleSiteArchive(db(), "op_arc_other", {
        status: "ready",
        readyUntil: readyUntil1,
        problem: null,
      });

      // Mismatched opId must not settle b1.
      await settleSiteArchive(db(), "op_arc_wrong", {
        status: "failed",
        readyUntil: null,
        problem: "timeout",
      });
      expect((await getSiteBackup(db(), liveSiteId, b1.id))?.archiveStatus).toBe("preparing");

      await settleSiteArchive(db(), "op_arc_1", {
        status: "ready",
        readyUntil: readyUntil1,
        problem: null,
      });
      expect(await getSiteBackup(db(), liveSiteId, b1.id)).toMatchObject({
        archiveOperationId: "op_arc_1",
        archiveStatus: "ready",
        archiveReadyUntil: readyUntil1,
        archiveProblem: null,
      });

      // Re-settling when no longer preparing is a no-op.
      await settleSiteArchive(db(), "op_arc_1", {
        status: "failed",
        readyUntil: null,
        problem: "no_space",
      });
      expect((await getSiteBackup(db(), liveSiteId, b1.id))?.archiveStatus).toBe("ready");

      // Preparing b2 clears b1's archive state (keeping archiveOperationId) and leaves otherSite untouched.
      await markSiteArchivePreparing(db(), liveSiteId, b2.id, "op_arc_2");
      expect(await getSiteBackup(db(), liveSiteId, b1.id)).toMatchObject({
        archiveOperationId: "op_arc_1",
        archiveStatus: null,
        archiveReadyUntil: null,
        archiveProblem: null,
      });
      expect(await getSiteBackup(db(), liveSiteId, b2.id)).toMatchObject({
        archiveOperationId: "op_arc_2",
        archiveStatus: "preparing",
        archiveReadyUntil: null,
        archiveProblem: null,
      });
      expect(await getSiteBackup(db(), otherSiteId, bOther.id)).toMatchObject({
        archiveOperationId: "op_arc_other",
        archiveStatus: "ready",
        archiveReadyUntil: readyUntil1,
        archiveProblem: null,
      });

      // clearSiteArchive clears archive state of the targeted backup only.
      await settleSiteArchive(db(), "op_arc_2", {
        status: "failed",
        readyUntil: null,
        problem: "no_space",
      });
      await clearSiteArchive(db(), b2.id, "op_arc_2");
      expect(await getSiteBackup(db(), liveSiteId, b2.id)).toMatchObject({
        archiveStatus: null,
        archiveReadyUntil: null,
        archiveProblem: null,
      });
      expect((await getSiteBackup(db(), otherSiteId, bOther.id))?.archiveStatus).toBe("ready");
    } finally {
      await deleteAllSiteBackups(db());
      await db().delete(sites).where(eq(sites.id, otherSiteId));
    }
  });

  it("computes heavyActionRetryAt from non-admin customer actions inside the 60-minute window", async () => {
    const otherSite = await createSiteTransactional(db(), {
      organizationId: orgId,
      hostAllocationId: "alloc_bkp",
      name: "Quota Other Site",
      slug: "quota-other-site",
      phpVersion: "8.4",
      siteType: "wordpress",
    });
    const otherSiteId = otherSite.site.id;

    await db().insert(users).values({
      id: "usr_bkp_platform_admin",
      email: "bkp-platform-admin@example.com",
      name: "Platform Admin",
      passwordHash: "hash",
      platformRole: "infrastructure_admin",
    });

    const tBase = new Date("2026-11-15T10:00:00.000Z");
    const tNow = new Date(tBase.getTime() + 20 * 60_000);
    const oldestCountedAt = new Date(tBase.getTime() + 1_000);

    try {
      const insertOp = async (
        id: string,
        opts: {
          siteId?: string;
          kind?: "site.backups.create" | "site.backups.restore" | "site.backups.download" | "site.backups.prune" | "site.deploy";
          userId?: string | null;
          submittedAt: Date;
        },
      ) => {
        await db()
          .insert(operations)
          .values({
            id,
            organizationId: orgId,
            kind: opts.kind ?? "site.backups.create",
            status: "succeeded",
            resourceType: "site",
            resourceId: opts.siteId ?? liveSiteId,
            requestedByUserId: opts.userId === undefined ? "usr_bkp_admin" : opts.userId,
            submittedAt: opts.submittedAt,
          });
      };

      // Insert 5 counted customer heavy actions inside the window.
      await insertOp("op_ha_1", { kind: "site.backups.create", submittedAt: oldestCountedAt });
      await insertOp("op_ha_2", { kind: "site.backups.restore", submittedAt: new Date(tBase.getTime() + 2_000) });
      await insertOp("op_ha_3", { kind: "site.backups.download", submittedAt: new Date(tBase.getTime() + 3_000) });
      await insertOp("op_ha_4", { kind: "site.backups.create", submittedAt: new Date(tBase.getTime() + 4_000) });
      await insertOp("op_ha_5", { kind: "site.backups.restore", submittedAt: new Date(tBase.getTime() + 5_000) });

      // Excluded actions that must NOT count toward the 6-action limit:
      // 1) At or older than window boundary (now - HEAVY_ACTION_WINDOW_MS)
      await insertOp("op_ha_old_boundary", {
        submittedAt: new Date(tNow.getTime() - HEAVY_ACTION_WINDOW_MS),
      });
      await insertOp("op_ha_old", {
        submittedAt: new Date(tNow.getTime() - HEAVY_ACTION_WINDOW_MS - 1_000),
      });
      // 2) Platform administrator action
      await insertOp("op_ha_admin", {
        userId: "usr_bkp_platform_admin",
        submittedAt: new Date(tBase.getTime() + 6_000),
      });
      // 3) Nightly / system action (null requestedByUserId)
      await insertOp("op_ha_nightly", {
        userId: null,
        submittedAt: new Date(tBase.getTime() + 7_000),
      });
      // 4) Another site
      await insertOp("op_ha_other_site", {
        siteId: otherSiteId,
        submittedAt: new Date(tBase.getTime() + 8_000),
      });
      // 5) Non-heavy kinds
      await insertOp("op_ha_prune", {
        kind: "site.backups.prune",
        submittedAt: new Date(tBase.getTime() + 9_000),
      });
      await insertOp("op_ha_deploy", {
        kind: "site.deploy",
        submittedAt: new Date(tBase.getTime() + 10_000),
      });
      // 6) Excluded current operation id
      await insertOp("op_ha_current", {
        kind: "site.backups.download",
        submittedAt: tNow,
      });

      // Only 5 counted actions -> allowed (null).
      expect(await heavyActionRetryAt(db(), { siteId: liveSiteId }, tNow, "op_ha_current")).toBeNull();

      // Add a 6th counted customer heavy action -> refused until oldestCountedAt leaves the window.
      await insertOp("op_ha_6", {
        kind: "site.backups.download",
        submittedAt: new Date(tBase.getTime() + 11_000),
      });

      const expectedRetryAt = new Date(oldestCountedAt.getTime() + HEAVY_ACTION_WINDOW_MS);
      expect(await heavyActionRetryAt(db(), { siteId: liveSiteId }, tNow, "op_ha_current")).toEqual(
        expectedRetryAt,
      );

      // At the exact instant the oldest counted action leaves the window, 5 remain -> allowed.
      expect(await heavyActionRetryAt(db(), { siteId: liveSiteId }, expectedRetryAt, "op_ha_current")).toBeNull();
    } finally {
      await db().delete(operations);
      await db().delete(sites).where(eq(sites.id, otherSiteId));
      await db().delete(users).where(eq(users.id, "usr_bkp_platform_admin"));
    }
  });

  it("organisation scope refuses the 25th heavy action across sites and ignores platform users", async () => {
    const siteIds = [liveSiteId];
    for (const n of [1, 2, 3, 4]) {
      const created = await createSiteTransactional(db(), {
        organizationId: orgId,
        hostAllocationId: "alloc_bkp",
        name: `Org Quota Site ${n}`,
        slug: `org-quota-site-${n}`,
        phpVersion: "8.4",
        siteType: "wordpress",
      });
      siteIds.push(created.site.id);
    }
    await db().insert(users).values({
      id: "usr_bkp_org_platform",
      email: "bkp-org-platform@example.test",
      name: "Platform Admin",
      passwordHash: "hash",
      platformRole: "infrastructure_admin",
    });
    await db().insert(organizations).values({
      id: "org_bkp_other",
      platformInstallationId: "pin_bkp",
      name: "Other Org",
      slug: "other-org",
    });

    const tNow = new Date("2026-11-15T12:00:00.000Z");
    const at = (s: number) => new Date(tNow.getTime() - HEAVY_ACTION_WINDOW_MS + s * 1_000);
    const insertOp = (id: string, i: number, extra: { userId?: string; organizationId?: string; resourceId?: string } = {}) =>
      db()
        .insert(operations)
        .values({
          id,
          organizationId: extra.organizationId ?? orgId,
          kind: "site.backups.create",
          status: "succeeded",
          resourceType: "site",
          resourceId: extra.resourceId ?? siteIds[i % siteIds.length]!,
          requestedByUserId: extra.userId ?? "usr_bkp_admin",
          submittedAt: at(10 + i),
        });

    try {
      // 23 customer actions spread over five sites: no site reaches its own 6.
      for (let i = 0; i < 23; i++) await insertOp(`op_org_${i}`, i);
      // Neither a platform user's actions nor another organisation's are counted.
      for (let i = 0; i < 5; i++) await insertOp(`op_org_platform_${i}`, i, { userId: "usr_bkp_org_platform" });
      await insertOp("op_org_elsewhere", 0, { organizationId: "org_bkp_other", resourceId: "site_bkp_elsewhere" });
      await insertOp("op_org_current", 0);

      for (const siteId of siteIds) {
        expect(await heavyActionRetryAt(db(), { siteId }, tNow, "op_org_current")).toBeNull();
      }
      // The current one is the 24th: allowed.
      expect(await heavyActionRetryAt(db(), { organizationId: orgId }, tNow, "op_org_current")).toBeNull();

      // One more makes the current one the 25th: refused until the oldest leaves the window.
      await insertOp("op_org_23", 23);
      for (const siteId of siteIds) {
        expect(await heavyActionRetryAt(db(), { siteId }, tNow, "op_org_current")).toBeNull();
      }
      expect(await heavyActionRetryAt(db(), { organizationId: orgId }, tNow, "op_org_current")).toEqual(
        new Date(at(10).getTime() + HEAVY_ACTION_WINDOW_MS),
      );
    } finally {
      await db().delete(operations);
      for (const siteId of siteIds.slice(1)) await db().delete(sites).where(eq(sites.id, siteId));
      await db().delete(users).where(eq(users.id, "usr_bkp_org_platform"));
      await db().delete(organizations).where(eq(organizations.id, "org_bkp_other"));
    }
  });

  it("R96: clearSiteArchive clears only when archiveOperationId matches, leaving a newer preparation intact", async () => {
    const { id: b1Id } = await insertSiteBackup(db(), {
      siteId: liveSiteId,
      kind: "manual",
      status: "running",
      operationId: "op_r96_bak",
    });

    try {
      await settleSiteBackup(db(), "op_r96_bak", {
        status: "succeeded",
        snapshotId: "c".repeat(64),
        sizeBytes: 1024,
        problem: null,
      });

      await markSiteArchivePreparing(db(), liveSiteId, b1Id, "op_arc_old");
      await settleSiteArchive(db(), "op_arc_old", {
        status: "ready",
        readyUntil: new Date("2026-11-15T05:00:00.000Z"),
        problem: null,
      });
      await markSiteArchivePreparing(db(), liveSiteId, b1Id, "op_arc_new");

      // Stale clear from the older archive operation must leave the newer preparation intact.
      await clearSiteArchive(db(), b1Id, "op_arc_old");
      expect(await getSiteBackup(db(), liveSiteId, b1Id)).toMatchObject({
        archiveOperationId: "op_arc_new",
        archiveStatus: "preparing",
        archiveReadyUntil: null,
        archiveProblem: null,
      });

      // Clear with the matching operation id clears the archive fields.
      await clearSiteArchive(db(), b1Id, "op_arc_new");
      expect(await getSiteBackup(db(), liveSiteId, b1Id)).toMatchObject({
        archiveOperationId: "op_arc_new",
        archiveStatus: null,
        archiveReadyUntil: null,
        archiveProblem: null,
      });
    } finally {
      await deleteAllSiteBackups(db());
    }
  });

  it("0011: records the panel copy outcome, sums newest succeeded sizes, and lists admin figures and last restore", async () => {
    const at = new Date("2026-11-15T03:00:00.000Z");
    await upsertBackupSettings(db(), KEY, {
      endpoint: "https://s3.example.com",
      region: "eu-central-1",
      bucket: "panel-backups",
      prefix: "prod",
      accessKeyId: "AKIA1234",
      secretAccessKey: SECRET_1,
      scheduleHourUtc: 3,
      retentionDays: 14,
      updatedByUserId: "usr_bkp_admin",
    });
    await recordPanelBackupOutcome(db(), { at, status: "failed", problem: "panel_dump_failed" });
    const [row] = await db().select().from(backupSettings);
    expect(row).toMatchObject({
      lastPanelBackupAt: at,
      lastPanelBackupStatus: "failed",
      lastPanelBackupProblem: "panel_dump_failed",
    });
    await recordPanelBackupOutcome(db(), { at, status: "succeeded", problem: null });
    const [row2] = await db().select().from(backupSettings);
    expect(row2).toMatchObject({ lastPanelBackupStatus: "succeeded", lastPanelBackupProblem: null });
    expect(await getBackupSettingsPublic(db())).toMatchObject({
      lastPanelBackupAt: at,
      lastPanelBackupStatus: "succeeded",
      lastPanelBackupProblem: null,
    });

    expect(await sumNewestBackupSizes(db())).toBe(0);
    const ok = async (siteId: string, opId: string, startedAt: string, size: number) => {
      const b = await insertSiteBackup(db(), {
        siteId,
        kind: "manual",
        status: "running",
        operationId: opId,
        startedAt: new Date(startedAt),
      });
      await settleSiteBackup(db(), opId, { status: "succeeded", snapshotId: "d".repeat(64), sizeBytes: size });
      return b.id;
    };
    try {
      await ok(liveSiteId, "op_0011_a", "2026-11-13T02:00:00.000Z", 100);
      const newest = await ok(liveSiteId, "op_0011_b", "2026-11-14T02:00:00.000Z", 300);
      // A newer failed attempt does not change the newest succeeded copy.
      await insertSiteBackup(db(), {
        siteId: liveSiteId,
        kind: "nightly",
        status: "failed",
        operationId: null,
        problem: "site_busy",
        startedAt: new Date("2026-11-15T02:00:00.000Z"),
      });
      // Copies of a deleted site are not counted.
      await ok(deletedSiteId, "op_0011_orphan", "2026-11-14T02:00:00.000Z", 5000);
      expect(await sumNewestBackupSizes(db())).toBe(300);

      await markSiteRestoreRunning(db(), newest, "op_0011_rst");
      let live = (await listAdminBackupStatus(db())).find((r) => r.siteId === liveSiteId);
      expect(live).toMatchObject({
        lastSuccessBackupId: newest,
        lastSuccessSizeBytes: 300,
        lastRestore: { backupId: newest, status: "running", finishedAt: null, problem: null },
      });
      await settleSiteRestore(db(), "op_0011_rst", { status: "failed", problem: "other" });
      live = (await listAdminBackupStatus(db())).find((r) => r.siteId === liveSiteId);
      expect(live?.lastRestore).toMatchObject({
        backupId: newest,
        backupStartedAt: "2026-11-14T02:00:00.000Z",
        status: "failed",
        problem: "other",
      });
      expect(live?.lastRestore?.finishedAt).toBeTruthy();
    } finally {
      await deleteAllSiteBackups(db());
    }
  });

  it("M3: a partial backup (DB-level status of M4) counts as the newest backup and as the last success", async () => {
    const make = async (opId: string, startedAt: string, size: number, status: "succeeded" | "partial") => {
      await insertSiteBackup(db(), {
        siteId: liveSiteId,
        kind: "manual",
        status: "running",
        operationId: opId,
        startedAt: new Date(startedAt),
      });
      await settleSiteBackup(db(), opId, { status: "succeeded", snapshotId: "e".repeat(64), sizeBytes: size });
      if (status === "partial") {
        await db().execute(sql`UPDATE site_backups SET status = 'partial' WHERE operation_id = ${opId}`);
      }
    };
    try {
      await make("op_m3_old", "2026-11-13T02:00:00.000Z", 100, "succeeded");
      await make("op_m3_partial", "2026-11-14T02:00:00.000Z", 700, "partial");
      expect(await sumNewestBackupSizes(db())).toBe(700);
      const live = (await listAdminBackupStatus(db())).find((r) => r.siteId === liveSiteId);
      expect(live).toMatchObject({ lastSuccessSizeBytes: 700, lastStatus: "partial" });
    } finally {
      await deleteAllSiteBackups(db());
    }
  });
});
