import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AddAppTemplateVersionInputSchema,
  AdminAppStacksDtoSchema,
  AdminAppStacksQuerySchema,
  AdminAppTemplateDetailDtoSchema,
  AdminAppTemplateListQuerySchema,
  AdminAppTemplateSummaryDtoSchema,
  AdminAppTemplateUsageDtoSchema,
  AdminAppTemplateVersionCreatedDtoSchema,
  AdminAppTemplateVersionDtoSchema,
  AppTemplateSourceSchema,
  AppTemplateValidationDtoSchema,
  ArchiveAppTemplateInputSchema,
  COMPOSE_IMPORT_REPORT_MAX,
  ComposeImportDtoSchema,
  ComposeImportNoteDtoSchema,
  CreateAppTemplateInputSchema,
  ImportComposeInputSchema,
  UpdateAppTemplateInputSchema,
  ValidateAppTemplateInputSchema,
} from "../src/app-templates/admin-dto.js";
import {
  AddAppStackDomainInputSchema,
  AppStackAcceptedEnvelopeSchema,
  AppStackActionInputSchema,
  AppStackComponentHealthDtoSchema,
  AppStackComponentLogsDtoSchema,
  AppStackDeploymentDtoSchema,
  AppStackDetailDtoSchema,
  AppStackDomainDtoSchema,
  AppStackListQuerySchema,
  AppStackLogsQuerySchema,
  AppStackPlanDiffDtoSchema,
  AppStackSecretStateDtoSchema,
  AppStackSummaryDtoSchema,
  CreateAppStackInputSchema,
  CustomerAppTemplateDtoSchema,
  CustomerAppTemplatesDtoSchema,
  DeleteAppStackInputSchema,
  DeployAppStackInputSchema,
  PlanAppStackInputSchema,
  RollbackAppStackInputSchema,
  SetAppStackSecretInputSchema,
  UpgradeAppStackInputSchema,
} from "../src/app-templates/stack-dto.js";
import { APP_SECRET_GENERATE_BOUNDS } from "../src/app-templates/limits.js";
import { APP_STACK_SECRET_MIN_LENGTH, AppStackSecretFileContentSchema } from "../src/app-templates/stack-ipc.js";
import { findForbiddenPublicDtoKeys, findPlaintextSecretKeys } from "../src/resources.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/app-stack-notes-demo/${name}`, import.meta.url), "utf8"));
const SPEC = fixture("spec.json") as { parameters: unknown[] };
const PREVIEW = fixture("preview.json");
const AT = "2026-11-22T10:00:00.000Z";
const HASH = "a".repeat(64);
const OP = `op_${"0".repeat(32)}`;
const ISSUE = { path: "services.app.image", line: 3, column: 5, code: "IMAGE_NOT_ALLOWLISTED", reason: "STACK_IMAGE_NOT_ALLOWED", message: "IMAGE_NOT_ALLOWLISTED: not allowed." };

const SUMMARY = {
  id: "atpl_demo", slug: "notes-demo", name: "Notes", category: "productivity", description: null, builtIn: false, enabled: true,
  archivedAt: null, state: "published", defaultVersionId: "atv_demo_1", defaultVersionNumber: 1, installations: 2, componentCount: 2,
  hasIngress: true, hasVolumes: true, updatedAt: AT,
};
const DETAIL = { ...SUMMARY, createdAt: AT, versions: [{ id: "atv_demo_1", versionNumber: 1, specHash: HASH, createdAt: AT, installations: 2 }] };
const CUSTOMER_SUMMARY = {
  id: "atpl_demo", name: "Notes", description: "Notes app", category: "productivity", versionId: "atv_demo_1", versionNumber: 1,
  componentCount: 2, cpuMilli: 1500, memoryBytes: "805306368", volumeCount: 1, hasIngress: true,
};
const STACK_SUMMARY = {
  id: "ast_demo", name: "My notes", status: "running", templateId: "atpl_demo", templateName: "Notes", templateVersionNumber: 1,
  installed: { revisionNumber: 1, templateVersionNumber: 1 }, componentCount: 2, unhealthyCount: 0, primaryHostname: "notes.example.com",
  updatedAt: AT,
};

const NOTE = { level: "changed", code: "IMAGE_PINNED", path: "services.app.image", message: "The image is pinned to the digest its registry gave." };

