import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ApprovedStackPlanSchema,
  appStackPlanHashInput,
  appStackPlanImageProblems,
  canonicalAppStackJson,
  toAppStackPreview,
  type AppImageAllowlistEntry,
  type AppTemplateIssue,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import { computeAppStackComponentHash, verifyAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { appTemplateUsesPlatformValues, compileAppStackPlan, previewAppTemplateSource, type AppStackCompileInput } from "../src/app-template-compile.js";
import { validateAppTemplateSource } from "../src/app-template-validation.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../contracts/test/fixtures/app-stack-notes-demo/${name}`, import.meta.url), "utf8");
const SOURCE = fixture("source.yaml");
const SPEC: unknown = JSON.parse(fixture("spec.json"));
const PLAN: unknown = JSON.parse(fixture("plan.json"));
const PREVIEW: unknown = JSON.parse(fixture("preview.json"));
const ALLOWLIST = JSON.parse(fixture("allowlist.json")) as AppImageAllowlistEntry[];
const options = { allowlist: ALLOWLIST };
const IDS = {
  stackId: "stk_0123456789abcdef0123456789abcdef",
  organizationId: "org_acme",
  hostAllocationId: "alloc_0123456789abcdef0123456789abcdef",
  templateVersionId: "atv_0123456789abcdef01234567",
  revisionId: "astr_0123456789abcdef0123456789abcdef",
};
const APP_DIGEST = `sha256:${"a".repeat(64)}`;
const CACHE_DIGEST = `sha256:${"b".repeat(64)}`;

const input = (change: Partial<AppStackCompileInput> = {}): AppStackCompileInput => ({
  source: SOURCE,
  parameters: [],
  secretVersions: new Map([["app_secret", 1]]),
  ids: IDS,
  platform: { applicationHost: null },
  ...change,
});
const planOf = (change?: Partial<AppStackCompileInput>): ApprovedStackPlan => {
  const result = compileAppStackPlan(input(change), options);
  if (!result.ok) throw new Error(`expected a plan, got ${JSON.stringify(result.issues)}`);
  return result.plan;
};
const issuesOf = (change?: Partial<AppStackCompileInput>): AppTemplateIssue[] => {
  const result = compileAppStackPlan(input(change), options);
  if (result.ok) throw new Error("expected the compile to be refused");
  return result.issues;
};
const summary = (issues: readonly AppTemplateIssue[]) => issues.map(({ path, code, reason }) => ({ path, code, reason }));
/** Replaces `from`, which must be present, so a stale edit cannot pass silently. */
const edit = (source: string, from: string, to: string): string => {
  if (!source.includes(from)) throw new Error(`not in the source: ${from}`);
  return source.replace(from, () => to);
};
const withParameters = (yaml: string, source = SOURCE): string => edit(source, "x-hp-parameters:\n", `x-hp-parameters:\n${yaml}`);
const stringParameter = (key: string, value: string): string =>
  `  - key: ${key}\n    label: ${key}\n    type: string\n    default: "${value}"\n    customer: true\n`;

/** Two services of 64 env values, each `${p}` 16 times: with a 256-character value the plan exceeds 262 144 bytes. */
const bigSource = (defaultValue: string): string => {
  const value = `"${"${p}".repeat(16)}"`;
  const environment = Array.from({ length: 64 }, (_, i) => `      - name: V${String(i).padStart(2, "0")}\n        value: ${value}\n`).join("");
  const service = (key: string) =>
    `  ${key}:\n    image: registry.example.invalid/demo/app@${APP_DIGEST}\n    environment:\n${environment}` +
    '    deploy:\n      resources:\n        limits:\n          cpus: "0.5"\n          memory: 256M\n';
  return (
    `x-hp-stack:\n  schemaVersion: 1\n  name: Big\n  category: test\nx-hp-parameters:\n${stringParameter("p", defaultValue)}` +
    `services:\n${service("one")}${service("two")}`
  );
};

/** The fixture with services, parameters, env entries and root keys in another order. */
const PERMUTED_SOURCE = `x-hp-ingress:
  - service: app
    port: 8080
    protocol: http
volumes:
  data: {}
services:
  cache:
    deploy:
      resources:
        limits:
          memory: 256M
          cpus: "0.5"
    expose:
      - 6379
    image: registry.example.invalid/demo/cache:4.5.6@${CACHE_DIGEST}
  app:
    deploy:
      resources:
        limits:
          memory: 512M
          cpus: "1.0"
    healthcheck:
      timeoutSeconds: 3
      intervalSeconds: 15
      port: 8080
      kind: tcp
    depends_on:
      - cache
    expose:
      - 8080
    volumes:
      - data:/app/data
    environment:
      - secret: app_secret
        name: APP_SECRET_FILE
      - value: cache
        name: CACHE_HOST
    command: ["serve", "--workers", "\${worker_count}"]
    image: registry.example.invalid/demo/app:1.2.3@${APP_DIGEST}
x-hp-parameters:
  - key: app_secret
    label: Application secret
    type: secret
    required: true
    customer: true
  - key: worker_count
    label: Worker count
    type: integer
    min: 1
    max: 4
    default: 2
    customer: true
x-hp-stack:
  description: Two components with private cache and HTTP ingress
  category: productivity
  name: Notes Demo
  schemaVersion: 1
`;

/** Three services whose inner lists are written in source order or reversed. */
const sortDemo = (reversed: boolean): string => {
  const order = (lines: string[]): string => (reversed ? [...lines].reverse() : lines).join("");
  const limits = '    deploy:\n      resources:\n        limits:\n          cpus: "0.5"\n          memory: 256M\n';
  const services = {
    web:
      `  web:\n    image: registry.example.invalid/demo/app@${APP_DIGEST}\n` +
      '    command: ["serve", "--mode", "${mode}"]\n' +
      `    environment:\n${order(["      - name: Z_LAST\n        value: z\n", '      - name: A_FIRST\n        value: "${mode}-a"\n', "      - name: TOKEN_FILE\n        secret: api_key\n"])}` +
      `    volumes:\n${order(["      - logs:/var/log/app\n", "      - data:/app/data:ro\n"])}` +
      `    expose:\n${order(["      - 9090\n", "      - 8080\n"])}` +
      `    depends_on:\n${order(["      - db\n", "      - cache\n"])}` +
      "    healthcheck:\n      kind: http\n      port: 8080\n      path: /health\n" +
      limits,
    db:
      `  db:\n    image: registry.example.invalid/demo/cache@${CACHE_DIGEST}\n` +
      "    volumes:\n      - data:/var/lib/db\n    expose:\n      - 5432\n    depends_on:\n      - cache\n" +
      limits,
    cache: `  cache:\n    image: registry.example.invalid/demo/cache@${CACHE_DIGEST}\n    expose:\n      - 6379\n${limits}`,
  };
  return (
    "x-hp-stack:\n  schemaVersion: 1\n  name: Sort Demo\n  category: test\n" +
    "x-hp-parameters:\n" +
    order([
      "  - key: mode\n    label: Mode\n    type: enum\n    options: [fast, slow]\n    default: fast\n    customer: true\n",
      "  - key: api_key\n    label: API key\n    type: secret\n    required: false\n    customer: true\n",
    ]) +
    `services:\n${order([services.web, services.db, services.cache])}` +
    `volumes:\n${order(["  logs: {}\n", "  data: {}\n"])}` +
    `x-hp-ingress:\n${order(["  - service: web\n    port: 9090\n    protocol: http\n", "  - service: web\n    port: 8080\n    protocol: http\n"])}`
  );
};

describe("compileAppStackPlan on the notes-demo fixture", () => {
  it("compiles to exactly plan.json, whose planHash verifies", () => {
    const result = compileAppStackPlan(input(), options);
    expect(result).toEqual({ ok: true, plan: PLAN, platformEnvironment: [] });
    if (!result.ok) return;
    expect(JSON.stringify(result.plan)).toBe(JSON.stringify(PLAN));
    expect(result.plan.planHash).toBe("6247134963c40efc9f135593adc6f42c5aa59391ec8889dada24d538726d0f33");
    expect(verifyAppStackPlanHash(result.plan)).toBe(true);
  });

  it("compiles for a UUID-form organisation and allocation with the same planHash", () => {
    const uuid = "3984baf6-928d-40dd-b388-bfac50b5e54f";
    const ids = { ...IDS, organizationId: `org_${uuid}`, hostAllocationId: `alloc_${uuid}` };
    const plan = planOf({ ids });
    expect(plan).toEqual({ ...(PLAN as ApprovedStackPlan), ...ids });
    expect(plan.planHash).toBe("6247134963c40efc9f135593adc6f42c5aa59391ec8889dada24d538726d0f33");
  });

  it("parses with ApprovedStackPlanSchema and passes the image check only with the fixture allowlist", () => {
    const plan = planOf();
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
    expect(appStackPlanImageProblems(plan, ALLOWLIST)).toEqual([]);
    expect(appStackPlanImageProblems(plan)).not.toEqual([]);
  });

  it("returns the validator's issues for a refused source", () => {
    const result = compileAppStackPlan(input());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((issue) => issue.code)).toContain("IMAGE_NOT_ALLOWLISTED");
  });

  it("does not mutate its inputs", () => {
    const parameters = Object.freeze([Object.freeze({ key: "worker_count", value: 3 })]);
    const ids = Object.freeze({ ...IDS });
    const secretVersions = new Map([["app_secret", 4]]);
    expect(planOf({ parameters, ids, secretVersions }).components[1]?.argv).toEqual(["serve", "--workers", "3"]);
    expect([...secretVersions]).toEqual([["app_secret", 4]]);
  });

  it("ignores secret versions of keys that are not secret parameters", () => {
    expect(planOf({ secretVersions: new Map([["app_secret", 1], ["worker_count", 7], ["old_key", 2]]) })).toEqual(PLAN);
  });
});

