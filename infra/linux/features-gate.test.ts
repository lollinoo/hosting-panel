import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM script without type declarations
import { RELEASE_FEATURES } from "../release/build-release.mjs";

const COMMON = resolve(__dirname, "lib/common.sh");
const PW = "0123456789abcdef".repeat(4);
const M21 = "0021_manual_tls_certificates.sql";
const M22 = "0022_backup_targets_and_copies.sql";
const M24 = "0024_site_templates.sql";
const M25 = "0025_app_stacks.sql";
const M26 = "0026_app_routing_options.sql";
const M27 = "0027_app_stack_backups.sql";
const M28 = "0028_app_stack_links.sql";
const M29 = "0029_notifications.sql";
const M31 = "0031_app_stack_tasks.sql";
const M37 = "0037_app_stack_backup_schedule.sql";
const M40 = "0040_app_stack_backup_targets.sql";
const M42 = "0042_app_stack_primary_address.sql";
const M59 = "0059_customer_branding.sql";
const M60 = "0060_customer_branding_domains.sql";
const ALL = ["manual-tls", "backup-targets", "site-templates", "app-stacks", "app-format-v2", "app-routing-options", "app-stack-backups", "app-stack-links", "notifications", "app-tasks", "app-backup-schedule", "app-backup-targets", "app-health-exec", "app-address-values", "customer-branding", "branding-domains"];
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** PATH-stubbed psql: the migrations query answers `applied`, the predicates answer `inUse` by feature name. */
function run(opts: { applied?: string[]; inUse?: string[]; failOn?: string; url?: string }) {
  const d = mkdtempSync(join(tmpdir(), "hp-features-"));
  dirs.push(d);
  const bin = join(d, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "psql"),
    `#!/usr/bin/env bash
echo "$*" >> "$D/calls.log"; echo "\${PGPASSWORD-}" >> "$D/pgpw.log"
q="\${@: -1}"
[[ -z "\${FAIL_ON:-}" || "$q" != *"$FAIL_ON"* ]] || { echo 'boom' >&2; exit 2; }
if [[ "$q" == *schema_migrations* ]]; then printf '%s' "$APPLIED"; exit 0; fi
for f in $IN_USE; do [[ "$q" == *"'$f'"* ]] && echo "$f"; done
exit 0
`,
    { mode: 0o755 }
  );
  const env = join(d, "api.env");
  writeFileSync(env, `DATABASE_URL=${opts.url ?? `postgresql://hosting_panel:${PW}@127.0.0.1:5432/hosting_panel`}\n`);
  for (const f of ["calls.log", "pgpw.log"]) writeFileSync(join(d, f), "");
  const r = spawnSync("bash", ["-c", `source "${COMMON}"; set -euo pipefail; panel_features_in_use "${env}"`], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      D: d,
      APPLIED: (opts.applied ?? [M21, M22, M24, M25, M26, M27, M28, M29, M31, M37, M40, M42, M59, M60]).join("\n"),
      IN_USE: (opts.inUse ?? []).join(" "),
      FAIL_ON: opts.failOn ?? ""
    }
  });
  const file = (n: string) => readFileSync(join(d, n), "utf8");
  return { code: r.status, out: r.stdout, err: r.stderr, calls: file("calls.log"), pgpw: file("pgpw.log") };
}

