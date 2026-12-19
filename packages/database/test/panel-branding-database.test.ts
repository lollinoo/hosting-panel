import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabaseClient,
  deleteBrandingAsset,
  getBranding,
  getBrandingAsset,
  listBrandingAssetMeta,
  resolveMigrationsDirectory,
  saveBranding,
  saveBrandingAsset,
  seedPhase1Dataset,
  sql,
  users,
  type DatabaseClient,
} from "../src/index.js";

describe("@hosting-panel/database - 0045 panel branding", () => {
  let client: DatabaseClient;
  let actorId: string;
  const db = () => client.db;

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
    const file = readdirSync(dir).find((name) => name.startsWith("0045_"));
    expect(file).toBe("0045_panel_branding.sql");
    const text = readFileSync(path.join(dir, file!), "utf8");
    const statements = text.replace(/--[^\n]*/g, "");
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS panel_branding/);
    expect(statements).not.toMatch(/^\s*(ALTER|DROP|UPDATE|DELETE|INSERT|TRUNCATE)\b/im);
    await db().execute(sql.raw(text));
    await db().execute(sql.raw(text));
  });

  it("holds no row until a choice is saved, so a read has nothing to return", async () => {
    expect(await getBranding(db())).toBeNull();
    const rows = await db().execute(sql`SELECT count(*)::int AS n FROM panel_branding`);
    expect((rows.rows[0] as { n: number }).n).toBe(0);
  });

  it("the first save inserts the row and a second one replaces it", async () => {
    await saveBranding(db(), { name: "Studio Rossi", accent: "teal", actorId });
    expect(await getBranding(db())).toMatchObject({ name: "Studio Rossi", accent: "teal", updatedByUserId: actorId });
    const first = (await getBranding(db()))!.updatedAt;

    await saveBranding(db(), { name: "Rossi Hosting", accent: "rose", actorId: null });
    const after = (await getBranding(db()))!;
    expect(after).toMatchObject({ name: "Rossi Hosting", accent: "rose", updatedByUserId: null });
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(first.getTime());
    const rows = await db().execute(sql`SELECT count(*)::int AS n FROM panel_branding`);
    expect((rows.rows[0] as { n: number }).n).toBe(1);
  });

  it("a second row and an unknown accent are impossible", async () => {
    await expect(db().execute(sql`INSERT INTO panel_branding (id, name, accent) VALUES (2, 'Other', 'blue')`)).rejects.toThrow();
    await expect(db().execute(sql`UPDATE panel_branding SET accent = 'green'`)).rejects.toThrow();
    await expect(saveBranding(db(), { name: "Rossi", accent: "orange", actorId: null })).rejects.toThrow();
    expect(await getBranding(db())).toMatchObject({ name: "Rossi Hosting", accent: "rose" });
  });

  it("the column defaults are the panel's own name and the blue accent", async () => {
    await db().execute(sql`DELETE FROM panel_branding`);
    await db().execute(sql`INSERT INTO panel_branding DEFAULT VALUES`);
    expect(await getBranding(db())).toMatchObject({ name: "Hosting Panel", accent: "blue", updatedByUserId: null });
  });

  it("deleting the user who saved it keeps the row and clears the reference", async () => {
    await db().execute(sql`INSERT INTO users (id, email, name) VALUES ('usr_branding_tmp', 'branding-tmp@example.test', 'Tmp')`);
    await saveBranding(db(), { name: "Tmp", accent: "violet", actorId: "usr_branding_tmp" });
    await db().execute(sql`DELETE FROM users WHERE id = 'usr_branding_tmp'`);
    expect(await getBranding(db())).toMatchObject({ name: "Tmp", accent: "violet", updatedByUserId: null });
  });

  it("0056 is additive, idempotent, stores enriched settings and validates panel_branding_assets constraints", async () => {
    const dir = resolveMigrationsDirectory();
    const file = readdirSync(dir).find((name) => name.startsWith("0056_"));
    expect(file).toBe("0056_panel_branding_enrichment.sql");
    const text = readFileSync(path.join(dir, file!), "utf8");
    const statements = text
      .replace(/--[^\n]*/g, "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) await db().execute(sql.raw(stmt));
    for (const stmt of statements) await db().execute(sql.raw(stmt));

    await saveBranding(db(), {
      name: "Studio Rossi",
      accent: "teal",
      hideNameWithLogo: true,
      settings: { loginTagline: { it: "Benvenuto", en: "Welcome" } },
      actorId,
    });
    expect(await getBranding(db())).toMatchObject({
      name: "Studio Rossi",
      accent: "teal",
      hideNameWithLogo: true,
      settings: { loginTagline: { it: "Benvenuto", en: "Welcome" } },
      updatedByUserId: actorId,
    });

    const sha = "a".repeat(64);
    const saved = await saveBrandingAsset(db(), {
      slot: "logo_light",
      mimeType: "image/png",
      sha256: sha,
      byteSize: 128,
      width: 200,
      height: 60,
      dataBase64: "iVBORw0KGgo=",
      actorId,
    });
    expect(saved).toMatchObject({ slot: "logo_light", mimeType: "image/png", sha256: sha, byteSize: 128, width: 200, height: 60 });
    expect(await listBrandingAssetMeta(db())).toHaveLength(1);
    expect(await getBrandingAsset(db(), "logo_light")).toMatchObject({ dataBase64: "iVBORw0KGgo=" });

    // Constraints reject invalid slot/mime/size combinations
    await expect(
      db().execute(
        sql`INSERT INTO panel_branding_assets (slot, mime_type, sha256, byte_size, width, height, data_base64)
            VALUES ('favicon', 'image/jpeg', ${sha}, 100, 32, 32, 'AAAA')`,
      ),
    ).rejects.toThrow();
    await expect(
      db().execute(
        sql`INSERT INTO panel_branding_assets (slot, mime_type, sha256, byte_size, width, height, data_base64)
            VALUES ('favicon', 'image/png', ${sha}, 70000, 32, 32, 'AAAA')`,
      ),
    ).rejects.toThrow();
    await expect(
      db().execute(
        sql`INSERT INTO panel_branding_assets (slot, mime_type, sha256, byte_size, width, height, data_base64)
            VALUES ('logo_light', 'image/x-icon', ${sha}, 100, 32, 32, 'AAAA')`,
      ),
    ).rejects.toThrow();

    expect(await deleteBrandingAsset(db(), "logo_light")).toBe(true);
    expect(await deleteBrandingAsset(db(), "logo_light")).toBe(false);
    expect(await getBrandingAsset(db(), "logo_light")).toBeNull();
  });
});
