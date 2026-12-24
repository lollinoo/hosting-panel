import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { AppStackNightlyBackupsService } from "../src/app-stacks/app-stack-nightly-backups.service.js";
import { createHash, randomBytes } from "node:crypto";
import { anyUsableTarget, managedBackupTargets, getPolicy, setPolicyTargets, sql, archiveBackupTarget, auditEvents, backupTargets, createDatabaseClient, seedPhase1Dataset } from "@hosting-panel/database";
import { resolveCopy } from "../src/backups/owner-archives.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { BackupTargetsDtoSchema } from "@hosting-panel/contracts";
import { BackupTargetsService } from "../src/backups/backup-targets.service.js";
import { BackupPoliciesService } from "../src/backups/backup-policies.service.js";
import { readConnection, resolveDispatchTarget } from "../src/backups/cloud-connections.js";
import { CloudBackupsController } from "../src/controllers/cloud-backups.controller.js";

const client = createDatabaseClient({ mode: "pglite" });
const key = randomBytes(32);
const req = {} as never;
const actor = { user: { id: "usr_infra" }, claims: { jti: "session" }, principal: { memberships: [] } };
const probe = vi.fn(async () => ({ outcome: "ok" }));
const api = new CloudBackupsController({
  authenticateRequest: async () => actor,
  requirePlatformPermission: async () => undefined,
  requireOrgPermission: async () => undefined,
} as never, client, { runtimeBackend: "linux-systemd", secretsMasterKey: key } as never,
{ backups: probe } as never, { panelUrl: async () => "https://panel.example" } as never);

beforeAll(async () => {
  await client.migrate();
  await seedPhase1Dataset(client.db);
}, 30_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  await client.close();
});

it("checks ownership, private approvals on each dispatch, identity and the probe before persistence", async () => {
  const input = { name: "Vault", provider: "webdav", url: "https://nas.example/dav", user: "a", password: "private-pass" };
  await expect(api.connect(req, { ...input, organizationId: "org_acme" })).rejects.toThrow("Owner");
  probe.mockResolvedValueOnce({ outcome: "failed" });
  await expect(api.connect(req, input)).rejects.toThrow("verify");
  expect(await client.db.select().from(backupTargets).then((rows) => rows.filter((r) => r.kind === "cloud"))).toHaveLength(0);
  const approval = { provider: "webdav", host: "nas.example", port: 443 };
  await api.approve(req, { ...approval, approved: true });
  const result = await api.connect(req, input);
  if (!("targetId" in result.data)) throw new Error();
  const { targetId } = result.data;
  const admin = new BackupTargetsService(client, new InMemoryDockerSimulatorAdapter(), {} as never);
  const list = BackupTargetsDtoSchema.parse(await admin.list());
  expect(list.targets.find((target) => target.id === targetId)).toMatchObject({ provider: "webdav" });
  expect(JSON.stringify(list)).not.toMatch(/nas\.example|private-pass/);
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({ remote: { approvedPrivate: true } });
  await api.approve(req, { ...approval, approved: false });
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({ remote: { approvedPrivate: false } });
  await expect(api.connect(req, { ...input, targetId, user: "other" })).rejects.toThrow("verify");
  await archiveBackupTarget(client.db, targetId);
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({ remote: { user: "a" } });
});

it("consumes state once for the same session, refreshes and refuses another Dropbox account", async () => {
  const provider = "dropbox";
  await api.register(req, { provider, clientId: "client", clientSecret: "private-secret" });
  const input = { provider, name: "Docs" };
  async function begin(targetId?: string) {
    const { data } = await api.connect(req, { ...input, targetId });
    if (!("authorizationUrl" in data)) throw new Error();
    const url = new URL(data.authorizationUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe("https://panel.example/api/cloud-backups/callback");
    return { state: url.searchParams.get("state"), code: "private-code" };
  }
  const callback = await begin();
  actor.claims.jti = "other";
  await expect(api.callback(req, callback)).rejects.toThrow("verify");
  actor.claims.jti = "session";
  const token = { access_token: "private-access", refresh_token: "private-refresh", expires_in: 30, account_id: "A" };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json({ access_token: "renewed", expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ ...token, account_id: "B" }))
    .mockResolvedValueOnce(new Response("private-secret", { status: 302 }));
  vi.stubGlobal("fetch", fetcher);
  const { data: { targetId } } = await api.callback(req, callback);
  await expect(api.callback(req, callback)).rejects.toThrow("verify");
  await expect(api.register(req, { provider, clientId: "other", clientSecret: "rotated" })).rejects.toThrow("verify");
  await api.register(req, { provider, clientId: "client", clientSecret: "rotated" });
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({ remote: { accessToken: "renewed" } });
  await expect(api.callback(req, await begin(targetId))).rejects.toThrow("verify");
  await expect(api.callback(req, await begin(targetId))).rejects.toThrow("verify");
  expect(fetcher.mock.calls.every((args) => args[1].redirect === "error")).toBe(true);
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({ remote: { accessToken: "renewed" } });
  expect(JSON.stringify([await api.apps(req), await client.db.select().from(backupTargets),
    await client.db.select().from(auditEvents)])).not.toContain("private-");
});

