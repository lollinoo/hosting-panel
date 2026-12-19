import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OPERATION_KINDS } from "@hosting-panel/contracts";

const root = resolve(__dirname, "../../..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const between = (text: string, from: string, to?: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = to === undefined ? -1 : text.indexOf(to, start + from.length);
  return text.slice(start, end < 0 ? undefined : end);
};

describe("application stack docs, HARNESS guards, and acceptance scripts", () => {
  it("HARNESS task guards and OpenAPI contract stay valid", () => {
    const harness = read("HARNESS.md");
    const rule = harness
      .split("\n")
      .find((line) => line.includes("`ADR-0042`") && line.includes("; guarded by `packages/policy-engine/test/app-template-tasks.test.ts`"));
    expect(rule, "the HARNESS rule on tasks").toBeDefined();
    const guards = [...rule!.matchAll(/`((?:packages|apps|infra)\/[^`]+)`/g)].map((m) => m[1]!);
    expect(guards).toHaveLength(7);
    for (const file of guards) expect(existsSync(join(root, file)), file).toBe(true);
    expect(guards).toEqual(
      expect.arrayContaining([
        "apps/docker-executor/test/app-stack-health-exec.test.ts",
        "apps/api/test/app-stack-health-commands.unit.test.ts",
      ]),
    );
    expect(harness).toContain("0031_app_stack_tasks.sql");
    expect(read("docs/api/openapi.yaml")).toContain("/v1/organizations/{orgId}/app-stacks/{stackId}/tasks/{taskKey}/runs:");
    expect(read("docs/user-guide/customer-guide.md")).toContain("### 4. Tasks");
  });

  it("HARNESS and new docs cover application stacks, routing options, and backups", () => {
    const harness = read("HARNESS.md");
    for (const s of ["ADR-0035", "0025_app_stacks.sql", "ADR-0037", "0026_app_routing_options.sql", "ADR-0038", "0027_app_stack_backups.sql"]) {
      expect(harness, s).toContain(s);
    }

    for (const tag of ["ADR-0037", "ADR-0038"]) {
      const rule = harness.split("\n").filter((l) => l.includes(`\`${tag}\`; guarded by`));
      expect(rule, tag).toHaveLength(1);
      const guards = [...rule[0]!.matchAll(/`((?:apps|packages|infra)\/[^`\s]+)`/g)].map((m) => m[1]!);
      expect(guards.length, tag).toBeGreaterThanOrEqual(4);
      for (const p of guards) expect(existsSync(join(root, p)), `HARNESS (${tag}): ${p}`).toBe(true);
    }

    const customerGuide = read("docs/user-guide/customer-guide.md");
    for (const s of ["Password protection", "Path routing rules", "Private database links", "Linked databases are backed up independently"]) {
      expect(customerGuide, s).toContain(s);
    }

    const backupsDoc = read("docs/operations/backups-and-recovery.md");
    for (const s of ["Application stack", "stopped", "safety backup"]) {
      expect(backupsDoc, s).toContain(s);
    }

    const troubleshootingDoc = read("docs/operations/troubleshooting.md");
    expect(troubleshootingDoc).toContain("stays published");

    expect(OPERATION_KINDS).toContain("stack.recreate_component");
    const table = between(read("packages/database/migrations/0001_phase1_docker_native.sql"), "CREATE TABLE IF NOT EXISTS operations (", ");");
    for (const column of ["kind", "status", "resource_id", "submitted_at"]) {
      expect(table, column).toMatch(new RegExp(`^\\s+${column} `, "m"));
    }
  });

  it("application-stack acceptance scripts are registered and machine-safe", () => {
    const steps: Record<string, string[]> = {
      "accept-app-stack-http-cache.mjs": [
        "preflight", "snapshot-before", "plan-compiles-from-seed", "refused-before-docker", "deploy-creates-exact-set",
        "container-hardening", "health-and-dns", "network-shape", "no-control-plane-reach", "no-cross-stack",
        "route-published-after-health", "route-change-no-proxy-recreate", "health-reports-unhealthy", "idempotent-reapply",
        "upgrade-changes-only-changed-component", "recovery-reads-only", "remove-leaves-no-orphans",
        "host-nft-metadata-drop-on-stack-net", "gate-clean", "nothing-left",
      ],
      "accept-app-stack-worker-storage.mjs": [
        "preflight", "snapshot-before", "plan-compiles-from-seed", "refused-before-docker", "deploy-creates-exact-set",
        "container-hardening", "worker-writes-storage", "network-shape", "idempotent-reapply", "data-survives-upgrade-and-rollback",
        "pull-failure-consistent", "network-failure-consistent", "health-timeout-consistent", "recovery-reads-only",
        "remove-keeps-volumes", "destroy-data-removes-volume", "host-nft-metadata-drop-on-stack-net", "gate-clean", "nothing-left",
      ],
      "accept-app-stack-wordpress.mjs": [
        "gate-self-test", "preflight", "snapshot-before", "plan-compiles-from-seed", "refused-before-docker",
        "deploy-creates-exact-set", "image-folder-uncovered-refused", "container-standard-profile",
        "secrets-reach-only-their-component", "network-shape", "no-control-plane-reach", "route-published-after-health", "first-setup-needs-the-password", "wordpress-installs",
        "protection-removed-after-setup", "logs-mask-environment-secrets",
        "data-survives-stop-and-start", "idempotent-reapply", "upgrade-keeps-data", "recreate-frees-layer", "recovery-reads-only",
        "remove-keeps-volumes", "destroy-data-removes-volume", "host-nft-metadata-drop-on-stack-net", "gate-clean", "nothing-left",
        "compose-imports-to-draft", "plan-compiles-from-draft", "registry-lookup-reads-only",
      ],
      "accept-app-stack-databases.mjs": [
        "gate-self-test", "preflight", "snapshot-before", "plans-compile-from-seeds", "applications-deploy",
        "mariadb-starts-hardened", "postgresql-starts-hardened", "valkey-starts-hardened", "data-survives-restart",
        "mariadb-earlier-version-upgrades", "valkey-earlier-version-upgrades", "postgresql-earlier-version-upgrades", "unlinked-application-cannot-reach", "link-reaches-by-alias", "link-idempotent", "two-applications-stay-apart",
        "link-follows-a-replaced-database", "client-application-deploys", "unlinked-client-cannot-login", "link-client", "login-from-application", "reboot-simulated", "client-detached",
        "application-removal-detaches-running-database",
        "stopped-database-survives-application-removal", "stale-attachment-repaired", "refuses-foreign-targets",
        "detach-removes-reachability", "remove-everything", "host-nft-metadata-drop-on-stack-net", "gate-clean", "nothing-left",
      ],
    };
    const harness = read("HARNESS.md");
    for (const [name, names] of Object.entries(steps)) {
      const file = `infra/linux/${name}`;
      const script = read(file);
      for (const s of [
        "DockerEngineSocketAdapter", "compileAppStackPlan", "APP_BUILT_IN_TEMPLATES", "hp_swarmtest_stk_", "swarmtest_",
        "HP_ACCEPT_ROOT_CASES",
      ]) expect(script, `${file} ${s}`).toContain(s);
      for (const step of names) expect(script, `${file} ${step}`).toContain(`"${step}"`);
      expect(script, file).not.toMatch(/shell:\s*true|(?<![.\w])exec\(|execSync|spawnSync/);
      expect(script, file).not.toMatch(/["'`]hp_(?:ingress_proxy|ingress_net|mariadb|phpmyadmin)["'`]/);
      expect(script, file).not.toMatch(/["'](?:prune|system|pull)["']/);
      expect(script, file).not.toMatch(/:latest\b/);
      expect(script, file).not.toMatch(/["']-p["']|["']--publish["']/);
      const anyHost = script.split("\n").filter((l) => l.includes("0.0.0.0"));
      if (!name.includes("http-cache") && !name.includes("wordpress")) expect(anyHost, file).toEqual([]);
      if (name.includes("databases")) {
        for (const s of ["body.Internal === true", 'body.Labels?.[ROLE_LABEL] === "app_internal"', 'return deny("image change")']) {
          expect(script, `${file} ${s}`).toContain(s);
        }
        expect(script, file).not.toContain("appStackEdgeNetworkName");
      }
      if (name.includes("wordpress")) {
        for (const s of ['deny("secret in the address")', 'deny("secret outside Env")']) expect(script, `${file} ${s}`).toContain(s);
      }
      for (const line of anyHost) expect(line, file).toContain("HostIp");
      expect([...script.matchAll(/\b(1[0-9]{4})\b/g)].map((m) => Number(m[1])).filter((p) => p >= 10000 && p < 16000), file).toEqual([]);
      expect(between(script, "function judge(", "\n}\n").trimEnd(), file).toMatch(/\n {2}return deny\("[^"]+"\);$/);
      expect(script, file).toMatch(/console\.log\(`RESULT \$\{/);
      expect(script, file).toMatch(/skipped \(not counted in n\/m\)/);
      expect(harness, name).toContain(name);
    }
  });

  it("the routing options check is registered and machine-safe", () => {
    const file = "infra/linux/accept-app-routing-options.mjs";
    const script = read(file);
    for (const s of [
      "TraefikIngressFileManager", "writeAppStackRoutes", "buildIngressProxyContainerPayload", "buildTraefikStaticYaml", "apr1Verifier",
      "APP_BUILT_IN_TEMPLATES", "hp_swarmtest_rt_", "swarmtest_",
    ]) expect(script, `${file} ${s}`).toContain(s);
    for (const step of ["preflight", "snapshot-before", "backends-up", "test-network-is-ours-only"]) expect(script, step).toContain(`step("${step}"`);
    for (const step of [
      "route-file", "addresses-serve", "compression", "password", "paths", "redirect", "change-without-restart", "proxy-log",
      "plain-http-only-redirects", "certificate-pending",
    ]) expect(script, step).toContain(`step(\`\${p}${step}\``);
    for (const step of ["foreign-containers-untouched", "nothing-left"]) expect(script, step).toContain(`"PASS ${step}"`);
    expect(script, file).not.toMatch(/shell:\s*true|(?<![.\w])exec\(|execSync|spawnSync/);
    expect(script, file).not.toMatch(/["'`]hp_(?:ingress_proxy|ingress_net|mariadb|phpmyadmin)["'`]/);
    expect(script, file).not.toMatch(/["'](?:prune|system|pull)["']/);
    expect(script, file).not.toMatch(/:latest\b/);
    const published = script.split("\n").filter((l) => /["']-p["']|["']--publish["']/.test(l));
    expect(published.map((l) => l.trim())).toEqual(['"-p", `${HOST}:${String(PORT.http)}:80`, "-p", `${HOST}:${String(PORT.https)}:443`,']);
    expect(script).toContain('const HOST = "127.0.0.1";');
    expect(script).not.toContain("0.0.0.0");
    expect(script, file).not.toMatch(/["']--label(?:=[^"']*)?["']/);
    expect([...script.matchAll(/\b(1[0-9]{4})\b/g)].map((m) => Number(m[1])).filter((p) => p >= 10000 && p < 16000), file).toEqual([]);
    expect(script, file).toMatch(/console\.log\(`RESULT \$\{/);
    expect(script, file).toMatch(/nothing was created \(this script never pulls\)/);
  });

  it("the application backups check is registered and machine-safe", () => {
    const file = "infra/linux/accept-app-stack-backups.mjs";
    const script = read(file);
    for (const s of ["DockerEngineSocketAdapter", "hp_swarmtest_", "swarmtest_"]) expect(script, `${file} ${s}`).toContain(s);
    for (const s of ["compileAppStackPlan", "APP_BUILT_IN_TEMPLATES"]) expect(script, `${file} ${s}`).not.toContain(s);
    const steps = [
      "preflight", "gate-self-test", "snapshot-before", "local-target-init", "deploy-and-seed", "application-reads-its-data",
      "refused-while-running", "stop-application", "refused-for-another-customer-or-a-missing-volume", "backup-copies-every-volume",
      "job-hardening", "repository-is-ciphertext-under-own-folder", "snapshot-holds-both-volumes", "same-job-id-answers-the-same-job",
      "damage-data", "restore-brings-data-back", "restore-job-hardening", "application-starts-and-reads-restored-data",
      "archive-prepares-while-the-application-runs", "archive-is-read-in-chunks-and-holds-every-file", "one-archive-an-application-and-a-discard-leaves-nothing",
      "forget-by-job-id-finds-nothing-where-no-snapshot-has-the-tag", "forget-removes-the-snapshot", "forget-on-missing-repository-is-done",
      "special-files-seeded", "special-files-backed-up", "snapshot-records-special-files", "special-files-damaged", "restore-special-controls", "special-limits-measured",
      "second-target-init", "backup-copies-to-both", "one-destination-fails", "restore-falls-back", "destination-is-back-with-its-marker",
      "s3-gate-rules", "s3-backup", "s3-bucket-is-ciphertext-under-own-folder", "s3-job-hardening", "s3-restore", "s3-stand-in-removed", "special-stack-removed",
      "no-secret-anywhere", "foreign-untouched", "gate-clean",
    ];
    for (const step of steps) expect(script, step).toContain(`step("${step}"`);
    expect(script, file).toContain('"--internal"');
    expect(script).toContain('"PASS nothing-left"');
    expect(script, file).not.toMatch(/shell:\s*true|(?<![.\w])exec\(|execSync|spawnSync/);
    expect(script, file).not.toMatch(/["'`]hp_(?:ingress_proxy|ingress_net|mariadb|phpmyadmin)["'`]/);
    expect(script, file).not.toMatch(/["'](?:prune|system|pull)["']/);
    expect(script, file).not.toMatch(/:latest\b/);
    expect(script, file).not.toMatch(/["']-p["']|["']--publish["']/);
    expect(script, file).not.toContain("0.0.0.0");
    expect(script, file).not.toMatch(/["']--label(?:=[^"']*)?["']/);
    expect([...script.matchAll(/\b(1[0-9]{4})\b/g)].map((m) => Number(m[1])).filter((p) => p >= 10000 && p < 16000), file).toEqual([]);
    expect(between(script, "function judge(", "\n}\n").trimEnd(), file).toMatch(/\n {2}return deny\("[^"]+"\);$/);
    expect(script, file).toMatch(/console\.log\(`RESULT \$\{/);
    expect(script, file).toMatch(/nothing was created \(this script never pulls\)/);
    expect(script, file).toMatch(/skipped \(not counted in n\/m\)/);
  });
});
