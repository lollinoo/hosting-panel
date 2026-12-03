import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// Issue #14, migration 0035: an administrator removes a customer and the organization row stays as a tombstone, so one
// nullable column is all that is added; every existing organization stays live.
const dir = resolveMigrationsDirectory();
const M0035 = "0035_organization_deleted_at.sql";
const files = readdirSync(dir)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const read = (file: string) => readFileSync(path.join(dir, file), "utf8");

const COLUMNS = `SELECT table_name, column_name, data_type, is_nullable, column_default
  FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name`;

describe("0035 the organization row of a removed customer stays, marked", () => {
  let pg: PGlite;

  beforeAll(async () => {
    pg = new PGlite();
    for (const file of files) {
      if (file >= M0035) break;
      await pg.exec(read(file));
    }
    await pg.exec(`
      INSERT INTO platform_installations (id, name) VALUES ('pi','pi');
      INSERT INTO organizations (id, platform_installation_id, name, slug) VALUES ('o','pi','o','o');`);
  }, 120_000);

  afterAll(async () => {
    await pg.close();
  });

  it("adds one nullable column that is empty on every existing organization, and runs again unchanged", async () => {
    const columns = async () => (await pg.query<Record<string, unknown>>(COLUMNS)).rows;
    const before = await columns();
    await pg.exec(read(M0035));
    const after = await columns();
    const text = (r: Record<string, unknown>) => JSON.stringify(r);
    expect(after.filter((c) => !before.map(text).includes(text(c)))).toEqual([
      { table_name: "organizations", column_name: "deleted_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
    ]);
    expect(before.filter((c) => !after.map(text).includes(text(c)))).toEqual([]);
    expect((await pg.query("SELECT id, deleted_at FROM organizations")).rows).toEqual([{ id: "o", deleted_at: null }]);
    await pg.exec(read(M0035));
    expect(await columns()).toEqual(after);
  });

  it("an insert that does not name the column, as the previous release writes it after a rollback, stores a live organization", async () => {
    await pg.exec(`INSERT INTO organizations (id, platform_installation_id, name, slug) VALUES ('o_rolled_back','pi','r','r')`);
    expect((await pg.query("SELECT deleted_at FROM organizations WHERE id = 'o_rolled_back'")).rows).toEqual([{ deleted_at: null }]);
  });
});