it.each(["drive", "onedrive"] as const)("binds the %s root before probing", async (provider) => {
  await api.register(req, { provider, clientId: "client", clientSecret: "private-secret" });
  const result = await api.connect(req, {
    name: "Team", provider, ...(provider === "drive" ? { sharedDriveId: "team1" } : {}),
  });
  if (!("authorizationUrl" in result.data)) throw new Error();
  const state = new URL(result.data.authorizationUrl).searchParams.get("state");
  const folder = { id: "leaf", driveId: "team1", trashed: false, mimeType: "application/vnd.google-apps.folder" };
  const fetcher = vi.fn();
  const grant = () => fetcher
    .mockResolvedValueOnce(Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json(provider === "drive"
      ? { user: { permissionId: "owner" } } : { id: "team1", driveType: "business" }));
  vi.stubGlobal("fetch", grant());
  if (provider === "drive") fetcher.mockResolvedValueOnce(Response.json({ files: [folder] }));
  const { data: { targetId } } = await api.callback(req, { code: "code", state });
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({
    remote: provider === "drive" ? { rootFolderId: "leaf", sharedDriveId: "team1" } : { driveId: "team1", driveType: "business" },
  });
  if (provider !== "drive") return;
  expect(new URL(fetcher.mock.calls[2]![0]).searchParams.get("q")).toContain(targetId.slice(4));
  const reconnect = async (item: object) => {
    const { data } = await api.connect(req, { name: "Team", provider, targetId });
    if (!("authorizationUrl" in data)) throw new Error();
    grant().mockResolvedValueOnce(Response.json(item));
    return api.callback(req, { code: "code", state: new URL(data.authorizationUrl).searchParams.get("state") });
  };
  await reconnect({ ...folder, name: "renamed" });
  expect(fetcher.mock.calls.at(-1)![0]).toContain("/files/leaf?");
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({
    target: expect.objectContaining({ remote: expect.objectContaining({ rootFolderId: "leaf" }) }),
  }));
  probe.mockClear();
  await expect(reconnect({ ...folder, trashed: true })).rejects.toThrow("verify");
  await expect(reconnect({ ...folder, id: "replacement" })).rejects.toThrow("verify");
  expect(probe).not.toHaveBeenCalled();
});