const SAMPLES: [string, z.ZodType, unknown][] = [
  ["validation", AppTemplateValidationDtoSchema, { valid: false, issues: [ISSUE], parameters: SPEC.parameters, preview: PREVIEW }],
  [
    "compose import",
    ComposeImportDtoSchema,
    { source: "x-hp-stack: {}\n", report: [NOTE], validation: { valid: true, issues: [], parameters: SPEC.parameters, preview: PREVIEW } },
  ],
  ["compose import refused", ComposeImportDtoSchema, { source: null, report: [{ ...NOTE, level: "refused", code: "IMAGE_UNRESOLVED" }], validation: null }],
  ["admin summary", AdminAppTemplateSummaryDtoSchema, SUMMARY],
  ["admin detail", AdminAppTemplateDetailDtoSchema, DETAIL],
  ["version created", AdminAppTemplateVersionCreatedDtoSchema, { template: DETAIL, versionId: "atv_demo_1", versionNumber: 1, created: true }],
  [
    "admin version",
    AdminAppTemplateVersionDtoSchema,
    {
      id: "atv_demo_1", templateId: "atpl_demo", versionNumber: 1, specHash: HASH, createdAt: AT, source: "x-hp-stack: {}\n", valid: true,
      issues: [], parameters: SPEC.parameters, preview: PREVIEW,
    },
  ],
  [
    "usage",
    AdminAppTemplateUsageDtoSchema,
    {
      templateId: "atpl_demo",
      stacks: [{ id: "ast_demo", name: "My notes", organizationId: "org_1", organizationName: "Acme", versionNumber: 1, status: "running" }],
      truncated: false,
    },
  ],
  [
    "admin stacks",
    AdminAppStacksDtoSchema,
    {
      stacks: [
        {
          id: "ast_demo",
          name: "My notes",
          organizationName: "Acme",
          templateId: "atpl_demo",
          templateName: "Notes",
          versionNumber: 1,
          status: "running",
          primaryHostname: null,
          olderSettings: true,
        },
      ],
      truncated: false,
    },
  ],
  ["customer catalogue", CustomerAppTemplatesDtoSchema, { templates: [CUSTOMER_SUMMARY], categories: ["productivity"] }],
  [
    "customer template",
    CustomerAppTemplateDtoSchema,
    {
      ...CUSTOMER_SUMMARY,
      parameters: SPEC.parameters,
      ingress: [{ componentKey: "app", port: 8080 }],
      components: [{ key: "app", cpuMilli: 1000, memoryBytes: "536870912" }],
    },
  ],
  [
    "accepted",
    AppStackAcceptedEnvelopeSchema,
    {
      data: { stackId: "ast_demo", operationId: OP, deploymentId: "adep_1", status: "queued" },
      links: { stack: "/v1/organizations/org_1/app-stacks/ast_demo", operation: `/v1/organizations/org_1/operations/${OP}` },
    },
  ],
  ["stack summary", AppStackSummaryDtoSchema, STACK_SUMMARY],
  [
    "stack detail",
    AppStackDetailDtoSchema,
    {
      ...STACK_SUMMARY, templateVersionId: "atv_demo_1", createdAt: AT, activeOperationId: OP, platformWork: "backups_cleanup", revisionNumber: 1,
      allowedActions: ["stack.stop", "stack.restart"], outcomeUnknown: false, olderSettings: false, isDatabase: false, readsAddress: false, can: { update: true, control: false },
      installed: null,
      components: [{ key: "app", health: "healthy", healthObservedAt: AT, dependsOn: ["cache"], ingress: true, cpuMilli: 1000, memoryBytes: "536870912" }],
      parameters: [{ key: "workers", label: "Workers", value: 2 }],
      secretParameters: [
        { key: "app_secret", label: "App secret", required: true, isSet: true, version: 1, setAt: AT },
        { key: "mail_key", label: "Mail key", required: false, isSet: true, version: 2, setAt: AT, forUpgradeVersion: 3 },
      ],
      volumes: [{ key: "data", status: "present", retentionPolicy: "retain" }],
      ingress: [{ componentKey: "app", port: 8080 }],
      pathTargets: [{ componentKey: "app", port: 8080 }],
      routesPending: false,
      cpuMilli: 1500, memoryBytes: "805306368",
      upgrade: { templateVersionId: "atv_demo_2", versionNumber: 2 },
      rollback: { revisionId: "astr_1", revisionNumber: 1, templateVersionNumber: 1 },
    },
  ],
  ["secret state", AppStackSecretStateDtoSchema, { key: "app_secret", isSet: true, version: 2, setAt: AT }],
  [
    "deployment",
    AppStackDeploymentDtoSchema,
    { id: "adep_1", operationId: OP, kind: "stack.deploy", revisionNumber: 1, status: "failed", problem: "STACK_IMAGE_NOT_ALLOWED", startedAt: AT, endedAt: AT },
  ],
  [
    "domain",
    AppStackDomainDtoSchema,
    {
      id: "asd_1", hostname: "notes.example.com", componentKey: "app", port: 8080, status: "active", certificateStatus: "active",
      certificateProblem: null, certificateExpiresAt: AT, checkedAt: AT, redirectToDomainId: null, compression: true,
      protection: { username: "team" }, pathRoutes: [{ pathPrefix: "/api", componentKey: "api", port: 3000, stripPrefix: true }],
      removing: false, isPrimary: true,
    },
  ],
  [
    "plan diff",
    AppStackPlanDiffDtoSchema,
    {
      planHash: HASH, fromRevisionId: "astr_1", fromVersionNumber: 1, toTemplateVersionId: "atv_demo_2", toVersionNumber: 2, newRevision: true,
      components: [{ key: "app", change: "updated", restart: true, newImageOnData: false }],
      volumes: [{ key: "data", change: "unchanged" }],
      parameters: [{ key: "app_secret", label: "Application secret", change: "updated" }],
      newSecrets: [{ key: "app_secret", label: "Application secret" }],
      ingress: [{ componentKey: "app", port: 8080, change: "unchanged" }],
      downtime: true, dataRisk: false,
    },
  ],
  ["logs", AppStackComponentLogsDtoSchema, { componentKey: "app", lines: [{ at: AT, stream: "stderr", text: "listening" }] }],
  ["health", AppStackComponentHealthDtoSchema, { componentKey: "app", health: "unknown", observedAt: AT, stale: true, source: "tcp" }],
];

