import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addAppTemplateVersion,
  archiveAppTemplate,
  createAppTemplate,
  createDatabaseClient,
  createRegistryLogin,
  decryptSecretAesGcm,
  deleteRegistryLogin,
  findRegistryLoginForHost,
  findRegistryLoginForImage,
  getRegistryLogin,
  listRegistryLogins,
  publishedTemplateVersionsByRegistryHost,
  registryLoginTokenAad,
  RegistryLoginRepositoryError,
  replaceRegistryLogin,
  resolveMigrationsDirectory,
  seedPhase1Dataset,
  sql,
  updateAppTemplate,
  users,
  type DatabaseClient,
} from "../src/index.js";

const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);
const TOKEN = "SENTINEL-REGISTRY-TOKEN-0123456789";
const NEW_TOKEN = "SENTINEL-REPLACEMENT-TOKEN-9876543210";

async function errorOf(promise: Promise<unknown>): Promise<{ code: string; reason: string } | "NO_ERROR"> {
  try {
    await promise;
    return "NO_ERROR";
  } catch (err) {
    if (err instanceof RegistryLoginRepositoryError) return { code: err.code, reason: err.reason };
    throw err;
  }
}

describe("@hosting-panel/database - registry logins (migration 0041)", () => {
  let client: DatabaseClient;
  let actorId: string;
  const db = () => client.db;
  let counter = 0;
  const template = (images: readonly string[], hash = "a") => {
    counter += 1;
    return createAppTemplate(db(), {
      slug: `reg-tpl-${String(counter)}`,
      name: `Reg ${String(counter)}`,
      description: null,
      category: "web",
      firstVersion: { source: "# v1\n", specVersion: 1, compiledSchema: { services: images.map((name) => ({ key: "app", image: { name } })) }, specHash: hash.repeat(64) },
      createdBy: null,
    });
  };
  const publish = async (images: readonly string[]) => {
    const created = await template(images);
    await updateAppTemplate(db(), { templateId: created.template.id, enabled: true });
    return created;
  };

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await seedPhase1Dataset(client.db);
    const [user] = await db().select({ id: users.id }).from(users).limit(1);
    actorId = user!.id;
  }, 120_000);

  afterAll(async () => {
    await client.close();
  });

  it("the migration only adds the table and runs again without error", async () => {
    const dir = resolveMigrationsDirectory();
    const file = readdirSync(dir).find((name) => name.startsWith("0041_"));
    expect(file).toBe("0041_registry_logins.sql");
    const text = readFileSync(path.join(dir, file!), "utf8");
    const statements = text.replace(/--[^\n]*/g, "");
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS registry_logins/);
    expect(statements).not.toMatch(/^\s*(ALTER|DROP|UPDATE|DELETE|INSERT|TRUNCATE)\b/im);
    await db().execute(sql.raw(text));
    await db().execute(sql.raw(text));
  });

  it("stores a login: the token is encrypted, the row holds no plaintext, and no function returns the token but the lookup for a pull", async () => {
    const record = await createRegistryLogin(db(), KEY, { host: "ghcr.io", username: "deploy-bot", token: TOKEN, actorId });
    expect(record).toMatchObject({ host: "ghcr.io", username: "deploy-bot", createdByUserId: actorId, updatedByUserId: actorId });
    expect(record.id).toMatch(/^rlg_[0-9a-f]{32}$/);
    expect(Object.keys(record).sort()).toEqual(["createdAt", "createdByUserId", "host", "id", "updatedAt", "updatedByUserId", "username"]);
    expect(JSON.stringify(record)).not.toContain(TOKEN);
    expect(JSON.stringify(await listRegistryLogins(db()))).not.toContain(TOKEN);
    expect(JSON.stringify(await getRegistryLogin(db(), record.id))).not.toContain(TOKEN);

    const raw = await db().execute(sql`SELECT row_to_json(r)::text AS j FROM registry_logins r WHERE id = ${record.id}`);
    expect(JSON.stringify(raw.rows)).not.toContain(TOKEN);
    expect(JSON.stringify(raw.rows)).not.toContain(Buffer.from(TOKEN).toString("base64"));

    const found = await findRegistryLoginForHost(db(), KEY, "ghcr.io");
    expect(found).toEqual({ host: "ghcr.io", username: "deploy-bot", token: TOKEN });
    expect(await findRegistryLoginForHost(db(), KEY, "quay.io")).toBeNull();
    expect(await getRegistryLogin(db(), "rlg_00000000000000000000000000000000")).toBeNull();
  });

  it("matches a login by the host of an image name alone, and a Hub name finds the docker.io login", async () => {
    await createRegistryLogin(db(), KEY, { host: "docker.io", username: "hub-user", token: "hub-token-1234", actorId: null });
    const hub = { host: "docker.io", username: "hub-user", token: "hub-token-1234" };
    for (const image of ["nginx", "nginx:1.27", "library/nginx", "bitnami/redis", "docker.io/library/nginx", "index.docker.io/library/nginx", "DOCKER.IO/library/nginx"]) {
      expect(await findRegistryLoginForImage(db(), KEY, image), image).toEqual(hub);
    }
    for (const image of ["ghcr.io/owner/app:1.0", "GHCR.IO/owner/app"]) {
      expect((await findRegistryLoginForImage(db(), KEY, image))?.host, image).toBe("ghcr.io");
    }
    expect(await findRegistryLoginForImage(db(), KEY, "registry.example.com:5000/team/app")).toBeNull();
  });

  it("one login per host: a second is refused with a conflict and stores nothing", async () => {
    const before = (await listRegistryLogins(db())).length;
    expect(await errorOf(createRegistryLogin(db(), KEY, { host: "ghcr.io", username: "other", token: "other-token", actorId: null }))).toEqual({
      code: "ALREADY_EXISTS",
      reason: "registry_host_taken",
    });
    expect(await listRegistryLogins(db())).toHaveLength(before);
    expect((await findRegistryLoginForHost(db(), KEY, "ghcr.io"))?.username).toBe("deploy-bot");
  });

  it("refuses a host that is not the normalized public host of a registry, and the database refuses a host with capitals", async () => {
    for (const host of ["GHCR.io", "myregistry", "ghcr.io/owner", "localhost:5000", "127.0.0.1", "index.docker.io", ""]) {
      expect(await errorOf(createRegistryLogin(db(), KEY, { host, username: "u", token: "t", actorId: null })), host).toEqual({
        code: "VALIDATION_ERROR",
        reason: "registry_host_invalid",
      });
    }
    await expect(
      db().execute(sql`INSERT INTO registry_logins (id, registry_host, username, token_ciphertext_base64, token_iv_base64, token_auth_tag_base64)
        VALUES ('rlg_ffffffffffffffffffffffffffffffff', 'GHCR.io', 'u', 'x', 'y', 'z')`),
    ).rejects.toThrow();
  });

  it("replaces the username and the token of a login, keeps its id and host, and the old token is gone", async () => {
    const before = (await listRegistryLogins(db())).find((login) => login.host === "ghcr.io")!;
    const rawBefore = await db().execute(sql`SELECT token_ciphertext_base64 AS c, token_iv_base64 AS i FROM registry_logins WHERE id = ${before.id}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const replaced = await replaceRegistryLogin(db(), KEY, before.id, { username: "new-bot", token: NEW_TOKEN, actorId });
    expect(replaced).toMatchObject({ id: before.id, host: "ghcr.io", username: "new-bot", updatedByUserId: actorId });
    expect(replaced!.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(replaced!.createdAt).toEqual(before.createdAt);
    expect(await findRegistryLoginForHost(db(), KEY, "ghcr.io")).toEqual({ host: "ghcr.io", username: "new-bot", token: NEW_TOKEN });
    const rawAfter = await db().execute(sql`SELECT row_to_json(r)::text AS j, token_ciphertext_base64 AS c, token_iv_base64 AS i FROM registry_logins r WHERE id = ${before.id}`);
    expect(JSON.stringify(rawAfter.rows)).not.toContain(NEW_TOKEN);
    expect(JSON.stringify(rawAfter.rows)).not.toContain(TOKEN);
    expect((rawAfter.rows[0] as { c: string }).c).not.toBe((rawBefore.rows[0] as { c: string }).c);
    expect((rawAfter.rows[0] as { i: string }).i).not.toBe((rawBefore.rows[0] as { i: string }).i);
    expect(await replaceRegistryLogin(db(), KEY, "rlg_00000000000000000000000000000000", { username: "x", token: "y", actorId: null })).toBeNull();
  });

  it("the token is bound to its row and to the master key: a token moved to another row or read with another key does not decrypt", async () => {
    const hub = (await listRegistryLogins(db())).find((login) => login.host === "docker.io")!;
    const ghcr = (await listRegistryLogins(db())).find((login) => login.host === "ghcr.io")!;
    await expect(findRegistryLoginForHost(db(), OTHER_KEY, "ghcr.io")).rejects.toThrow();
    const raw = await db().execute(
      sql`SELECT token_ciphertext_base64 AS c, token_iv_base64 AS i, token_auth_tag_base64 AS t FROM registry_logins WHERE id = ${ghcr.id}`,
    );
    const { c, i, t } = raw.rows[0] as { c: string; i: string; t: string };
    expect(() => decryptSecretAesGcm({ ...registryLoginTokenAad(hub.id), ciphertextBase64: c, ivBase64: i, authTagBase64: t, masterKey: KEY })).toThrow();
    expect(decryptSecretAesGcm({ ...registryLoginTokenAad(ghcr.id), ciphertextBase64: c, ivBase64: i, authTagBase64: t, masterKey: KEY })).toBe(NEW_TOKEN);
  });

  it("counts, per host, the published template versions whose images name it: once per version, none for a template that is not published", async () => {
    expect((await publishedTemplateVersionsByRegistryHost(db())).size).toBe(0);
    await publish(["ghcr.io/owner/app:1.0", "ghcr.io/owner/db"]);
    await publish(["ghcr.io/owner/other", "docker.io/library/redis", "nginxinc/nginx-unprivileged"]);
    await publish(["registry.example.com:5000/team/app"]);
    await template(["ghcr.io/owner/draft"]);
    const archived = await publish(["ghcr.io/owner/archived"]);
    await archiveAppTemplate(db(), archived.template.id);
    const older = await publish(["ghcr.io/owner/first-version"]);
    const second = await addAppTemplateVersion(db(), {
      templateId: older.template.id,
      version: { source: "# v2\n", specVersion: 1, compiledSchema: { services: [{ key: "app", image: { name: "quay.io/owner/second" } }] }, specHash: "c".repeat(64) },
      createdBy: null,
    });
    await updateAppTemplate(db(), { templateId: older.template.id, defaultVersionId: second.version.id });
    await publish([]);

    const counts = await publishedTemplateVersionsByRegistryHost(db());
    expect(Object.fromEntries(counts)).toEqual({
      "ghcr.io": 2,
      "docker.io": 1,
      "registry.example.com:5000": 1,
      "quay.io": 1,
    });
  });

  it("deletes a login and answers it; nothing to delete answers null", async () => {
    const hub = (await listRegistryLogins(db())).find((login) => login.host === "docker.io")!;
    expect(await deleteRegistryLogin(db(), hub.id)).toMatchObject({ id: hub.id, host: "docker.io", username: "hub-user" });
    expect(await findRegistryLoginForHost(db(), KEY, "docker.io")).toBeNull();
    expect(await deleteRegistryLogin(db(), hub.id)).toBeNull();
    expect((await listRegistryLogins(db())).map((login) => login.host)).toEqual(["ghcr.io"]);
  });
});