it("binds exclusive backups to a verified owner, one session and one version per copy", async () => {
  const organizationId = "org_acme";
  const owner = { ...actor, claims: { jti: "session" }, impersonation: false, principal: { memberships: [{
    organizationId, membershipStatus: "active", organizationStatus: "active",
    roleBindings: [{ roleName: "customer_owner", scopeType: "organization" }],
  }] } };
  const answer = "a".repeat(64);
  const challenge = "-----BEGIN AGE ENCRYPTED FILE-----";
  const executor = { backups: vi.fn(async ({ action }) => action === "archiveUpload" ? { verified: true } : action === "ageChallenge"
    ? { challenge, digest: createHash("sha256").update(answer).digest("hex") } : { outcome: "ok" }) };
  const control = new CloudBackupsController({
    authenticateRequest: async () => owner, requireOrgPermission: async () => undefined,
  } as never, client, { runtimeBackend: "linux-systemd", secretsMasterKey: key } as never, executor as never, {} as never);
  const result = await control.connect(req, {
    organizationId, name: "Private", provider: "webdav", url: "https://nas.example/vault", user: "a", password: "pass",
  });
  if (!("targetId" in result.data)) throw new Error();
  const { targetId } = result.data;
  const recipient = "age1" + "q".repeat(58);
  const begin = { action: "challenge", recipient, targetId, organizationId };
  const finish = { action: "verify", targetId, organizationId, answer };
  owner.impersonation = true;
  await expect(control.archives(req, begin)).rejects.toThrow("Owner");
  owner.impersonation = false;
  expect(await control.archives(req, begin)).toEqual({ data: { challenge } });
  owner.claims.jti = "another";
  await expect(control.archives(req, finish)).rejects.toThrow("verify");
  owner.claims.jti = "session";
  await expect(control.archives(req, { ...finish, answer: "0".repeat(64) })).rejects.toThrow("verify");
  expect(await control.archives(req, finish)).toEqual({ data: { version: 1 } });
  await expect(control.archives(req, finish)).rejects.toThrow("verify");
  expect(await resolveDispatchTarget(client.db, key, targetId)).toBeNull();
  await client.db.execute(sql`UPDATE backup_targets SET last_test_at=NULL WHERE id=${targetId}`);
  const simulator = new InMemoryDockerSimulatorAdapter();
  const probes = vi.spyOn(simulator, "backups");
  await new AppStackNightlyBackupsService(client, {
    runtimeBackend: "linux-systemd", secretsMasterKey: key,
  } as never, simulator).run();
  expect(probes).toHaveBeenCalledWith({ action: "test", target: expect.objectContaining({ targetId }) });
  expect(await resolveDispatchTarget(client.db, key, targetId)).toBeNull();
  await client.db.execute(sql`INSERT INTO site_backups (id,site_id,kind,status)
    VALUES ('backup_age','site_acme_shop','nightly','running')`);
  await client.db.execute(sql`INSERT INTO site_backup_copies (id,backup_id,target_id,status)
    VALUES ('copy_age','backup_age',${targetId},'running')`);
  const copy = () => resolveCopy(client.db, key, targetId, "copy_age", organizationId, false);
  expect(await copy()).toMatchObject({ ownerArchive: { version: 1, recipient } });
  expect(await resolveCopy(client.db, key, targetId, "copy_age", "org_else", false)).toBeNull();
  await control.archives(req, begin);
  expect(await control.archives(req, finish)).toEqual({ data: { version: 2 } });
  expect(await copy()).toMatchObject({ ownerArchive: { version: 1, recipient } });
  const snapshot = "b".repeat(64);
  await client.db.execute(sql`UPDATE site_backup_copies SET status='succeeded', snapshot_id=${snapshot} WHERE id='copy_age'`);
  await client.db.execute(sql`UPDATE site_backups SET status='succeeded', snapshot_id=${snapshot} WHERE id='backup_age'`);
  const filename = "v1-" + createHash("sha256").update("copy_age").digest("hex") + ".zip";
  const archive = { filename, organizationId, resourceId: "site_acme_shop", targetId };
  const upload = { ...archive, action: "upload", dataBase64: "YWJj", offset: 0, last: true };
  await expect(control.archives(req, { ...archive, action: "import", confirmed: true })).rejects.toThrow("verify");
  await expect(control.archives(req, { ...upload, resourceId: "site_acme_blog" })).rejects.toThrow("verify");
  expect(await control.archives(req, upload)).toEqual({ data: { verified: true } });
  expect(executor.backups).toHaveBeenLastCalledWith(expect.objectContaining({ action: "archiveUpload", digest: snapshot }));
  await expect(control.archives(req, { ...archive, action: "import", confirmed: false })).rejects.toThrow();
  const managed = await api.connect(req, {
    name: "Managed", provider: "webdav", url: "https://managed.example/dav", user: "a", password: "pass",
  });
  if (!("targetId" in managed.data)) throw new Error();
  await setPolicyTargets(client.db, (await getPolicy(client.db, "default_site")).id, [managed.data.targetId]);
  const managedTarget = { targetId: managed.data.targetId, kind: "cloud" as const, required: true, priority: 2 };
  const exclusive = { ...managedTarget, targetId, priority: 1 };
  expect(await managedBackupTargets(client.db, [exclusive, managedTarget])).toEqual([{ ...managedTarget, priority: 1 }]);
  expect(await managedBackupTargets(client.db, [exclusive])).toEqual([]);
  const confirmed = { ...archive, action: "import", confirmed: true };
  expect(await control.archives(req, confirmed)).toMatchObject({ data: { operationId: expect.any(String) } });
  await expect(control.archives(req, confirmed)).rejects.toThrow("verify");
  const imported = await client.db.execute(sql`SELECT target_id, archive_import FROM site_backup_copies
    WHERE archive_import IS NOT NULL`);
  expect(imported.rows).toMatchObject([{ target_id: managed.data.targetId, archive_import: { digest: snapshot } }]);
});

it("erases private credentials, refuses further dispatch and reconnects only the original location", async () => {
  const policies = new BackupPoliciesService(client);
  const organizationId = "org_acme";
  const membership = { organizationId, organizationStatus: "active", membershipStatus: "active",
    roleBindings: [{ roleName: "customer_owner", scopeType: "organization" }] };
  const principal = { memberships: [membership] };
  const owner = new CloudBackupsController({
    authenticateRequest: async () => ({ ...actor, principal }),
    requireOrgPermission: async () => undefined,
  } as never, client, { runtimeBackend: "linux-systemd", secretsMasterKey: key } as never,
  { backups: probe } as never, {} as never);
  const input = { organizationId, name: "Storage", provider: "webdav",
    url: "https://nas.example/dav", user: "a", password: "discard-me", folder: "private" };
  const { data } = await owner.connect(req, input);
  if (!("targetId" in data)) throw new Error();
  const { targetId } = data;
  await expect(policies.disconnect("org_beta", targetId, actor.user.id, key)).rejects.toThrow();
  await policies.disconnect(organizationId, targetId, actor.user.id, key);
  expect(await resolveDispatchTarget(client.db, key, targetId)).toBeNull();
  expect(await readConnection(client.db, key, targetId, organizationId)).toMatchObject({ connection: { remote: { password: "" } } });
  await expect(owner.connect(req, { ...input, targetId, folder: "other" })).rejects.toThrow();
  await owner.connect(req, { ...input, targetId, password: "new-pass" });
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({ remote: { password: "new-pass" } });
  await client.db.execute(sql`UPDATE backup_targets SET enabled=false WHERE id<>${targetId}`);
  expect(await anyUsableTarget(client.db)).toBe(false);
  expect(await anyUsableTarget(client.db, "scheduler")).toBe(true);
});
