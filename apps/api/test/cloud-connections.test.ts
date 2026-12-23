import { randomBytes } from "node:crypto";
import { archiveBackupTarget, auditEvents, backupTargets, createDatabaseClient, seedPhase1Dataset } from "@hosting-panel/database";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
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
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json(provider === "drive"
      ? { user: { permissionId: "owner" } } : { id: "team1", driveType: "business" })));
  const { data: { targetId } } = await api.callback(req, { code: "code", state });
  expect(await resolveDispatchTarget(client.db, key, targetId)).toMatchObject({
    remote: provider === "drive" ? { rootFolderId: "team1", sharedDriveId: "team1" } : { driveId: "team1", driveType: "business" },
  });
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
});