// arch-api §5.3: every key of the §3/§4 response and input DTOs.
const KEYS = `valid issues parameters preview id slug name category description builtIn enabled archivedAt state defaultVersionId
defaultVersionNumber installations componentCount hasIngress hasVolumes updatedAt versionNumber specHash createdAt versions template
versionId created templateId source stacks organizationId organizationName status truncated cpuMilli memoryBytes volumeCount templates
categories ingress components key componentKey port hostname templateVersionId domains deploy revisionId planHash confirmName
destroyData parameterKey value limit cursor tail stackId operationId deploymentId links stack operation templateName
templateVersionNumber unhealthyCount primaryHostname activeOperationId platformWork allowedActions outcomeUnknown olderSettings isDatabase readsAddress revisionNumber health healthObservedAt dependsOn label
secretParameters required isSet version setAt forUpgradeVersion volumes retentionPolicy upgrade rollback kind problem startedAt endedAt certificateStatus
certificateProblem certificateExpiresAt checkedAt fromRevisionId fromVersionNumber toTemplateVersionId toVersionNumber newRevision
change restart newImageOnData downtime dataRisk lines at stream text observedAt stale removing isPrimary newSecrets secrets`.split(/\s+/);

describe("app API DTO keys pass the public-DTO and plaintext-secret guards", () => {
  it.each(SAMPLES)("%s: a full sample parses and has no forbidden key", (_name, schema, sample) => {
    const parsed = schema.parse(sample);
    expect(findForbiddenPublicDtoKeys(parsed)).toEqual([]);
    expect(findPlaintextSecretKeys(parsed)).toEqual([]);
  });

  it("a parameter row of a plan diff names the parameter in words: a row with no label does not parse (#108)", () => {
    const diff = SAMPLES.find(([name]) => name === "plan diff")![2] as { parameters: Record<string, unknown>[] };
    expect(AppStackPlanDiffDtoSchema.safeParse(diff).success).toBe(true);
    const bare = { ...diff, parameters: diff.parameters.map(({ label: _label, ...row }) => row) };
    expect(AppStackPlanDiffDtoSchema.safeParse(bare).success).toBe(false);
  });

  it("a component row of a plan diff says whether it keeps data and gets another image, a boolean: a row that does not say, or says it otherwise, does not parse (#214)", () => {
    const diff = SAMPLES.find(([name]) => name === "plan diff")![2] as { components: Record<string, unknown>[] };
    expect(AppStackPlanDiffDtoSchema.parse(diff).components[0]).toMatchObject({ newImageOnData: false });
    const marked = { ...diff, components: diff.components.map((row) => ({ ...row, newImageOnData: true })) };
    expect(AppStackPlanDiffDtoSchema.parse(marked).components[0]).toMatchObject({ newImageOnData: true });
    const bare = { ...diff, components: diff.components.map(({ newImageOnData: _gone, ...row }) => row) };
    expect(AppStackPlanDiffDtoSchema.safeParse(bare).success).toBe(false);
    for (const wrong of ["yes", 1, null]) {
      const row = { ...diff, components: diff.components.map((c) => ({ ...c, newImageOnData: wrong })) };
      expect(AppStackPlanDiffDtoSchema.safeParse(row).success, String(wrong)).toBe(false);
    }
  });

  it("a detail says whether the application is a database, a boolean: one that does not say, or says it otherwise, does not parse (#108)", () => {
    const detail = SAMPLES.find(([name]) => name === "stack detail")![2] as Record<string, unknown>;
    expect(AppStackDetailDtoSchema.parse(detail)).toMatchObject({ isDatabase: false });
    expect(AppStackDetailDtoSchema.parse({ ...detail, isDatabase: true })).toMatchObject({ isDatabase: true });
    const { isDatabase: _gone, ...bare } = detail;
    expect(AppStackDetailDtoSchema.safeParse(bare).success).toBe(false);
    expect(AppStackDetailDtoSchema.safeParse({ ...detail, isDatabase: "yes" }).success).toBe(false);
  });

  it("a detail says whether the template reads the application's own address, a boolean: one that does not say, or says it otherwise, does not parse (#46)", () => {
    const detail = SAMPLES.find(([name]) => name === "stack detail")![2] as Record<string, unknown>;
    expect(AppStackDetailDtoSchema.parse(detail)).toMatchObject({ readsAddress: false });
    expect(AppStackDetailDtoSchema.parse({ ...detail, readsAddress: true })).toMatchObject({ readsAddress: true });
    const { readsAddress: _gone, ...bare } = detail;
    expect(AppStackDetailDtoSchema.safeParse(bare).success).toBe(false);
    expect(AppStackDetailDtoSchema.safeParse({ ...detail, readsAddress: "yes" }).success).toBe(false);
  });

  it("a detail says what the caller may change, two booleans: one that does not say, or says it otherwise, does not parse (#217)", () => {
    const detail = SAMPLES.find(([name]) => name === "stack detail")![2] as Record<string, unknown>;
    expect(AppStackDetailDtoSchema.parse(detail)).toMatchObject({ can: { update: true, control: false } });
    expect(AppStackDetailDtoSchema.parse({ ...detail, can: { update: false, control: true } })).toMatchObject({ can: { update: false, control: true } });
    const { can: _gone, ...bare } = detail;
    expect(AppStackDetailDtoSchema.safeParse(bare).success).toBe(false);
    for (const can of [{ update: true }, { control: true }, { update: "yes", control: true }, { update: true, control: 1 }, null, true]) {
      expect(AppStackDetailDtoSchema.safeParse({ ...detail, can }).success, JSON.stringify(can)).toBe(false);
    }
  });

  it("a detail and a row of the administrator's list say whether a container has older settings, a boolean: one that does not say, or says it otherwise, does not parse (#172)", () => {
    const detail = SAMPLES.find(([name]) => name === "stack detail")![2] as Record<string, unknown>;
    expect(AppStackDetailDtoSchema.parse({ ...detail, olderSettings: true })).toMatchObject({ olderSettings: true });
    const { olderSettings: _gone, ...bare } = detail;
    expect(AppStackDetailDtoSchema.safeParse(bare).success).toBe(false);
    expect(AppStackDetailDtoSchema.safeParse({ ...detail, olderSettings: "yes" }).success).toBe(false);
    const list = SAMPLES.find(([name]) => name === "admin stacks")![2] as { stacks: Record<string, unknown>[] };
    expect(AdminAppStacksDtoSchema.parse(list).stacks[0]).toMatchObject({ olderSettings: true });
    const { olderSettings: _none, ...row } = list.stacks[0]!;
    expect(AdminAppStacksDtoSchema.safeParse({ ...list, stacks: [row] }).success).toBe(false);
    expect(AdminAppStacksDtoSchema.safeParse({ ...list, stacks: [{ ...row, olderSettings: 1 }] }).success).toBe(false);
  });

  it("accepts optional HA fields on stack detail without exposing forbidden keys", () => {
    const detail = SAMPLES.find(([name]) => name === "stack detail")![2] as Record<string, unknown>;
    const withHa = AppStackDetailDtoSchema.parse({
      ...detail,
      haTier: "active-active",
      desiredReplicas: 2,
      fencingEpoch: 3,
      nodePoolId: "pool_1",
    });
    expect(withHa).toMatchObject({
      haTier: "active-active",
      desiredReplicas: 2,
      fencingEpoch: 3,
      nodePoolId: "pool_1",
    });
    expect(findForbiddenPublicDtoKeys(withHa)).toEqual([]);
    expect(findPlaintextSecretKeys(withHa)).toEqual([]);
  });

  it("the §5.3 key list has no forbidden key", () => {
    const all = Object.fromEntries(KEYS.map((key) => [key, "x"]));
    expect(findForbiddenPublicDtoKeys(all)).toEqual([]);
    expect(findPlaintextSecretKeys(all)).toEqual([]);
  });
});