describe("determinism", () => {
  it("gives JSON-identical plans over 50 runs", () => {
    const first = JSON.stringify(planOf());
    for (let run = 0; run < 50; run += 1) expect(JSON.stringify(planOf())).toBe(first);
  });

  it("gives plan.json for the fixture written in another order", () => {
    expect(JSON.stringify(planOf({ source: PERMUTED_SOURCE }))).toBe(JSON.stringify(PLAN));
  });

  it("keeps the topological order and sorts every inner list whatever the source order", () => {
    const secretVersions = new Map([["api_key", 1]]);
    const plan = planOf({ source: sortDemo(false), secretVersions });
    expect(JSON.stringify(planOf({ source: sortDemo(true), secretVersions }))).toBe(JSON.stringify(plan));
    expect(plan.components.map((component) => component.key)).toEqual(["cache", "db", "web"]);
    const web = plan.components[2];
    expect(web?.environment).toEqual([
      { name: "A_FIRST", value: "fast-a" },
      { name: "Z_LAST", value: "z" },
    ]);
    expect(web?.secretFiles).toEqual([{ envName: "TOKEN_FILE", parameterKey: "api_key", version: 1 }]);
    expect(web?.expose).toEqual([8080, 9090]);
    expect(web?.dependsOn).toEqual(["cache", "db"]);
    expect(web?.volumes.map((mount) => mount.containerPath)).toEqual(["/app/data", "/var/log/app"]);
    expect(plan.volumes).toEqual([{ key: "data" }, { key: "logs" }]);
    expect(plan.ingress).toEqual([
      { componentKey: "web", port: 8080 },
      { componentKey: "web", port: 9090 },
    ]);
  });
});