describe("panel_features_in_use", () => {
  it("prints the in-use features; the password only in PGPASSWORD and ON_ERROR_STOP set", () => {
    const r = run({ inUse: ALL });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-stack-backups\napp-stack-links\nnotifications\napp-tasks\napp-backup-schedule\napp-backup-targets\napp-health-exec\napp-address-values\ncustomer-branding\nbranding-domains\n");
    expect(r.calls.split("\n").filter(Boolean)).toHaveLength(17);
    for (const c of r.calls.split("\n").filter(Boolean)) {
      expect(c).toMatch(/^-X -qtA -v ON_ERROR_STOP=1 -h 127\.0\.0\.1 -U hosting_panel -d hosting_panel -c /);
    }
    expect(r.calls + r.err).not.toContain(PW);
    expect(new Set(r.pgpw.split("\n").filter(Boolean))).toEqual(new Set([PW]));
  });

  it("prints only the features that are in use", () => {
    expect(run({ inUse: ["backup-targets"] }).out).toBe("backup-targets\n");
    expect(run({ inUse: ["site-templates"] }).out).toBe("site-templates\n");
    expect(run({ inUse: ["app-stacks"] }).out).toBe("app-stacks\n");
    expect(run({ inUse: ["app-format-v2"] }).out).toBe("app-format-v2\n");
    expect(run({ inUse: ["app-routing-options"] }).out).toBe("app-routing-options\n");
    // the names share a prefix: each predicate answers for its own name only ("app-stacks" is not read out of
    // 'app-stack-backups' or 'app-stack-links', nor the reverse)
    expect(run({ inUse: ["app-stack-backups"] }).out).toBe("app-stack-backups\n");
    expect(run({ inUse: ["app-stack-links"] }).out).toBe("app-stack-links\n");
    expect(run({ inUse: ["notifications"] }).out).toBe("notifications\n");
    expect(run({ inUse: ["app-tasks"] }).out).toBe("app-tasks\n");
    expect(run({ inUse: ["app-backup-schedule"] }).out).toBe("app-backup-schedule\n");
    // "app-backup-schedule" and "app-backup-targets" share a prefix, and "app-backup-targets" ends like "backup-targets"
    expect(run({ inUse: ["app-backup-targets"] }).out).toBe("app-backup-targets\n");
    expect(run({ inUse: ["app-health-exec"] }).out).toBe("app-health-exec\n");
    expect(run({ inUse: ["app-address-values"] }).out).toBe("app-address-values\n");
    expect(run({ applied: [M59], inUse: ALL }).out).toBe("customer-branding\n");
    expect(run({ failOn: "public.customer_branding where" }).code).not.toBe(0);
    expect(run({ applied: [M60], inUse: ALL }).out).toBe("branding-domains\n");
    expect(run({ applied: [M42] }).calls).not.toContain("public.customer_branding_domains");
    expect(run({ failOn: "public.customer_branding_domains" }).code).not.toBe(0);
    expect(run({ inUse: [] }).out).toBe("");
  });

  it("asks the predicates the lead pinned: manual domains, live non-legacy targets and archived ones that still hold a copy, sites off the built-in template version", () => {
    const { calls } = run({});
    expect(calls).toContain("domains where cert_mode = 'manual'");
    // A live destination counts; an archived one counts only while a site or panel copy on it can still be restored (#223).
    expect(calls).toContain(
      "from public.backup_targets t where not t.legacy_settings and (t.archived_at is null" +
        " or exists (select 1 from public.site_backup_copies c where c.target_id = t.id and c.status = 'succeeded')" +
        " or exists (select 1 from public.panel_backup_copies c where c.target_id = t.id and c.status = 'succeeded')",
    );
    expect(calls).toContain("sites where template_version_id is not null and template_version_id <> 'stv_wordpress_1'");
    expect(calls).toContain("app_stacks where deleted_at is null");
    // ADR-0037: a redirect, a password or a path counts; compression alone does not.
    expect(calls).toContain(
      "app_stack_domains where redirect_to_domain_id is not null or access_username is not null or path_routes <> '[]'::jsonb",
    );
    expect(calls).not.toContain("compression");
    // every backup counts, whatever its status and also when its application is gone (ADR-0038 K10)
    expect(calls).toContain("select 'app-stack-backups' where exists (select 1 from public.app_stack_backups)");
    expect(calls).toContain("select 'app-stack-links' where exists (select 1 from public.app_stack_links)");
    expect(calls).toContain("select 'notifications' where exists (select 1 from public.notification_channels)");
    // ADR-0042: a template version that declares at least one task.
    expect(calls).toContain(
      "app_template_versions where jsonb_typeof(compiled_schema -> 'tasks') = 'array' and jsonb_array_length(compiled_schema -> 'tasks') > 0",
    );
    // ADR-0038 K12: a switch that is on for an application that is not deleted, or any backup of the nightly kind.
    expect(calls).toContain(
      "select 'app-backup-schedule' where exists (select 1 from public.app_stack_backup_schedules z join public.app_stacks s on s.id = z.stack_id where z.enabled and s.deleted_at is null)" +
        " or exists (select 1 from public.app_stack_backups where kind = 'scheduled')",
    );
    // ADR-0038 K14: the destinations chosen for an application that is not deleted.
    expect(calls).toContain(
      "select 'app-backup-targets' where exists (select 1 from public.app_stack_backup_targets t join public.app_stacks s on s.id = t.stack_id where s.deleted_at is null)" +
        " or exists (select 1 from public.app_stack_backup_schedules z join public.app_stacks s on s.id = z.stack_id where z.last_skip = 'no_destination' and s.deleted_at is null)",
    );
    // ADR-0036 section 8.13: a template version with an environment value, in its stored spec, that reads the host or the URL
    // of the application.
    expect(calls).toContain(
      "select 'app-address-values' where exists (select 1 from public.app_template_versions v" +
        " cross join lateral jsonb_array_elements(case when jsonb_typeof(v.compiled_schema -> 'services') = 'array' then v.compiled_schema -> 'services' else '[]'::jsonb end) s(service)" +
        " cross join lateral jsonb_array_elements(case when jsonb_typeof(s.service -> 'environment') = 'array' then s.service -> 'environment' else '[]'::jsonb end) e(entry)" +
        " where jsonb_typeof(e.entry -> 'value') = 'string' and (strpos(e.entry ->> 'value', 'HP_APP_HOST') > 0 or strpos(e.entry ->> 'value', 'HP_APP_URL') > 0))",
    );
  });

  it("asks a health check by a command in two places: any template version, then the revisions of the stacks that are not deleted (ADR-0036 2.12)", () => {
    const { calls } = run({});
    const exec = (key: string, member: string) =>
      `${key} @> jsonb_build_object('${member}', jsonb_build_array(jsonb_build_object('healthcheck', jsonb_build_object('kind', 'exec'))))`;
    // a version holding one, whatever its use (as for the tasks: versions are never deleted)
    expect(calls).toContain(`select 'app-health-exec' where exists (select 1 from public.app_template_versions where ${exec("compiled_schema", "services")})`);
    // the plan of a revision of a stack that is not deleted
    expect(calls).toContain(
      `or exists (select 1 from public.app_stack_revisions r join public.app_stacks s on s.id = r.stack_id where s.deleted_at is null and ${exec("r.plan", "components")})`,
    );
    // one question for both, and nothing a shell would read
    const line = calls.split("\n").find((l) => l.includes("'app-health-exec'"));
    expect(line).toBeDefined();
    expect(line).not.toContain('"');
    expect(line).not.toMatch(/[$`]/);
  });

  it("counts the copies of applications on an archived destination only once their table is recorded (0027)", () => {
    const appCopies = "public.app_stack_backup_copies c where c.target_id = t.id and c.status = 'succeeded'";
    expect(run({ applied: [M21, M22, M24, M25, M26] }).calls).not.toContain("app_stack_backup_copies");
    expect(run({ applied: [M22] }).calls).not.toContain("app_stack_backup_copies");
    expect(run({ applied: [M22, M27] }).calls).toContain(appCopies);
    expect(run({}).calls).toContain(appCopies);
  });

  it("asks the extended application format of the stacks that are not deleted: their template version, then their revisions", () => {
    const { calls } = run({});
    expect(calls).toContain("select 'app-format-v2' where exists (select 1 from public.app_stacks s where s.deleted_at is null and (");
    expect(calls).toContain("public.app_template_versions v where v.id = s.template_version_id and v.spec_version >= 2");
    expect(calls).toContain("public.app_stack_revisions r where r.stack_id = s.id and r.plan->>'schemaVersion' <> '1'");
  });

  it("a migration that is not recorded means the feature is not asked and not in use", () => {
    const all = ALL;
    const r = run({ applied: [], inUse: all });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe("");
    expect(r.calls.split("\n").filter(Boolean)).toHaveLength(1);
    const only21 = run({ applied: [M21], inUse: all });
    expect(only21.out).toBe("manual-tls\n");
    expect(only21.calls.split("\n").filter(Boolean)).toHaveLength(2);
    const only24 = run({ applied: [M24], inUse: all });
    expect(only24.out).toBe("site-templates\n");
    expect(only24.calls.split("\n").filter(Boolean)).toHaveLength(2);
    const only25 = run({ applied: [M25], inUse: all });
    // Both application gates read tables of the same migration.
    expect(only25.out).toBe("app-stacks\napp-format-v2\napp-health-exec\n");
    expect(only25.calls.split("\n").filter(Boolean)).toHaveLength(4);
    const only26 = run({ applied: [M26], inUse: all });
    expect(only26.out).toBe("app-routing-options\n");
    expect(only26.calls.split("\n").filter(Boolean)).toHaveLength(2);
    const only27 = run({ applied: [M27], inUse: all });
    expect(only27.out).toBe("app-stack-backups\n");
    expect(only27.calls.split("\n").filter(Boolean)).toHaveLength(2);
    const only28 = run({ applied: [M28], inUse: all });
    expect(only28.out).toBe("app-stack-links\n");
    expect(only28.calls.split("\n").filter(Boolean)).toHaveLength(2);
    const only29 = run({ applied: [M29], inUse: all });
    expect(only29.out).toBe("notifications\n");
    expect(only29.calls.split("\n").filter(Boolean)).toHaveLength(2);
    const without25 = run({ applied: [M21, M22, M24], inUse: all });
    expect(without25.out).toBe("manual-tls\nbackup-targets\nsite-templates\n");
    // the checks by a command are read from tables of 0025: nothing is asked without it
    expect(without25.calls).not.toContain("app-health-exec");
    // The release before the routing options: its stacks are asked about, the options it never had are not.
    const before26 = run({ applied: [M21, M22, M24, M25], inUse: all });
    expect(before26.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-health-exec\n");
    expect(before26.calls).not.toContain("app_stack_domains");
    // a panel that never ran 0027 is not asked about a table it does not have
    const before27 = run({ applied: [M21, M22, M24, M25, M26], inUse: all });
    expect(before27.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-health-exec\n");
    expect(before27.calls).not.toContain("'app-stack-backups'");
    expect(before27.calls.split("\n").filter(Boolean)).toHaveLength(8);
    // A panel that never ran 0028 has no such table: the question is not asked at all.
    const before28 = run({ applied: [M21, M22, M24, M25, M26, M27], inUse: all, failOn: "public.app_stack_links" });
    expect(before28.code, before28.err).toBe(0);
    expect(before28.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-stack-backups\napp-health-exec\n");
    // A panel that never ran 0029 has no such table: the question is not asked at all.
    const before29 = run({ applied: [M21, M22, M24, M25, M26, M27, M28], inUse: all, failOn: "public.notification_channels" });
    expect(before29.code, before29.err).toBe(0);
    expect(before29.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-stack-backups\napp-stack-links\napp-health-exec\n");
    // The previous release's database has no 0031: tasks are neither asked nor in use.
    const before31 = run({ applied: [M21, M22, M24, M25, M26, M27, M28, M29], inUse: all });
    expect(before31.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-stack-backups\napp-stack-links\nnotifications\napp-health-exec\n");
    expect(before31.calls).not.toContain("'app-tasks'");
    expect(before31.calls.split("\n").filter(Boolean)).toHaveLength(11);
    const only31 = run({ applied: [M31], inUse: all });
    expect(only31.out).toBe("app-tasks\n");
    expect(only31.calls.split("\n").filter(Boolean)).toHaveLength(2);
    // The previous release's database has no 0036: the switch and the nightly kind are neither asked nor in use.
    const before36 = run({ applied: [M21, M22, M24, M25, M26, M27, M28, M29, M31], inUse: all });
    expect(before36.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-stack-backups\napp-stack-links\nnotifications\napp-tasks\napp-health-exec\n");
    expect(before36.calls).not.toContain("app_stack_backup_schedules");
    expect(before36.calls.split("\n").filter(Boolean)).toHaveLength(12);
    const only37 = run({ applied: [M37], inUse: all });
    expect(only37.out).toBe("app-backup-schedule\n");
    expect(only37.calls.split("\n").filter(Boolean)).toHaveLength(2);
    // The previous release's database has no 0040: the choice is neither asked nor in use.
    const before40 = run({ applied: [M21, M22, M24, M25, M26, M27, M28, M29, M31, M37], inUse: all, failOn: "app_stack_backup_targets t" });
    expect(before40.code, before40.err).toBe(0);
    expect(before40.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-stack-backups\napp-stack-links\nnotifications\napp-tasks\napp-backup-schedule\napp-health-exec\n");
    expect(before40.calls).not.toContain("'app-backup-targets'");
    expect(before40.calls.split("\n").filter(Boolean)).toHaveLength(13);
    const only40 = run({ applied: [M40], inUse: all });
    expect(only40.out).toBe("app-backup-targets\n");
    expect(only40.calls.split("\n").filter(Boolean)).toHaveLength(2);
    // The previous release's database has no 0042: the template versions are not asked about the address.
    const before42 = run({ applied: [M21, M22, M24, M25, M26, M27, M28, M29, M31, M37, M40], inUse: all, failOn: "e.entry ->> 'value'" });
    expect(before42.code, before42.err).toBe(0);
    expect(before42.out).toBe("manual-tls\nbackup-targets\nsite-templates\napp-stacks\napp-format-v2\napp-routing-options\napp-stack-backups\napp-stack-links\nnotifications\napp-tasks\napp-backup-schedule\napp-backup-targets\napp-health-exec\n");
    expect(before42.calls).not.toContain("'app-address-values'");
    expect(before42.calls.split("\n").filter(Boolean)).toHaveLength(14);
    const only42 = run({ applied: [M42], inUse: all });
    expect(only42.out).toBe("app-address-values\n");
    expect(only42.calls.split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("fails closed: a psql error or a URL that is not the local panel database is non-zero", () => {
    expect(run({ failOn: "schema_migrations" }).code).not.toBe(0);
    expect(run({ failOn: "cert_mode", inUse: ["manual-tls"] }).code).not.toBe(0);
    expect(run({ failOn: "backup_targets" }).code).not.toBe(0);
    expect(run({ failOn: "template_version_id", inUse: ["site-templates"] }).code).not.toBe(0);
    expect(run({ failOn: "app_stacks where", inUse: ["app-stacks"] }).code).not.toBe(0);
    expect(run({ failOn: "spec_version", inUse: ["app-format-v2"] }).code).not.toBe(0);
    expect(run({ failOn: "app_stack_domains where", inUse: ["app-routing-options"] }).code).not.toBe(0);
    expect(run({ failOn: "app_stack_backups", inUse: ["app-stack-backups"] }).code).not.toBe(0);
    expect(run({ failOn: "public.app_stack_links", inUse: ["app-stack-links"] }).code).not.toBe(0);
    expect(run({ failOn: "public.notification_channels", inUse: ["notifications"] }).code).not.toBe(0);
    expect(run({ failOn: "jsonb_array_length", inUse: ["app-tasks"] }).code).not.toBe(0);
    expect(run({ failOn: "z.enabled", inUse: ["app-backup-schedule"] }).code).not.toBe(0);
    expect(run({ failOn: "public.app_stack_backup_targets t", inUse: ["app-backup-targets"] }).code).not.toBe(0);
    // both questions of the health checks by a command travel in one query: either one failing refuses the downgrade
    expect(run({ failOn: "jsonb_build_object", inUse: ["app-health-exec"] }).code).not.toBe(0);
    expect(run({ failOn: "compiled_schema @>", inUse: ["app-health-exec"] }).code).not.toBe(0);
    expect(run({ failOn: "r.plan @>", inUse: ["app-health-exec"] }).code).not.toBe(0);
    expect(run({ failOn: "e.entry ->> 'value'", inUse: ["app-address-values"] }).code).not.toBe(0);
    const bad = run({ url: `postgresql://hosting_panel:${PW}@db.example.com:5432/hosting_panel` });
    expect(bad.code).not.toBe(0);
    expect(bad.calls).toBe("");
  });
});

// The query that panel_features_in_use sends for 'backup-targets', run on the real schema: the PATH stub above only
// answers by feature name, so it cannot tell which rows make the destination count. PGlite belongs to
// packages/database, which is the only place that resolves it.
describe("backup and customer branding predicates on the real schema", () => {
  interface Pg {
    exec(sql: string): Promise<unknown>;
    query(sql: string): Promise<{ rows: object[] }>;
    close(): Promise<void>;
  }
  const databaseDir = resolve(__dirname, "../../packages/database");
  let pg: Pg;
  let sent: string;
  let sentBeforeApps: string;

  /** The text of the -c argument of the one call that asks for 'backup-targets'. */
  const backupTargetsQuery = (applied: string[]) => {
    const line = run({ applied }).calls.split("\n").find((l) => l.includes("'backup-targets'"));
    if (line === undefined) throw new Error("panel_features_in_use no longer asks for backup-targets");
    return line.slice(line.indexOf(" -c ") + " -c ".length);
  };
  const holds = async (query = sent) => (await pg.query(query)).rows.length > 0;

  beforeAll(async () => {
    sent = backupTargetsQuery([M22, M27]);
    sentBeforeApps = backupTargetsQuery([M22]);
    const { PGlite } = createRequire(join(databaseDir, "package.json"))("@electric-sql/pglite") as { PGlite: new () => Pg };
    pg = new PGlite();
    const migrations = join(databaseDir, "migrations");
    for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
      await pg.exec(readFileSync(join(migrations, file), "utf8"));
    }
    // Only the destination and the copy rows matter here: the sites, operations and applications they hang on are not seeded.
    await pg.exec("SET session_replication_role = replica");
  }, 120_000);
  afterAll(async () => {
    await pg.close();
  });

  const LOCAL = (id: string, state: "live" | "archived") =>
    `INSERT INTO backup_targets (id, kind, name, local_root, enabled, archived_at)
       VALUES ('${id}', 'local', '${id}', '/var/lib/hosting-panel/local-repos/${id}', ${state === "live"}, ${state === "live" ? "NULL" : "now()"})`;
  const LEGACY = (id: string) =>
    `INSERT INTO backup_targets (id, kind, name, legacy_settings, s3_location_key) VALUES ('${id}', 's3', '${id}', TRUE, 'https://legacy.example/${id}')`;
  const COPY: Record<"site" | "panel" | "app", (target: string, status: string) => string> = {
    site: (target, status) => `INSERT INTO site_backup_copies (id, backup_id, target_id, status, snapshot_id)
       VALUES ('sc_${target}_${status}', 'sb_${target}_${status}', '${target}', '${status}', ${status === "succeeded" ? "'snap'" : "NULL"})`,
    panel: (target, status) => `INSERT INTO panel_backup_copies (id, operation_id, target_id, status, snapshot_id)
       VALUES ('pc_${target}_${status}', 'op_${target}_${status}', '${target}', '${status}', ${status === "succeeded" ? "'snap'" : "NULL"})`,
    app: (target, status) => `INSERT INTO app_stack_backup_copies (id, backup_id, target_id, status, snapshot_id)
       VALUES ('ac_${target}_${status}', 'ab_${target}_${status}', '${target}', '${status}', ${status === "succeeded" ? "'snap'" : "NULL"})`,
  };
  const reset = async () => {
    for (const table of ["site_backup_copies", "panel_backup_copies", "app_stack_backup_copies", "backup_targets"]) {
      await pg.exec(`DELETE FROM ${table}`);
    }
  };
  afterEach(reset);

  it("blocks downgrades for independent customer settings and names awaiting withdrawal", async () => {
    const calls = run({ applied: [M59, M60] }).calls;
    const predicate = (name: string) => calls.split("\n").find((line) => line.includes(`'${name}'`))!.split(" -c ")[1]!;
    const branding = predicate("customer-branding");
    const domains = predicate("branding-domains");
    await pg.exec("INSERT INTO customer_branding (organization_id, revision) VALUES ('org_a', 1)");
    expect(await holds(branding)).toBe(false);
    for (const setting of ["identity_delegated = true", "access_delegated = true", `published = '{"name":"Alpha"}'`, `approved = '{"name":"Approved"}'`, `owner_fields = '["name"]'`]) {
      await pg.exec(`BEGIN; UPDATE customer_branding SET ${setting}`);
      expect(await holds(branding), setting).toBe(true);
      await pg.exec("ROLLBACK");
    }
    expect(await holds(domains)).toBe(false);
    await pg.exec("INSERT INTO customer_branding_domains (organization_id, hostname, txt_value) VALUES ('org_a', 'portal.test', 'proof')");
    expect(await holds(domains)).toBe(true);
    await pg.exec("DELETE FROM customer_branding_domains; INSERT INTO retiring_branding_domains VALUES ('portal.test')");
    expect(await holds(domains)).toBe(true);
    await pg.exec("DELETE FROM retiring_branding_domains");
    expect(await holds(domains)).toBe(false);
  });

  it("asks nothing of a panel that has no destination but the legacy one", async () => {
    expect(await holds()).toBe(false);
    await pg.exec(LEGACY("t_legacy"));
    await pg.exec(COPY.site("t_legacy", "succeeded"));
    await pg.exec(COPY.panel("t_legacy", "succeeded"));
    expect(await holds()).toBe(false);
  });

  it("counts a live destination, with or without copies (as before)", async () => {
    await pg.exec(LOCAL("t_live", "live"));
    expect(await holds()).toBe(true);
    await pg.exec(COPY.site("t_live", "succeeded"));
    expect(await holds()).toBe(true);
  });

  it("counts an archived destination that holds a copy which can still be restored, whoever made it", async () => {
    for (const kind of ["site", "panel", "app"] as const) {
      await pg.exec(LOCAL("t_arch", "archived"));
      expect(await holds(), `${kind}: no copy yet`).toBe(false);
      await pg.exec(COPY[kind]("t_arch", "succeeded"));
      expect(await holds(), kind).toBe(true);
      await reset();
    }
  });

  it("does not count an archived destination whose copies are all gone, failed or not finished", async () => {
    await pg.exec(LOCAL("t_arch", "archived"));
    for (const status of ["missing", "failed", "running", "unknown"]) await pg.exec(COPY.site("t_arch", status));
    for (const status of ["missing", "failed", "running", "unknown"]) await pg.exec(COPY.panel("t_arch", status));
    for (const status of ["failed", "running"]) await pg.exec(COPY.app("t_arch", status));
    expect(await holds()).toBe(false);
  });

  it("counts the destination that holds the copy, not the others", async () => {
    await pg.exec(LOCAL("t_empty", "archived"));
    await pg.exec(LOCAL("t_full", "archived"));
    await pg.exec(COPY.site("t_empty", "failed"));
    expect(await holds()).toBe(false);
    await pg.exec(COPY.site("t_full", "succeeded"));
    expect(await holds()).toBe(true);
  });

  it("leaves the table of applications unnamed before 0027: the site and panel copies decide alone", async () => {
    await pg.exec(LOCAL("t_arch", "archived"));
    await pg.exec(COPY.app("t_arch", "succeeded"));
    expect(await holds(sentBeforeApps)).toBe(false);
    await pg.exec(COPY.panel("t_arch", "succeeded"));
    expect(await holds(sentBeforeApps)).toBe(true);
  });
});

// The query that panel_features_in_use sends for 'app-stack-links', run on the real schema (#277): the PATH stub above
// only answers by feature name, so it cannot tell which rows make the feature count. A release without databases
// refuses the plan of a database application whether or not a link exists (the image allowlist has no row for it).
describe("the app-stack-links predicate on the real schema (#277)", () => {
  interface Pg {
    exec(sql: string): Promise<unknown>;
    query(sql: string): Promise<{ rows: object[] }>;
    close(): Promise<void>;
  }
  const databaseDir = resolve(__dirname, "../../packages/database");
  let pg: Pg;
  let sent: string;

  /** The text of the -c argument of the calls that ask for 'app-stack-links': at most one line, whichever condition holds. */
  const linksQueries = () =>
    run({})
      .calls.split("\n")
      .filter((l) => l.includes("'app-stack-links'"))
      .map((line) => line.slice(line.indexOf(" -c ") + " -c ".length));
  const rows = async () => (await pg.query(sent)).rows.length;

  beforeAll(async () => {
    const queries = linksQueries();
    expect(queries).toHaveLength(1);
    sent = queries[0]!;
    const { PGlite } = createRequire(join(databaseDir, "package.json"))("@electric-sql/pglite") as { PGlite: new () => Pg };
    pg = new PGlite();
    const migrations = join(databaseDir, "migrations");
    for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
      await pg.exec(readFileSync(join(migrations, file), "utf8"));
    }
    // Only the template, the application and the link rows matter here: what they hang on is not seeded.
    await pg.exec("SET session_replication_role = replica");
  }, 120_000);
  afterAll(async () => {
    await pg.close();
  });

  const template = (category: string) =>
    pg.exec(`INSERT INTO app_templates (id, slug, name, category) VALUES ('atpl_${category}', '${category}', '${category}', '${category}');
      INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
        VALUES ('atv_${category}_1', 'atpl_${category}', 1, 'x', 1, '{}', repeat('a', 64))`);
  const stack = (id: string, category: string, deleted = false) =>
    pg.exec(`INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status, deleted_at)
      VALUES ('${id}', 'org_a', 'alloc_a', 'atpl_${category}', 'atv_${category}_1', '${id}', '${deleted ? "deleted" : "running"}', ${deleted ? "now()" : "NULL"})`);
  const link = (consumer: string, provider: string) =>
    pg.exec(`INSERT INTO app_stack_links (id, organization_id, consumer_stack_id, provider_stack_id)
      VALUES ('lnk_${consumer}', 'org_a', '${consumer}', '${provider}')`);
  afterEach(async () => {
    for (const table of ["app_stack_links", "app_stacks", "app_template_versions", "app_templates"]) await pg.exec(`DELETE FROM ${table}`);
  });

  it("asks nothing of a panel with no link and no database application", async () => {
    expect(await rows()).toBe(0);
    await template("web");
    await stack("stk_web", "web");
    expect(await rows()).toBe(0);
  });

  it("counts a database application that has no link", async () => {
    await template("database");
    await stack("stk_db", "database");
    expect(await rows()).toBe(1);
  });

  it("does not count a database application that is deleted", async () => {
    await template("database");
    await stack("stk_db", "database", true);
    expect(await rows()).toBe(0);
  });

  it("does not count an application of another category that has no link", async () => {
    for (const category of ["web", "content", "cache"]) {
      await template(category);
      await stack(`stk_${category}`, category);
    }
    expect(await rows()).toBe(0);
  });

  it("still counts a link, and answers with one line when both a link and a database are there", async () => {
    await template("web");
    await stack("stk_web", "web");
    await stack("stk_web_2", "web");
    await link("stk_web", "stk_web_2");
    expect(await rows()).toBe(1);
    await template("database");
    await stack("stk_db", "database");
    await link("stk_web_2", "stk_db");
    expect(await rows()).toBe(1);
  });

  it("is asked once, with no value written into the text", () => {
    expect(linksQueries()).toEqual([sent]);
    expect(sent).toContain("category = 'database'");
    expect(sent).not.toMatch(/[$`]/);
  });
});

describe("release_features", () => {
  const parse = (json: string) => {
    const r = spawnSync("bash", ["-c", `source "${COMMON}"; release_features`], { encoding: "utf8", input: json });
    return r.stdout;
  };
  it("reads the features line build-release.mjs writes", () => {
    const json = JSON.stringify({ version: "1.0.0", node: "26.13.1", features: RELEASE_FEATURES.join(" ") }, null, 2);
    expect(parse(`${json}\n`).trim()).toBe("manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications app-tasks app-backup-schedule app-backup-targets app-health-exec app-address-values customer-branding branding-domains");
  });
  it("is empty when the key is absent or empty", () => {
    expect(parse(`${JSON.stringify({ version: "1.0.0" }, null, 2)}\n`)).toBe("");
    expect(parse(`${JSON.stringify({ version: "1.0.0", features: "" }, null, 2)}\n`).trim()).toBe("");
  });
});