const INPUTS: [string, z.ZodType, Record<string, unknown>, boolean][] = [
  ["validate", ValidateAppTemplateInputSchema, { source: "x" }, true],
  ["import compose", ImportComposeInputSchema, { compose: "services: {}", name: "Notes", category: "productivity" }, true],
  ["create template", CreateAppTemplateInputSchema, { slug: "notes-demo", source: "x" }, true],
  ["add version", AddAppTemplateVersionInputSchema, { source: "x" }, true],
  ["update template", UpdateAppTemplateInputSchema, { enabled: false }, true],
  ["archive", ArchiveAppTemplateInputSchema, {}, false],
  ["admin list query", AdminAppTemplateListQuerySchema, { state: "draft" }, false],
  ["create stack", CreateAppStackInputSchema, { templateVersionId: "atv_demo_1", name: "My notes", deploy: true }, true],
  ["deploy", DeployAppStackInputSchema, {}, false],
  ["action", AppStackActionInputSchema, {}, false],
  ["plan", PlanAppStackInputSchema, {}, false],
  ["upgrade", UpgradeAppStackInputSchema, { templateVersionId: "atv_demo_2", planHash: HASH }, true],
  ["rollback", RollbackAppStackInputSchema, { revisionId: "astr_1", planHash: HASH }, true],
  ["delete", DeleteAppStackInputSchema, { confirmName: "My notes", destroyData: false }, true],
  ["secret", SetAppStackSecretInputSchema, { parameterKey: "app_secret", value: "v4lue6" }, true],
  ["add domain", AddAppStackDomainInputSchema, { hostname: "notes.example.com", componentKey: "app", port: 8080 }, true],
  ["stack list query", AppStackListQuerySchema, { limit: "10" }, false],
  ["logs query", AppStackLogsQuerySchema, { tail: "10" }, false],
];

describe("a new web address and compression (ADR-0037)", () => {
  const entry = { hostname: "notes.example.com", componentKey: "app", port: 8080 };

  it("takes true or false, and an entry without it parses to the same keys as before", () => {
    expect(AddAppStackDomainInputSchema.parse(entry)).toEqual(entry);
    for (const compression of [true, false]) expect(AddAppStackDomainInputSchema.parse({ ...entry, compression })).toEqual({ ...entry, compression });
    for (const compression of ["true", 1, null]) expect(AddAppStackDomainInputSchema.safeParse({ ...entry, compression }).success, String(compression)).toBe(false);
  });

  it("is taken per address when an application is created", () => {
    const made = CreateAppStackInputSchema.parse({
      templateVersionId: "atv_demo_1",
      name: "My notes",
      deploy: false,
      domains: [{ ...entry, compression: true }, { ...entry, hostname: "wiki.example.com" }],
    });
    expect(made.domains).toEqual([{ ...entry, compression: true }, { ...entry, hostname: "wiki.example.com" }]);
  });
});