describe("planHash: what goes in and what stays out (§4)", () => {
  const base = planOf().planHash;
  const changed: Array<[string, Partial<AppStackCompileInput>]> = [
    ["template version id", { ids: { ...IDS, templateVersionId: "atv_other" } }],
    ["image digest", { source: edit(SOURCE, APP_DIGEST, `sha256:${"c".repeat(64)}`) }],
    ["argv", { parameters: [{ key: "worker_count", value: 3 }] }],
    ["env value", { source: edit(SOURCE, "value: cache", "value: cache-two") }],
    ["secret version", { secretVersions: new Map([["app_secret", 2]]) }],
    ["resources", { source: edit(SOURCE, 'cpus: "1.0"', 'cpus: "2.0"') }],
    ["expose", { source: edit(SOURCE, "      - 6379\n", "      - 6379\n      - 6380\n") }],
    ["dependsOn", { source: edit(SOURCE, "    depends_on:\n      - cache\n", "") }],
    ["mounts", { source: edit(SOURCE, "data:/app/data", "data:/app/data:ro") }],
    ["health", { source: edit(SOURCE, "intervalSeconds: 15", "intervalSeconds: 20") }],
    ["volume set", { source: edit(edit(SOURCE, "  data: {}\n", "  data: {}\n  logs: {}\n"), "      - data:/app/data\n", "      - data:/app/data\n      - logs:/app/logs\n") }],
    ["ingress set", { source: edit(SOURCE, "x-hp-ingress:\n  - service: app\n    port: 8080\n    protocol: http\n", "") }],
  ];
  it.each(changed)("changes with the %s", (_, change) => {
    expect(planOf(change).planHash).not.toBe(base);
  });

  it.each(["stackId", "organizationId", "hostAllocationId", "revisionId"] as const)("does not change with %s", (id) => {
    const plan = planOf({ ids: { ...IDS, [id]: "other_id" } });
    expect(plan[id]).toBe("other_id");
    expect(plan.planHash).toBe(base);
  });
});

describe("customer values (§5)", () => {
  it.each([
    ["worker_count out of range", [{ key: "worker_count", value: 9 }], "parameters.worker_count", "PARAM_VALUE_OUT_OF_RANGE"],
    ["worker_count as a string", [{ key: "worker_count", value: "2" }], "parameters.worker_count", "PARAM_VALUE_INVALID_TYPE"],
    ["an inline secret value", [{ key: "app_secret", value: "x" }], "parameters.app_secret", "PARAM_VALUE_SECRET"],
  ])("refuses %s", (_, parameters, path, code) => {
    expect(summary(issuesOf({ parameters }))).toEqual([{ path, code, reason: "STACK_PARAMETER_INVALID" }]);
  });

  it("refuses a value for a customer:false parameter even when it equals the default", () => {
    const source = edit(SOURCE, "default: 2\n    customer: true", "default: 2\n    customer: false");
    expect(summary(issuesOf({ source, parameters: [{ key: "worker_count", value: 2 }] }))).toEqual([
      { path: "parameters.worker_count", code: "PARAM_VALUE_NOT_CUSTOMER", reason: "STACK_PARAMETER_INVALID" },
    ]);
  });
});

describe("an address in a value (issue #110)", () => {
  const withAddress = edit(withParameters(stringParameter("upstream", "cache")), "value: cache", 'value: "${upstream}"');
  const ADDRESSES = ["redis://cache:6379?client=me@host", "postgres://app@db:5432?x=a@b", "https://user@host:8443?to=ops@example.com", "http://host:80#x@y"];

  it.each(ADDRESSES)("a customer value %j, whose query holds an '@' and no credentials, lands whole in a plan the plan schema parses", (value) => {
    const plan = planOf({ source: withAddress, parameters: [{ key: "upstream", value }] });
    expect(plan.components[1]?.environment).toContainEqual({ name: "CACHE_HOST", value });
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
    expect(verifyAppStackPlanHash(plan)).toBe(true);
  });

  it.each(ADDRESSES)("a template that writes %j in a value compiles to a plan the plan schema parses", (value) => {
    const plan = planOf({ source: edit(SOURCE, "value: cache", `value: "${value}"`) });
    expect(plan.components[1]?.environment).toContainEqual({ name: "CACHE_HOST", value });
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
  });

  it.each(["ssh://git@host:repo?ref=a@b", "smtp://me@example.org:password@mail:587", "http://a@b:80@c", "redis://u:pa?ss@host"])(
    "refuses a customer value %j that holds credentials, whatever its user looks like",
    (value) => {
      const issues = issuesOf({ source: withAddress, parameters: [{ key: "upstream", value }] });
      expect(issues.map(({ path, reason }) => ({ path, reason }))).toEqual([{ path: "parameters.upstream", reason: "STACK_PARAMETER_INVALID" }]);
      expect(JSON.stringify(issues)).not.toContain("password@mail");
    },
  );

  it.each(["ssh://git@host:repo?ref=a@b", "smtp://me@example.org:password@mail:587"])("refuses a template that writes %j in a value", (value) => {
    const result = compileAppStackPlan(input({ source: edit(SOURCE, "value: cache", `value: "${value}"`) }), options);
    expect(result.ok).toBe(false);
  });
});

describe("secrets", () => {
  it("refuses a required secret without a version", () => {
    expect(summary(issuesOf({ secretVersions: new Map() }))).toEqual([
      { path: "parameters.app_secret", code: "SECRET_MISSING", reason: "STACK_SECRET_MISSING" },
    ]);
  });

  it("omits the env entries of an optional secret without a version", () => {
    const plan = planOf({ source: edit(SOURCE, "required: true", "required: false"), secretVersions: new Map() });
    expect(plan.components[1]?.secretFiles).toEqual([]);
    expect(plan.components[1]?.environment).toEqual([{ name: "CACHE_HOST", value: "cache" }]);
  });
});

