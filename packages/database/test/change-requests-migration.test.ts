import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

it("retires legacy customer links on upgrade and invalidates verified changes even on offline resets", async () => {
  const db = new PGlite();
  const dir = resolveMigrationsDirectory();
  const upgrade = "0069_change_requests.sql";
  const apply = (file: string) => db.exec(readFileSync(join(dir, file), "utf8"));
  try {
    for (const file of readdirSync(dir).sort()) {
      if (file.endsWith(".sql") && file < upgrade) await apply(file);
    }
    await db.exec(`
      INSERT INTO users (id, name, email, platform_role) VALUES
        ('a','Admin','a@example.test','infrastructure_admin'), ('c','Customer','c@example.test',NULL);
      INSERT INTO email_changes (id, user_id, email, new_hash, needs_approval, expires_at) VALUES
        ('1','a','admin@example.test','first',false,now()+interval '30 minutes'),
        ('2','c','customer@example.test','second',false,now()+interval '30 minutes');
    `);
    await apply(upgrade);
    expect((await db.query("SELECT user_id FROM email_changes")).rows).toEqual([{ user_id: "a" }]);
    await db.exec(`
      INSERT INTO change_requests (id, user_id, field, previous_value, value, reason, status, verified_at, expires_at)
        VALUES ('r','c','email','c@example.test','new@example.test','private','pending',now(),now()+interval '7 days');
      UPDATE users SET password_hash = 'reset' WHERE id = 'c';
    `);
    expect((await db.query("SELECT status FROM change_requests")).rows).toEqual([{ status: "superseded" }]);
    expect((await db.query("SELECT action, details FROM audit_events WHERE target_id = 'r'")).rows)
      .toEqual([{ action: "account.change.superseded", details: {} }]);
  } finally {
    await db.close();
  }
});