describe("a new web address behind a password (#51)", () => {
  const entry = { hostname: "notes.example.com", componentKey: "app", port: 8080 };
  const protection = { username: "team", password: "twelve-chars-ok" };
  const parses = (input: unknown): boolean => AddAppStackDomainInputSchema.safeParse(input).success;

  it("takes a user name and a password, and an entry without them parses to the same keys as before", () => {
    expect(AddAppStackDomainInputSchema.parse({ ...entry, protection })).toEqual({ ...entry, protection });
    expect(AddAppStackDomainInputSchema.parse({ ...entry, compression: true, protection })).toEqual({ ...entry, compression: true, protection });
    expect(AddAppStackDomainInputSchema.parse(entry)).toEqual(entry);
  });

  it("holds the user name and the password to the rules of the routing form", () => {
    for (const bad of ["", "a:b", "-team", "x".repeat(33), "é", "a b"]) expect(parses({ ...entry, protection: { ...protection, username: bad } }), bad).toBe(false);
    // Twelve of one character is long enough but too easy to guess (#347).
    for (const bad of ["", "short-pass", "x".repeat(11), "x".repeat(12), "x".repeat(129), "pàssword-long-enough", "tab\tpassword-long"]) {
      expect(parses({ ...entry, protection: { ...protection, password: bad } }), bad).toBe(false);
    }
    for (const good of ["Kq7-mW2p-Zx9t", "Kq7-mW2p-Zx9t-".repeat(10).slice(0, 128), "with spaces and symbols !?"]) {
      expect(parses({ ...entry, protection: { ...protection, password: good } }), good).toBe(true);
    }
  });

  it("needs both, takes nothing else, and is not null", () => {
    expect(parses({ ...entry, protection: { username: "team" } })).toBe(false);
    expect(parses({ ...entry, protection: { password: protection.password } })).toBe(false);
    expect(parses({ ...entry, protection: { ...protection, passwordHash: "x" } })).toBe(false);
    expect(parses({ ...entry, protection: null })).toBe(false);
  });

  it("is not taken when an application is created: a password stays out of that body", () => {
    const made = CreateAppStackInputSchema.safeParse({
      templateVersionId: "atv_demo_1",
      name: "My notes",
      deploy: false,
      domains: [{ ...entry, protection }],
    });
    expect(made.success).toBe(false);
  });
});

describe("the actions a detail offers (issue #106)", () => {
  it("take the backup and the restore of the backups section, never work of the platform", () => {
    const offered = AppStackDetailDtoSchema.shape.allowedActions;
    expect(offered.safeParse(["stack.restart", "stack.backup", "stack.restore"]).success).toBe(true);
    expect(offered.safeParse(["stack.prune"]).success).toBe(false);
  });
});