describe("rendered values", () => {
  const argvSource = edit(withParameters(stringParameter("mode", "fast")), '"${worker_count}"]', '"${worker_count}", "${mode}"]');

  it("renders a whole placeholder argument and unescapes $$ in a literal one", () => {
    const source = edit(argvSource, '"serve"', '"cost-$$5"');
    expect(planOf({ source, parameters: [{ key: "mode", value: "slow" }] }).components[1]?.argv).toEqual(["cost-$5", "--workers", "2", "slow"]);
  });

  it.each(["", "-x", "--eval"])("refuses the argument %j (option injection)", (value) => {
    expect(summary(issuesOf({ source: argvSource, parameters: [{ key: "mode", value }] }))).toEqual([
      { path: "parameters.mode", code: "PARAM_VALUE_ARGV_UNSAFE", reason: "STACK_PARAMETER_INVALID" },
    ]);
  });

  it.each(["sh", "/bin/bash", " busybox"])("refuses the argument %j (a shell)", (value) => {
    expect(summary(issuesOf({ source: argvSource, parameters: [{ key: "mode", value }] }))).toEqual([
      { path: "parameters.mode", code: "PARAM_VALUE_ARGV_UNSAFE", reason: "STACK_PARAMETER_INVALID" },
    ]);
  });

  /** The fixture with its images on a public registry, so that a new source passes the registry rule. */
  const publicSource = (mode: string): string =>
    edit(withParameters(stringParameter("mode", mode)), '"${worker_count}"]', '"${worker_count}", "${mode}"]').replaceAll("registry.example.invalid/", "ghcr.io/");
  const publicOptions = {
    allowlist: ALLOWLIST.map((entry) => ({ ...entry, repository: entry.repository.replace("registry.example.invalid/", "ghcr.io/") })),
  };

  it("renders the customer value of a stored version that names a versioned shell, as before (issue #457)", () => {
    expect(planOf({ source: argvSource, parameters: [{ key: "mode", value: "bash5" }] }).components[1]?.argv).toEqual(["serve", "--workers", "2", "bash5"]);
  });

  // A whole item is never the program (the validator refuses a placeholder there), and only the program is read with the
  // wider name rule: a default that begins like a shell is a value, as in a stored version.
  it.each(["es", "es_ES", "env.js", "rc.local", "bash5", "nu", "shasum", "python3"])("renders the default %j of a source written now", (value) => {
    const result = previewAppTemplateSource(publicSource(value), { ...publicOptions, newVersion: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.preview.components[1]?.argv).toEqual(["serve", "--workers", "2", value]);
  });

  it.each(["sh", "/bin/bash", "busybox"])("still refuses the default %j of a source written now: a listed name", (value) => {
    const result = previewAppTemplateSource(publicSource(value), { ...publicOptions, newVersion: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(summary(result.errors)).toEqual([{ path: "parameters.mode", code: "PARAM_VALUE_ARGV_UNSAFE", reason: "STACK_PARAMETER_INVALID" }]);
  });

  // The program of a command (its first item) is never a parameter: the validator refuses a placeholder there in every
  // version, and the compiler validates the source again each time, so the name rule of a program has no customer value to
  // judge (issue #485). Only the items after it are filled from a value, and those keep the exact names.
  describe("a parameter as the program of a command (issue #485)", () => {
    const programSource = edit(withParameters(stringParameter("shell", "app-run")), '"serve"', '"${shell}"');
    const refused = [{ path: "services.app.command[0]", code: "ARGV_EXECUTABLE_PLACEHOLDER", reason: "STACK_TEMPLATE_INVALID" }];

    it.each<readonly [value: string, held: string | null]>([
      ["bash5", null],
      ["bash-5.2", null],
      ["pwsh", null],
      ["app-run", null],
      ["bash5", "bash5"],
      ["bash6", "bash5"],
    ])("refuses the value %j (held %j) before it is read: the program takes no placeholder", (value, held) => {
      const change = { source: programSource, parameters: [{ key: "shell", value }], ...(held === null ? {} : { held: [{ key: "shell", value: held }] }) };
      expect(summary(issuesOf(change))).toEqual(refused);
    });

    it("refuses the placeholder in the program with no value given, as a stored version is read", () => {
      expect(summary(issuesOf({ source: programSource }))).toEqual(refused);
      expect(summary(issuesOf({ source: programSource, held: [{ key: "shell", value: "app-run" }] }))).toEqual(refused);
    });

    it.each<readonly [value: string, held: string | null]>([
      ["es", null],
      ["env.js", null],
      ["bash5", null],
      ["env.js", "env.js"],
      ["es", "bash5"],
    ])("accepts the value %j (held %j) as an item after the program: only the exact names apply there", (value, held) => {
      const change = { source: argvSource, parameters: [{ key: "mode", value }], ...(held === null ? {} : { held: [{ key: "mode", value: held }] }) };
      expect(planOf(change).components[1]?.argv).toEqual(["serve", "--workers", "2", value]);
    });
  });

  it.each(["docker.sock", "169.254.169.254"])("refuses the enum option %j as a whole argument", (value) => {
    const source = edit(
      withParameters('  - key: target\n    label: Target\n    type: enum\n    options: ["local", "docker.sock", "169.254.169.254"]\n    default: local\n    customer: true\n'),
      '"${worker_count}"]',
      '"${worker_count}", "${target}"]',
    );
    expect(planOf({ source }).components[1]?.argv).toEqual(["serve", "--workers", "2", "local"]);
    expect(summary(issuesOf({ source, parameters: [{ key: "target", value }] }))).toEqual([
      { path: "parameters.target", code: "RENDERED_VALUE_FORBIDDEN", reason: "STACK_PARAMETER_INVALID" },
    ]);
  });

  it("refuses an integer argument that renders with a leading '-'", () => {
    const source = edit(SOURCE, "min: 1", "min: -5");
    expect(summary(issuesOf({ source, parameters: [{ key: "worker_count", value: -1 }] }))).toEqual([
      { path: "parameters.worker_count", code: "PARAM_VALUE_ARGV_UNSAFE", reason: "STACK_PARAMETER_INVALID" },
    ]);
  });

  it("refuses an env value that renders to forbidden content from two harmless values", () => {
    const source = edit(
      withParameters(stringParameter("left", "a") + stringParameter("right", "b")),
      "        value: cache\n",
      '        value: cache\n      - name: JOINED\n        value: "${left}${right}"\n',
    );
    const parameters = [
      { key: "left", value: "docker." },
      { key: "right", value: "sock" },
    ];
    expect(summary(issuesOf({ source, parameters }))).toEqual([
      { path: "parameters.left", code: "RENDERED_VALUE_FORBIDDEN", reason: "STACK_PARAMETER_INVALID" },
    ]);
  });

  // ADR-0041: the clean-up of a terminal finds its mark as text in an environment it reads without separators.
  const withEnv = (entries: string, ...parameters: string[]) =>
    edit(withParameters(parameters.join("")), "        value: cache\n", `        value: cache\n${entries}`);

  it("refuses a customer's text that would put the mark of a platform process in an environment value", () => {
    const source = withEnv('      - name: TITLE\n        value: "${title}"\n', stringParameter("title", "Notes"));
    expect(planOf({ source, parameters: [{ key: "title", value: "My notes" }] }).components[1]?.environment).toContainEqual({ name: "TITLE", value: "My notes" });
    for (const value of ["x HP_TERMINAL_SESSION=term_", "xHP_TASK_RUN=srun_1"]) {
      expect(summary(issuesOf({ source, parameters: [{ key: "title", value }] })), value).toEqual([
        { path: "parameters.title", code: "PARAM_VALUE_FORBIDDEN_CONTENT", reason: "STACK_PARAMETER_INVALID" },
      ]);
    }
    // Only the marks: ordinary text that holds HP_ or PHP_ lands whole.
    for (const value of ["Corso PHP_8", "-d PHP_INI_SCAN_DIR=/x", "SHP_X=1", "HP_HOME=/x", "hp_x=1", "the HP_ prefix", "HP_="]) {
      expect(planOf({ source, parameters: [{ key: "title", value }] }).components[1]?.environment, value).toContainEqual({ name: "TITLE", value });
    }
  });

  // Issue #456: a value given now is held to the shape of a key or a token; a value the application already stores is not
  // (it must still deploy, upgrade and restart, issue #135), and nor is the template's own default.
  describe("the shape of a key or a token in a customer's text", () => {
    const source = withEnv('      - name: TITLE\n        value: "${title}"\n', stringParameter("title", "Notes"));
    const KEY = `sk-${"a1".repeat(12)}`;

    it("refuses a value that is given", () => {
      expect(summary(issuesOf({ source, parameters: [{ key: "title", value: KEY }] }))).toEqual([
        { path: "parameters.title", code: "PARAM_VALUE_SECRET_LIKE", reason: "STACK_PARAMETER_INVALID" },
      ]);
    });

    it("compiles the value the application already stores, held as it is", () => {
      const parameters = [{ key: "title", value: KEY }];
      expect(planOf({ source, parameters, held: parameters }).components[1]?.environment).toContainEqual({ name: "TITLE", value: KEY });
    });

    it("refuses a value that is not the one stored, though a value of that key is stored", () => {
      const held = [{ key: "title", value: KEY }];
      expect(summary(issuesOf({ source, parameters: [{ key: "title", value: `${KEY}x` }], held }))).toEqual([
        { path: "parameters.title", code: "PARAM_VALUE_SECRET_LIKE", reason: "STACK_PARAMETER_INVALID" },
      ]);
    });
  });

  it("a mark made across two entries is a stated limit (ADR-0041 §4): it needs the template's own names", () => {
    // SERVER_NAME=fooHP_TERMINAL_ then SESSION=term_x reads as ...fooHP_TERMINAL_SESSION=term_x without separators.
    const source = withEnv(
      '      - name: SERVER_NAME\n        value: "${server}"\n      - name: SESSION\n        value: "${session}"\n',
      stringParameter("server", "web"),
      stringParameter("session", "short"),
    );
    const parameters = [
      { key: "server", value: "fooHP_TERMINAL_" },
      { key: "session", value: "term_x" },
    ];
    expect(planOf({ source, parameters }).components[1]?.environment).toContainEqual({ name: "SERVER_NAME", value: "fooHP_TERMINAL_" });
  });

  it("refuses an env value that renders to the mark of a platform process from two harmless values", () => {
    const source = withEnv('      - name: JOINED\n        value: "${left}${right}"\n', stringParameter("left", "a"), stringParameter("right", "b"));
    const parameters = [
      { key: "left", value: "a HP_TERMINAL" },
      { key: "right", value: "_SESSION=term_" },
    ];
    expect(summary(issuesOf({ source, parameters }))).toEqual([
      { path: "parameters.left", code: "RENDERED_VALUE_FORBIDDEN", reason: "STACK_PARAMETER_INVALID" },
    ]);
  });
});

describe("limits and ids", () => {
  it("refuses a plan over 262 144 bytes", () => {
    const source = bigSource("x");
    expect(planOf({ source }).components).toHaveLength(2);
    expect(summary(issuesOf({ source, parameters: [{ key: "p", value: "a".repeat(256) }] }))).toEqual([
      { path: "", code: "PLAN_TOO_LARGE", reason: "STACK_TEMPLATE_INVALID" },
    ]);
  });

  it.each([
    ["an upper-case stack id", { ids: { ...IDS, stackId: "STK_1" } }],
    ["an empty revision id", { ids: { ...IDS, revisionId: "" } }],
    ["a stack id with a hyphen", { ids: { ...IDS, stackId: "stk_3984baf6-928d" } }],
    ["a 65-character stack id", { ids: { ...IDS, stackId: `s${"a".repeat(64)}` } }],
    ["a revision id with a hyphen", { ids: { ...IDS, revisionId: "astr_a-b" } }],
    ["a 129-character organization id", { ids: { ...IDS, organizationId: `o${"a".repeat(128)}` } }],
    ["an allocation id with a dot", { ids: { ...IDS, hostAllocationId: "alloc.1" } }],
    ["a secret version 0", { secretVersions: new Map([["app_secret", 0]]) }],
    ["a fractional secret version", { secretVersions: new Map([["app_secret", 1.5]]) }],
    ["a secret version over 2^31-1", { secretVersions: new Map([["app_secret", 2_147_483_648]]) }],
  ])("reports SPEC_INTERNAL for %s", (_, change) => {
    expect(summary(issuesOf(change))).toEqual([{ path: "", code: "SPEC_INTERNAL", reason: "STACK_TEMPLATE_INVALID" }]);
  });
});

describe("component hashes", () => {
  it("rotating a secret version changes the hash of the component that mounts it and of no other", () => {
    const before = planOf();
    const after = planOf({ secretVersions: new Map([["app_secret", 2]]) });
    expect(computeAppStackComponentHash(after, "app")).not.toBe(computeAppStackComponentHash(before, "app"));
    expect(computeAppStackComponentHash(after, "cache")).toBe(computeAppStackComponentHash(before, "cache"));
  });
});

describe("A8 static: a secret marker never leaks", () => {
  const marker = randomBytes(20).toString("hex");

  it("is 40 characters and absent from the plan, the preview and the hash input", () => {
    expect(marker).toHaveLength(40);
    const plan = planOf();
    const preview = previewAppTemplateSource(SOURCE, options);
    for (const text of [JSON.stringify(plan), JSON.stringify(preview), canonicalAppStackJson(appStackPlanHashInput(plan))]) {
      expect(text).not.toContain(marker);
    }
  });

  it.each([
    ["an inline secret", [{ key: "app_secret", value: marker }]],
    ["a wrong type", [{ key: "worker_count", value: marker }]],
    ["an unknown parameter", [{ key: "api_token", value: marker }]],
  ])("is never echoed when given as %s", (_, parameters) => {
    expect(JSON.stringify(issuesOf({ parameters }))).not.toContain(marker);
  });

  it("is never echoed when written as a secret-like env literal", () => {
    const source = edit(SOURCE, "value: cache", `value: sk-${marker}`);
    const issues = issuesOf({ source });
    expect(issues.map((issue) => issue.code)).toEqual(["ENV_VALUE_SECRET_LIKE"]);
    expect(JSON.stringify(issues)).not.toContain(marker);
    expect(JSON.stringify(previewAppTemplateSource(source, options))).not.toContain(marker);
  });
});

describe("previewAppTemplateSource (A1)", () => {
  it("gives spec.json and preview.json for the fixture, equal to the preview of the compiled plan", () => {
    const result = previewAppTemplateSource(SOURCE, options);
    expect(result).toEqual({ ok: true, spec: SPEC, preview: PREVIEW });
    if (!result.ok) return;
    expect(JSON.stringify(result.preview)).toBe(JSON.stringify(PREVIEW));
    expect(result.preview).toEqual(toAppStackPreview(planOf()));
  });

  it("treats every secret as set and equals toAppStackPreview of the plan compiled with defaults", () => {
    const source = sortDemo(true);
    const result = previewAppTemplateSource(source, options);
    if (!result.ok) throw new Error("expected a preview");
    expect(result.preview).toEqual(toAppStackPreview(planOf({ source, secretVersions: new Map([["api_key", 9]]) })));
    expect(result.preview.components[2]?.secretFiles).toEqual([{ envName: "TOKEN_FILE", parameterKey: "api_key" }]);
  });

  it("refuses a template whose default renders an unsafe argument", () => {
    const source = edit(withParameters(stringParameter("mode", "-v")), '"${worker_count}"]', '"${worker_count}", "${mode}"]');
    const result = previewAppTemplateSource(source, options);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(summary(result.errors)).toEqual([{ path: "parameters.mode", code: "PARAM_VALUE_ARGV_UNSAFE", reason: "STACK_PARAMETER_INVALID" }]);
  });

  it("refuses a template whose plan with every default exceeds 262 144 bytes, as every install would", () => {
    const source = bigSource("a".repeat(256));
    const tooLarge = [{ path: "", code: "PLAN_TOO_LARGE", reason: "STACK_TEMPLATE_INVALID" }];
    const result = previewAppTemplateSource(source, options);
    expect(result.ok ? [] : summary(result.errors)).toEqual(tooLarge);
    expect(summary(issuesOf({ source }))).toEqual(tooLarge);
  });

  it("measures the preview with ids of the longest allowed length, foreign ids included", () => {
    const longest = { stackId: "s".repeat(64), organizationId: "o".repeat(128), hostAllocationId: "h".repeat(128), templateVersionId: "t".repeat(64), revisionId: "r".repeat(64) };
    const padded = (n: number) =>
      edit(bigSource("a".repeat(125)), `value: "${"${p}".repeat(16)}"`, `value: "${"a".repeat(n)}"`);
    const bytes = JSON.stringify(planOf({ source: padded(1), ids: longest })).length;
    const source = padded(262_144 + 2 - bytes);
    const tooLarge = [{ path: "", code: "PLAN_TOO_LARGE", reason: "STACK_TEMPLATE_INVALID" }];
    expect(summary(issuesOf({ source, ids: longest }))).toEqual(tooLarge);
    expect(planOf({ source, ids: { ...longest, organizationId: "o".repeat(64), hostAllocationId: "h".repeat(64) } }).components).toHaveLength(2);
    const result = previewAppTemplateSource(source, options);
    expect(result.ok ? [] : summary(result.errors)).toEqual(tooLarge);
  });

  it("reports SPEC_INTERNAL for a body the plan schema refuses", () => {
    const allowlist = ALLOWLIST.map((entry) => ({ ...entry, runAsUser: "root" }));
    const result = previewAppTemplateSource(SOURCE, { allowlist });
    expect(result.ok ? [] : summary(result.errors)).toEqual([{ path: "", code: "SPEC_INTERNAL", reason: "STACK_TEMPLATE_INVALID" }]);
  });

  it("returns the validator's errors for a refused source", () => {
    const result = previewAppTemplateSource(SOURCE);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((issue) => issue.code)).toContain("IMAGE_NOT_ALLOWLISTED");
  });
});

/** A v2 source of its own: `web` holds the application's address in four values (one of them with a secret), `worker` in none. */
const ADDRESS_SOURCE = `x-hp-stack:
  schemaVersion: 2
  name: Address Demo
  category: test
  description: A demo whose web component reads the application's own address.
x-hp-parameters:
  - key: hook_token
    label: Hook token
    type: secret
    required: false
    customer: true
  - key: greeting
    label: Greeting
    type: string
    default: "hello"
    customer: true
services:
  web:
    image: ghcr.io/example/web:1.0.0@${APP_DIGEST}
    environment:
      - name: ALLOWED_HOST
        value: "\${HP_APP_HOST}"
      - name: PUBLIC_URL
        value: "\${HP_APP_URL}"
      - name: CALLBACK
        value: "\${HP_APP_URL}/callback?hello=\${greeting}"
      - name: HOOK_URL
        value: "\${HP_APP_URL}/hook?token=\${hook_token}&host=\${HP_APP_HOST}"
      - name: PLAIN
        value: static
    expose:
      - 8080
    healthcheck:
      kind: tcp
      port: 8080
      intervalSeconds: 15
      timeoutSeconds: 3
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
  worker:
    image: ghcr.io/example/worker:1.0.0@${CACHE_DIGEST}
    environment:
      - name: GREETING
        value: "\${greeting}"
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
x-hp-ingress:
  - service: web
    port: 8080
    protocol: http
`;
/** The same source with the four values written out: no component reads the address. */
const NO_ADDRESS_SOURCE = ADDRESS_SOURCE.replaceAll(/"\$\{HP_APP_(HOST|URL)\}[^"]*"/g, '"fixed"');
const HOSTS: readonly (string | null)[] = [null, "app.example.com", "a".repeat(63) + "." + "b".repeat(63) + "." + "c".repeat(63) + "." + "d".repeat(61)];

describe("the application's own address in a plan (ADR-0036 §8.13)", () => {
  const compiled = (applicationHost: string | null, change: Partial<AppStackCompileInput> = {}) => {
    const result = compileAppStackPlan(input({ source: ADDRESS_SOURCE, secretVersions: new Map([["hook_token", 2]]), platform: { applicationHost }, ...change }));
    if (!result.ok) throw new Error(`expected a plan, got ${JSON.stringify(result.issues)}`);
    return result;
  };
  const envOf = (plan: ApprovedStackPlan, key: string) => plan.components.find((component) => component.key === key)?.environment;
  const hookOf = (plan: ApprovedStackPlan) => {
    const component = plan.components.find((candidate) => candidate.key === "web");
    return component !== undefined && "secretEnvironment" in component ? component.secretEnvironment : undefined;
  };

  it("gives the empty string to both values when the application has no address", () => {
    const { plan } = compiled(null);
    expect(envOf(plan, "web")).toEqual([
      { name: "ALLOWED_HOST", value: "" },
      { name: "CALLBACK", value: "/callback?hello=hello" },
      { name: "PLAIN", value: "static" },
      { name: "PUBLIC_URL", value: "" },
    ]);
    expect(hookOf(plan)).toEqual([{ name: "HOOK_URL", pieces: [{ literal: "/hook?token=" }, { parameterKey: "hook_token", version: 2 }, { literal: "&host=" }] }]);
  });

  it("gives the host as it is, and the address as 'https://' and the host, in a plain value and beside a secret", () => {
    const { plan } = compiled("app.example.com");
    expect(envOf(plan, "web")).toEqual([
      { name: "ALLOWED_HOST", value: "app.example.com" },
      { name: "CALLBACK", value: "https://app.example.com/callback?hello=hello" },
      { name: "PLAIN", value: "static" },
      { name: "PUBLIC_URL", value: "https://app.example.com" },
    ]);
    expect(hookOf(plan)).toEqual([
      { name: "HOOK_URL", pieces: [{ literal: "https://app.example.com/hook?token=" }, { parameterKey: "hook_token", version: 2 }, { literal: "&host=app.example.com" }] },
    ]);
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
    expect(verifyAppStackPlanHash(plan)).toBe(true);
  });

  it("lists, outside the plan, the values that hold an address: sorted, and not the plan's own content", () => {
    const { plan, platformEnvironment } = compiled("app.example.com");
    expect(platformEnvironment).toEqual([
      { componentKey: "web", envName: "ALLOWED_HOST" },
      { componentKey: "web", envName: "CALLBACK" },
      { componentKey: "web", envName: "HOOK_URL" },
      { componentKey: "web", envName: "PUBLIC_URL" },
    ]);
    expect(JSON.stringify(plan)).not.toContain("platformEnvironment");
    expect(compiled(null).platformEnvironment).toEqual(platformEnvironment);
  });

  it("leaves out of the list a value whose optional secret nobody set: it is not in the plan either", () => {
    const { plan, platformEnvironment } = compiled("app.example.com", { secretVersions: new Map() });
    expect(hookOf(plan)).toEqual([]);
    expect(platformEnvironment.map((entry) => entry.envName)).toEqual(["ALLOWED_HOST", "CALLBACK", "PUBLIC_URL"]);
  });

  it("changes the plan hash with the address, and the hash of the components that use it only", () => {
    const before = compiled("app.example.com").plan;
    const after = compiled("shop.example.org").plan;
    expect(after.planHash).not.toBe(before.planHash);
    const hashOf = (plan: ApprovedStackPlan, key: string) => computeAppStackComponentHash(plan, key);
    expect(hashOf(after, "web")).not.toBe(hashOf(before, "web"));
    expect(hashOf(after, "worker")).toBe(hashOf(before, "worker"));
    expect(compiled("app.example.com").plan.planHash).toBe(before.planHash);
    expect(compiled(null).plan.planHash).not.toBe(before.planHash);
  });

  it("gives, for any address, the plan of a template that holds none, byte for byte", () => {
    const first = JSON.stringify(compiled(null, { source: NO_ADDRESS_SOURCE }).plan);
    for (const applicationHost of HOSTS) expect(JSON.stringify(compiled(applicationHost, { source: NO_ADDRESS_SOURCE }).plan)).toBe(first);
    expect(compiled("app.example.com", { source: NO_ADDRESS_SOURCE }).platformEnvironment).toEqual([]);
  });

  it("gives the notes-demo plan, byte for byte, whatever the address", () => {
    for (const applicationHost of HOSTS) {
      const result = compileAppStackPlan(input({ platform: { applicationHost } }), options);
      expect(result).toEqual({ ok: true, plan: PLAN, platformEnvironment: [] });
      if (result.ok) expect(JSON.stringify(result.plan)).toBe(JSON.stringify(PLAN));
    }
  });

  it("reads the address only when a value uses it: a template that holds none compiles with an address that is no address", () => {
    for (const applicationHost of ["", "x".repeat(254)]) {
      expect(planOf({ platform: { applicationHost } })).toEqual(PLAN);
    }
  });

  it("refuses an address that is no address, when a value uses it, as a platform bug", () => {
    for (const applicationHost of ["", "x".repeat(254)]) {
      const result = compileAppStackPlan(input({ source: ADDRESS_SOURCE, platform: { applicationHost } }));
      expect(result.ok ? [] : summary(result.issues)).toEqual([{ path: "", code: "SPEC_INTERNAL", reason: "STACK_TEMPLATE_INVALID" }]);
    }
  });

  it("accepts the longest address", () => {
    const host = HOSTS[2] as string;
    expect(host).toHaveLength(253);
    const { plan } = compiled(host);
    expect(envOf(plan, "web")).toContainEqual({ name: "PUBLIC_URL", value: `https://${host}` });
  });

  it("measures the preview with the longest address, so a preview that fits means every install fits", () => {
    // 64 values of 15 addresses (3 915 characters at most) in two components: 500 kB with a 253-character host, 30 kB with a short one.
    const value = `"${"${HP_APP_URL}".repeat(15)}"`;
    const environment = Array.from({ length: 64 }, (_, i) => `      - name: V${String(i).padStart(2, "0")}\n        value: ${value}\n`).join("");
    const service = (key: string, digest: string) =>
      `  ${key}:\n    image: ghcr.io/example/${key}:1.0.0@${digest}\n    environment:\n${environment}` +
      '    deploy:\n      resources:\n        limits:\n          cpus: "0.5"\n          memory: 256M\n';
    const source =
      "x-hp-stack:\n  schemaVersion: 2\n  name: Wide\n  category: test\n" +
      `services:\n${service("one", APP_DIGEST)}${service("two", CACHE_DIGEST)}`;
    const tooLarge = [{ path: "", code: "PLAN_TOO_LARGE", reason: "STACK_TEMPLATE_INVALID" }];
    expect(compileAppStackPlan(input({ source, platform: { applicationHost: "a.test" } })).ok).toBe(true);
    const preview = previewAppTemplateSource(source);
    expect(preview.ok ? [] : summary(preview.errors)).toEqual(tooLarge);
    const longest = compileAppStackPlan(input({ source, platform: { applicationHost: HOSTS[2] ?? null } }));
    expect(longest.ok ? [] : summary(longest.issues)).toEqual(tooLarge);
  });

  it("tells a template that reads the address from one that does not, from its spec alone", () => {
    const specOf = (source: string, allowlist: AppImageAllowlistEntry[] = []) => {
      const checked = validateAppTemplateSource(source, { allowlist });
      if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
      return checked.spec;
    };
    expect(appTemplateUsesPlatformValues(specOf(ADDRESS_SOURCE))).toBe(true);
    expect(appTemplateUsesPlatformValues(specOf(NO_ADDRESS_SOURCE))).toBe(false);
    expect(appTemplateUsesPlatformValues(specOf(SOURCE, ALLOWLIST))).toBe(false);
    // One value of one component is enough, and a value that holds a secret as well counts as the plain one does.
    const onlyHook = ADDRESS_SOURCE.replace('value: "${HP_APP_HOST}"', 'value: "fixed"').replace('value: "${HP_APP_URL}"', 'value: "fixed"').replace(
      'value: "${HP_APP_URL}/callback?hello=${greeting}"',
      'value: "fixed"',
    );
    expect(appTemplateUsesPlatformValues(specOf(onlyHook))).toBe(true);
  });

  it("previews a template that holds the address, with a host of any length", () => {
    const result = previewAppTemplateSource(ADDRESS_SOURCE);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.preview.components.map((component) => component.key)).toEqual(["web", "worker"]);
  });
});