describe("app API input schemas", () => {
  it.each(INPUTS)("%s: strict, and {} refused when a field is required", (_name, schema, valid, hasRequired) => {
    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(!hasRequired);
  });

  it("the template source is bounded by 65 536 UTF-8 bytes", () => {
    expect(AppTemplateSourceSchema.safeParse("a".repeat(65_536)).success).toBe(true);
    expect(AppTemplateSourceSchema.safeParse("a".repeat(65_537)).success).toBe(false);
    expect(AppTemplateSourceSchema.safeParse("é".repeat(32_768)).success).toBe(true);
    expect(AppTemplateSourceSchema.safeParse(`${"é".repeat(32_768)}a`).success).toBe(false);
    expect(AppTemplateSourceSchema.safeParse("").success).toBe(false);
  });

  it("a Compose file is bounded like a template source, and its name and category like a template's", () => {
    const parse = (input: unknown): boolean => ImportComposeInputSchema.safeParse(input).success;
    expect(parse({ compose: "a".repeat(65_536) })).toBe(true);
    expect(parse({ compose: "a".repeat(65_537) })).toBe(false);
    expect(parse({ compose: `${"é".repeat(32_768)}a` })).toBe(false);
    expect(parse({ compose: "" })).toBe(false);
    expect(parse({ compose: 1 })).toBe(false);
    expect(parse({ compose: "x", name: "n".repeat(81) })).toBe(false);
    expect(parse({ compose: "x", name: "a\u0000b" })).toBe(false);
    expect(parse({ compose: "x", category: "Not A Slug" })).toBe(false);
    expect(parse({ compose: "x", name: undefined })).toBe(true);
  });

  it("the overrides of an import are bounded, strict and carry a label of the rules of a label (#49)", () => {
    const parse = (parameters: unknown): boolean => ImportComposeInputSchema.safeParse({ compose: "x", parameters }).success;
    expect(parse([])).toBe(true);
    expect(parse([{ key: "smtp_host" }])).toBe(true);
    expect(parse([{ key: "smtp_host", label: "Mail server", filledBy: "customer" }])).toBe(true);
    expect(parse([{ key: "db_password", filledBy: "platform" }])).toBe(true);
    expect(parse(Array.from({ length: 32 }, (_v, n) => ({ key: `p${n}` })))).toBe(true);
    expect(parse(Array.from({ length: 33 }, (_v, n) => ({ key: `p${n}` })))).toBe(false);
    expect(parse([{ key: "a" }, { key: "a", label: "Again" }])).toBe(false);
    expect(parse([{}])).toBe(false);
    expect(parse([{ key: "Smtp-Host" }])).toBe(false);
    expect(parse([{ key: "hp_reserved" }])).toBe(false);
    expect(parse([{ key: "a", label: "" }])).toBe(false);
    expect(parse([{ key: "a", label: "l".repeat(81) }])).toBe(false);
    expect(parse([{ key: "a", label: "l".repeat(80) }])).toBe(true);
    expect(parse([{ key: "a", label: "two\nlines" }])).toBe(false);
    // The importer refuses a lone surrogate too: a label the API let through would fail the import with VALUE_INVALID.
    expect(parse([{ key: "a", label: "half \ud800" }])).toBe(false);
    expect(parse([{ key: "a", label: "\udc00" }])).toBe(false);
    expect(parse([{ key: "a", label: "Mail \u{1f4e7} server" }])).toBe(true);
    expect(parse([{ key: "a", filledBy: "nobody" }])).toBe(false);
    expect(parse([{ key: "a", generate: { kind: "password", length: 8 } }])).toBe(false);
    expect(parse({ key: "a" })).toBe(false);
    expect(parse(undefined)).toBe(true);
  });

  it("an import report holds at most 200 notes, each with a known level, a code in capitals and a bounded text", () => {
    const report = (count: number): unknown => ({ source: null, report: Array.from({ length: count }, () => NOTE), validation: null });
    expect(COMPOSE_IMPORT_REPORT_MAX).toBe(200);
    expect(ComposeImportDtoSchema.safeParse(report(200)).success).toBe(true);
    expect(ComposeImportDtoSchema.safeParse(report(201)).success).toBe(false);
    const note = (change: Record<string, unknown>): boolean => ComposeImportNoteDtoSchema.safeParse({ ...NOTE, ...change }).success;
    expect(note({})).toBe(true);
    expect(note({ path: "" })).toBe(true);
    expect(note({ level: "warning" })).toBe(false);
    expect(note({ code: "image_pinned" })).toBe(false);
    expect(note({ path: "p".repeat(513) })).toBe(false);
    expect(note({ message: "" })).toBe(false);
    expect(note({ message: "m".repeat(601) })).toBe(false);
    expect(note({ extra: 1 })).toBe(false);
  });

  it("a template update must change something", () => {
    expect(UpdateAppTemplateInputSchema.safeParse({}).success).toBe(false);
    expect(UpdateAppTemplateInputSchema.safeParse({ name: undefined }).success).toBe(false);
    expect(UpdateAppTemplateInputSchema.safeParse({ description: null }).success).toBe(true);
  });

  it("a template update may carry a slug, with the pattern of the create route", () => {
    expect(UpdateAppTemplateInputSchema.safeParse({ slug: "notes-demo" }).success).toBe(true);
    for (const slug of ["", "a", "Notes", "1notes", "notes_demo", `a${"b".repeat(48)}`, null, 7]) {
      expect(UpdateAppTemplateInputSchema.safeParse({ slug }).success, String(slug)).toBe(false);
      if (typeof slug === "string") expect(CreateAppTemplateInputSchema.safeParse({ slug, source: "x" }).success, slug).toBe(false);
    }
  });

  it("an upgrade carries each private value once, under the rule of the private values route", () => {
    const base = { templateVersionId: "atv_demo_2", planHash: HASH };
    const parse = (secrets: unknown): boolean => UpgradeAppStackInputSchema.safeParse({ ...base, secrets }).success;
    const v = "v4lue6";
    expect(parse([{ parameterKey: "mail_password", value: v }])).toBe(true);
    expect(parse([])).toBe(true);
    expect(parse([{ parameterKey: "mail_password", value: v }, { parameterKey: "mail_password", value: "w4lue6" }])).toBe(false);
    expect(parse([{ parameterKey: "mail_password", value: "" }])).toBe(false);
    expect(parse([{ parameterKey: "mail_password", value: "a\u0000bcdef" }])).toBe(false);
    expect(parse([{ parameterKey: "mail_password", value: "v".repeat(16_385) }])).toBe(false);
    expect(parse([{ parameterKey: "hp_reserved", value: v }])).toBe(false);
    expect(parse([{ parameterKey: "mail_password", value: v, version: 1 }])).toBe(false);
    expect(parse(Array.from({ length: 9 }, (_, i) => ({ parameterKey: `k${String(i)}`, value: v })))).toBe(false);
  });

  it("a plan previews a version or a revision, and a rollback takes no parameters", () => {
    const parameters = [{ key: "workers", value: 2 }];
    expect(PlanAppStackInputSchema.safeParse({ templateVersionId: "atv_demo_2", revisionId: "astr_1" }).success).toBe(false);
    expect(PlanAppStackInputSchema.safeParse({ revisionId: "astr_1", parameters }).success).toBe(false);
    expect(PlanAppStackInputSchema.safeParse({ templateVersionId: "atv_demo_2", parameters }).success).toBe(true);
    expect(PlanAppStackInputSchema.safeParse({ revisionId: "astr_1" }).success).toBe(true);
  });

  it("a stack create takes each hostname once, at most 8, normalised", () => {
    const base = { templateVersionId: "atv_demo_1", name: "My notes", deploy: false };
    const entry = (hostname: string) => ({ hostname, componentKey: "app", port: 8080 });
    expect(CreateAppStackInputSchema.safeParse({ ...base, domains: [entry("a.example.com"), entry("a.example.com")] }).success).toBe(false);
    expect(CreateAppStackInputSchema.safeParse({ ...base, domains: [entry("A.example.com"), entry("a.example.com")] }).success).toBe(false);
    const nine = Array.from({ length: 9 }, (_, i) => entry(`h${String(i)}.example.com`));
    expect(CreateAppStackInputSchema.safeParse({ ...base, domains: nine.slice(0, 8) }).success).toBe(true);
    expect(CreateAppStackInputSchema.safeParse({ ...base, domains: nine }).success).toBe(false);
    const parsed = CreateAppStackInputSchema.parse({ ...base, domains: [entry("Notes.Example.COM")] });
    expect(parsed.domains[0]?.hostname).toBe("notes.example.com");
    expect(parsed.parameters).toEqual([]);
  });

  it("the log tail is 1..500 written in decimal digits", () => {
    for (const tail of ["0", "501", "1e2", "", "-1", "1000"]) {
      expect(AppStackLogsQuerySchema.safeParse({ tail }).success, tail).toBe(false);
    }
    expect(AppStackLogsQuerySchema.parse({ tail: "500" })).toEqual({ tail: 500 });
    expect(AppStackLogsQuerySchema.parse({})).toEqual({});
  });

  it("the administrator's list asks for the older settings with true or false and takes no other word (#172)", () => {
    expect(AdminAppStacksQuerySchema.parse({})).toEqual({});
    for (const olderSettings of ["true", "false"]) expect(AdminAppStacksQuerySchema.parse({ olderSettings })).toEqual({ olderSettings });
    for (const olderSettings of ["1", "", "TRUE", "yes", "null"]) {
      expect(AdminAppStacksQuerySchema.safeParse({ olderSettings }).success, olderSettings).toBe(false);
    }
    // Other keys are not refused: the list has always ignored them.
    expect(AdminAppStacksQuerySchema.parse({ limit: "1", older: "true" })).toEqual({});
  });

  it("a secret value is at most 16 384 characters and never echoed by the refusal", () => {
    const ok = SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value: `Zq9${"x".repeat(16_381)}` });
    expect(ok.success).toBe(true);
    const value = `Zq9${"x".repeat(16_382)}`;
    const refused = SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value });
    expect(refused.success).toBe(false);
    expect(refused.error?.message).not.toContain("Zq9");
    expect(JSON.stringify(refused.error?.issues)).not.toContain("Zq9");
  });

  it("a secret value with a NUL character is refused, as the executor would", () => {
    const refused = SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value: "Zq9ab\u0000cd" });
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).not.toContain("Zq9");
  });

  it("a secret value refuses C0 controls but tab and line breaks, and unpaired surrogates, with the executor's rule", () => {
    const parse = (value: string) => SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value });
    for (let unit = 0; unit < 0x20; unit += 1) {
      expect(parse(`Zq9abc${String.fromCharCode(unit)}`).success, String(unit)).toBe([0x09, 0x0a, 0x0d].includes(unit));
    }
    for (const value of ["Zq9abc\ud800", "\udfffZq9abc", "Zq9abc\udc00\ud800"]) {
      const refused = parse(value);
      expect(refused.success).toBe(false);
      expect(JSON.stringify(refused.error?.issues)).not.toContain("Zq9");
    }
    expect(parse("line 1\r\nline 2\u007f\u0085 \u{1f511}").success).toBe(true);
    for (const content of ["Zq9abc\u0000", "Zq9abc\ud800"]) {
      expect(AppStackSecretFileContentSchema.safeParse({ parameterKey: "app_secret", version: 1, content }).success).toBe(false);
    }
  });

  it("a new secret value has at least six characters, the shortest the log reader masks; a stored shorter one still starts", () => {
    const parse = (value: string) => SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value });
    expect(APP_STACK_SECRET_MIN_LENGTH).toBe(6);
    expect(parse("Zq9abc").success).toBe(true);
    for (const value of ["Zq9ab", "Zq9", ""]) {
      const refused = parse(value);
      expect(refused.success, value).toBe(false);
      expect(refused.error?.issues[0]).toMatchObject({ path: ["value"], code: "too_small" });
      if (value !== "") expect(JSON.stringify(refused.error?.issues)).not.toContain(value);
    }
    // An upgrade is the other request that stores a new value: the same minimum, on that entry's value.
    const upgrade = (value: string) =>
      UpgradeAppStackInputSchema.safeParse({ templateVersionId: "atv_demo_2", planHash: HASH, secrets: [{ parameterKey: "app_secret", value }] });
    expect(upgrade("Zq9abc").success).toBe(true);
    for (const value of ["Zq9ab", "Zq9", ""]) {
      const refused = upgrade(value);
      expect(refused.success, value).toBe(false);
      expect(refused.error?.issues[0]).toMatchObject({ path: ["secrets", 0, "value"], code: "too_small" });
      if (value !== "") expect(JSON.stringify(refused.error?.issues)).not.toContain(value);
    }
    // The executor's schema of the values sent at a start is not held to it: a value stored before the minimum is read.
    expect(AppStackSecretFileContentSchema.safeParse({ parameterKey: "app_secret", version: 1, content: "Z" }).success).toBe(true);
    expect(SetAppStackSecretInputSchema.shape.value.maxLength).toBe(AppStackSecretFileContentSchema.shape.content.maxLength);
    // A generated value is never shorter either.
    for (const [kind, { min }] of Object.entries(APP_SECRET_GENERATE_BOUNDS)) expect(min, kind).toBeGreaterThanOrEqual(APP_STACK_SECRET_MIN_LENGTH);
  });

  it("a new secret value counts the characters a log line shows: hidden ones do not make it long enough (#229)", () => {
    // The log reader cleans each line before it masks, and refuses a read when a value's cleaned form is shorter than the
    // minimum: a new value of that kind would hide the component's logs for good.
    const hidden = ["\u202E".repeat(5) + "ab", "\u0085".repeat(6), "Zq9\u2066\u2067\u2068"];
    const set = (value: string) => SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value });
    const upgrade = (value: string) =>
      UpgradeAppStackInputSchema.safeParse({ templateVersionId: "atv_demo_2", planHash: HASH, secrets: [{ parameterKey: "app_secret", value }] });
    for (const value of hidden) {
      expect(value.length, "long enough as counted raw").toBeGreaterThanOrEqual(APP_STACK_SECRET_MIN_LENGTH);
      // The issue the API maps to `value_too_short`: the same one a value that is plainly short gets, at the same path.
      const refused = set(value);
      expect(refused.success, value).toBe(false);
      expect(refused.error?.issues).toHaveLength(1);
      expect(refused.error?.issues[0]).toMatchObject({ path: ["value"], code: "too_small" });
      expect(JSON.stringify(refused.error?.issues)).not.toContain(value);
      const refusedUpgrade = upgrade(value);
      expect(refusedUpgrade.success, value).toBe(false);
      expect(refusedUpgrade.error?.issues).toHaveLength(1);
      expect(refusedUpgrade.error?.issues[0]).toMatchObject({ path: ["secrets", 0, "value"], code: "too_small" });
    }
    // Six ordinary characters with a joiner inside, and a value whose line break stays in a cleaned line, are long enough.
    for (const value of ["Zq9ab\u200Dc", "Zq9\nabc", "\u202EZq9abc\u202C"]) {
      expect(set(value).success, value).toBe(true);
      expect(upgrade(value).success, value).toBe(true);
    }
    // A stored value is read as before: the executor's schema of the values sent at a start is not held to the rule.
    expect(AppStackSecretFileContentSchema.safeParse({ parameterKey: "app_secret", version: 1, content: hidden[0]! }).success).toBe(true);
    expect(SetAppStackSecretInputSchema.shape.value.maxLength).toBe(AppStackSecretFileContentSchema.shape.content.maxLength);
  });

  it("a secret value never carries the mark of a platform process: an image may put the file's content in its environment", () => {
    // ADR-0041: an entry script that reads X_FILE into X would give every process of the component a terminal's mark.
    const parse = (value: string) => SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value });
    for (const value of ["Zq9 HP_TERMINAL_SESSION=term_", "Zq9HP_TASK_RUN=srun_1", "APP_KEY=Zq9\nHP_TASK_RUN=srun_1\n"]) {
      const refused = parse(value);
      expect(refused.success, value).toBe(false);
      expect(JSON.stringify(refused.error?.issues)).not.toContain("Zq9");
      expect(AppStackSecretFileContentSchema.safeParse({ parameterKey: "app_secret", version: 1, content: value }).success, value).toBe(false);
    }
    // A configuration file pasted as a private value keeps its PHP and other HP_ lines.
    const dotenv = "APP_NAME=Zq9\nAPP_ENV=production\nPHP_CLI_SERVER_WORKERS=4\n";
    for (const value of [dotenv, "Zq9 SHP_X=1", "Zq9 HP_HOME=/x", "Zq9 HP_TERMINAL", "Zq9 HP_TASK\n", "Zq9 hp_x=1", "Zq9 HP_=", "p4ss=w0rd_HP"]) {
      expect(parse(value).success, value).toBe(true);
    }
  });

  it("template and stack names and descriptions refuse an unpaired surrogate, not a paired one", () => {
    for (const text of ["a\ud800", "\udc00a", "a\udc00\ud800b"]) {
      expect(UpdateAppTemplateInputSchema.safeParse({ name: text }).success, text).toBe(false);
      expect(UpdateAppTemplateInputSchema.safeParse({ description: text }).success, text).toBe(false);
      expect(CreateAppStackInputSchema.safeParse({ templateVersionId: "atv_demo_1", name: text, deploy: false }).success, text).toBe(false);
    }
    const paired = "Notes \u{1f4dd}";
    expect(UpdateAppTemplateInputSchema.safeParse({ name: paired, description: paired }).success).toBe(true);
    expect(CreateAppStackInputSchema.safeParse({ templateVersionId: "atv_demo_1", name: paired, deploy: false }).success).toBe(true);
  });
});

describe("contracts dist guard rules for the two DTO files", () => {
  const importsOf = (source: string): string[] =>
    [...source.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g)].map(
      (m) => (m[1] ?? m[2]) as string,
    );

  it.each(["admin-dto.ts", "stack-dto.ts"])("%s imports only zod and relative files, with no dynamic import or require", (file) => {
    const source = readFileSync(new URL(`../src/app-templates/${file}`, import.meta.url), "utf8");
    const specifiers = importsOf(source);
    expect(specifiers.length).toBeGreaterThan(1);
    expect(specifiers.filter((s) => s !== "zod" && !s.startsWith("./") && !s.startsWith("../"))).toEqual([]);
    expect(source).not.toContain("import(");
    expect(source).not.toContain("require(");
  });
});
