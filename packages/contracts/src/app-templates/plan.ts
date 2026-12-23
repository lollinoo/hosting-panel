import { z } from "zod";
import { AppVolumeSchema, appVolumeBackupProblem, type AppVolume } from "./volume-backups.js";
import { findForbiddenPublicDtoKeys, findPlaintextSecretKeys, findUnsafeDockerInputFields } from "../resources.js";
import { APP_STACK_PLAN_IMAGE_PATTERN } from "./images.js";
import {
  APP_STACK_COMPONENT_KEY_MAX,
  APP_STACK_HASH_PATTERN,
  APP_STACK_ID_PATTERN,
  APP_STACK_PLAN_MAX_BYTES,
  APP_STACK_DEFAULT_RUN_PROFILE,
  APP_STACK_PLAN_SCHEMA_VERSION,
  APP_STACK_PLAN_SCHEMA_VERSION_2,
  APP_STACK_RUN_AS_USER_PATTERN,
  APP_STACK_RUN_PROFILES,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_TEMPLATE_LIMITS,
  type AppStackRunProfile,
  AppStackEnvNameSchema,
  AppStackKeySchema,
  AppStackPortSchema,
  AppStackResourcesSchema,
  AppStackVolumeMountSchema,
  AppTemplateParameterKeySchema,
} from "./limits.js";
import { AppForeignIdSchema } from "./stack-ids.js";
import {
  AppStackHealthcheckSchema,
  AppStackHealthcheckV2Schema,
  appStackArgvExecutableProblem,
  appStackArgvItemProblem,
  appStackContainerPathProblem,
  appStackEnvValueNameProblem,
  appStackSecretEnvNameProblem,
  appStackSecretEnvironmentNameProblem,
  appStackStoredTextProblem,
} from "./text.js";

const AppStackIdSchema = z.string().regex(APP_STACK_ID_PATTERN);

export const AppStackPlanEnvEntrySchema = z
  .object({ name: AppStackEnvNameSchema, value: z.string().max(APP_TEMPLATE_LIMITS.envValueLength) })
  .strict();
export const AppStackPlanSecretFileSchema = z
  .object({
    envName: AppStackEnvNameSchema,
    /** = app_stack_secrets.parameter_key */
    parameterKey: AppTemplateParameterKeySchema,
    /** = app_stack_secrets.version */
    version: z.number().int().min(1).max(APP_TEMPLATE_LIMITS.secretVersionMax),
  })
  .strict();

export const AppStackPlanComponentSchema = z
  .object({
    key: AppStackKeySchema.max(APP_STACK_COMPONENT_KEY_MAX),
    image: z.string().regex(APP_STACK_PLAN_IMAGE_PATTERN),
    runAsUser: z.string().regex(APP_STACK_RUN_AS_USER_PATTERN).nullable(),
    /** Docker Cmd; null = the image CMD; Entrypoint is never set. */
    argv: z.array(z.string().min(1).max(APP_TEMPLATE_LIMITS.argvItemLength)).min(1).max(APP_TEMPLATE_LIMITS.argvItems).nullable(),
    environment: z.array(AppStackPlanEnvEntrySchema).max(APP_TEMPLATE_LIMITS.environment),
    /** One parameter may feed several env names. */
    secretFiles: z.array(AppStackPlanSecretFileSchema).max(APP_TEMPLATE_LIMITS.environment),
    resources: AppStackResourcesSchema,
    expose: z.array(AppStackPortSchema).max(APP_TEMPLATE_LIMITS.expose),
    dependsOn: z.array(AppStackKeySchema).max(APP_TEMPLATE_LIMITS.dependsOn),
    volumes: z.array(AppStackVolumeMountSchema).max(APP_TEMPLATE_LIMITS.mountsPerService),
    healthcheck: AppStackHealthcheckSchema.nullable(),
  })
  .strict();

const SecretVersion = z.number().int().min(1).max(APP_TEMPLATE_LIMITS.secretVersionMax);
const SecretEnvLiteralPiece = z.object({ literal: z.string().min(1).max(APP_TEMPLATE_LIMITS.envValueLength) }).strict();
/** One piece of an environment secret (v2): template text, or the stored value of a stack secret at a pinned version. */
export const AppStackPlanSecretEnvPieceSchema = z.union([
  SecretEnvLiteralPiece,
  z.object({ parameterKey: AppTemplateParameterKeySchema, version: SecretVersion }).strict(),
]);
/** A variable whose value only the executor assembles, at container creation. The plan carries no secret value. */
export const AppStackPlanSecretEnvEntrySchema = z
  .object({ name: AppStackEnvNameSchema, pieces: z.array(AppStackPlanSecretEnvPieceSchema).min(1).max(APP_STACK_SECRET_ENV_LIMITS.pieces) })
  .strict();
export type AppStackPlanSecretEnvEntry = z.infer<typeof AppStackPlanSecretEnvEntrySchema>;

/**
 * A component of a version 2 plan: the v1 component, the name of its run profile and its environment secrets. Its
 * health check may also be by a command (ADR-0036 section 2.12), which the plan holds as a kind and a timing only.
 */
export const AppStackPlanComponentV2Schema = AppStackPlanComponentSchema.extend({
  healthcheck: AppStackHealthcheckV2Schema.nullable(),
  profile: z.enum(APP_STACK_RUN_PROFILES),
  secretEnvironment: z.array(AppStackPlanSecretEnvEntrySchema).max(APP_TEMPLATE_LIMITS.environment),
}).strict();
export type AppStackPlanComponentV1 = z.infer<typeof AppStackPlanComponentSchema>;
export type AppStackPlanComponentV2 = z.infer<typeof AppStackPlanComponentV2Schema>;
export type AppStackPlanComponent = AppStackPlanComponentV1 | AppStackPlanComponentV2;

/** "strict" for every component of a version 1 plan. */
export function appStackComponentProfile(component: AppStackPlanComponent): AppStackRunProfile {
  return "profile" in component ? component.profile : APP_STACK_DEFAULT_RUN_PROFILE;
}

/** [] for every component of a version 1 plan. */
export function appStackComponentSecretEnvironment(component: AppStackPlanComponent): readonly AppStackPlanSecretEnvEntry[] {
  return "secretEnvironment" in component ? component.secretEnvironment : [];
}

export interface AppStackSecretRef {
  readonly parameterKey: string;
  readonly version: number;
}

function distinctSecretRefs(refs: readonly AppStackSecretRef[]): AppStackSecretRef[] {
  const seen = new Set<string>();
  return refs
    .filter(({ parameterKey, version }) => {
      const id = `${parameterKey}:${String(version)}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => (a.parameterKey < b.parameterKey ? -1 : a.parameterKey > b.parameterKey ? 1 : a.version - b.version));
}

/** Every (parameterKey, version) the component needs to run, as a file or in its environment: distinct, by key. */
export function appStackComponentSecretRefs(component: AppStackPlanComponent): AppStackSecretRef[] {
  return distinctSecretRefs([
    ...component.secretFiles.map(({ parameterKey, version }) => ({ parameterKey, version })),
    ...appStackComponentEnvironmentSecretRefs(component),
  ]);
}

/** Only the references of the component's environment secrets: what the executor needs at creation. */
export function appStackComponentEnvironmentSecretRefs(component: AppStackPlanComponent): AppStackSecretRef[] {
  return distinctSecretRefs(
    appStackComponentSecretEnvironment(component).flatMap((entry) =>
      entry.pieces.flatMap((piece) => ("parameterKey" in piece ? [{ parameterKey: piece.parameterKey, version: piece.version }] : [])),
    ),
  );
}

/** The environment-secret references of the whole plan: non-empty exactly when a create call must carry contents. */
export function appStackPlanEnvironmentSecretRefs(plan: { readonly components: readonly AppStackPlanComponent[] }): AppStackSecretRef[] {
  return distinctSecretRefs(plan.components.flatMap(appStackComponentEnvironmentSecretRefs));
}

/** Every reference of the whole plan, files and environment. */
export function appStackPlanSecretRefs(plan: { readonly components: readonly AppStackPlanComponent[] }): AppStackSecretRef[] {
  return distinctSecretRefs(plan.components.flatMap(appStackComponentSecretRefs));
}

export const AppStackPlanVolumeSchema = AppVolumeSchema;
export const AppStackPlanIngressSchema = z.object({ componentKey: AppStackKeySchema, port: AppStackPortSchema }).strict();

/** hp_app_<stackId>_<componentKey> is the proxy's backend host name: one DNS label, at most 63 characters. */
export function appStackEngineNameProblem(stackId: string, componentKey: string): "too_long" | null {
  return `hp_app_${stackId}_${componentKey}`.length > 63 ? "too_long" : null;
}

type Path = (string | number)[];
type PlanShape = {
  readonly schemaVersion: number;
  readonly components: readonly AppStackPlanComponent[];
  readonly volumes: readonly AppVolume[];
  readonly ingress: readonly { readonly componentKey: string; readonly port: number }[];
};

/** What reads a plan: the whole rule (a plan that is made, run or sent to the executor), or what only shows a stored one. */
type PlanReading = "approved" | "stored";

/**
 * Whether the rule for the text of a plan (an environment value, a literal piece of an environment secret, an argument)
 * refuses it. The one rule is appStackStoredTextProblem (ADR-0036 section 8.4: a plan stored under an older address rule
 * stays readable). The stored reading (issue #135) leaves out one thing: the mark of a platform feature (ADR-0041), which
 * a setting stored before that rule may hold. The mark is the last problem of the order of that rule, so a text that
 * holds it and any other problem is still refused for the other one.
 */
function planTextRefused(text: string, reading: PlanReading): boolean {
  const problem = appStackStoredTextProblem(text);
  return problem !== null && !(reading === "stored" && problem === "process_mark");
}

/** Executor-side re-check of everything the compiler guarantees; each issue path is the offending field. */
function appStackPlanRefine(plan: PlanShape, ctx: z.RefinementCtx, reading: PlanReading): void {
  const refuse = (path: Path, message: string) => ctx.addIssue({ code: "custom", path, message });
  const textRefused = (text: string) => planTextRefused(text, reading);
  const ascending = <T>(items: readonly T[], before: (a: T, b: T) => boolean, pathOf: (index: number) => Path, message: string) => {
    items.forEach((item, index) => {
      if (index > 0 && !before(items[index - 1] as T, item)) refuse(pathOf(index), message);
    });
  };
  const lower = (a: string, b: string) => a < b;

  if (new TextEncoder().encode(JSON.stringify(plan)).length > APP_STACK_PLAN_MAX_BYTES) refuse([], "The plan is too large");

  const earlier = new Set<string>();
  const volumeKeys = new Set(plan.volumes.map((volume) => volume.key));
  const mounted = new Set<string>();
  const parameterKeys = new Set<string>();
  /** Version 2 only: one version per secret in the whole plan, so one content entry serves files and environment. */
  const pinned = new Map<string, number>();
  const pinVersion = (ref: { readonly parameterKey: string; readonly version: number }, path: Path) => {
    if (plan.schemaVersion !== APP_STACK_PLAN_SCHEMA_VERSION_2) return;
    const known = pinned.get(ref.parameterKey);
    if (known === undefined) pinned.set(ref.parameterKey, ref.version);
    else if (known !== ref.version) refuse(path, "A secret has one version in a plan");
  };
  let exposeTotal = 0;

  plan.components.forEach((component, c) => {
    const at = (...path: Path): Path => ["components", c, ...path];
    if (earlier.has(component.key)) refuse(at("key"), "Duplicate component key");
    component.dependsOn.forEach((dependency, d) => {
      if (!earlier.has(dependency)) refuse(at("dependsOn", d), "A dependency must be an earlier component");
    });
    ascending(component.dependsOn, lower, (d) => at("dependsOn", d), "Dependencies must be sorted and unique");
    earlier.add(component.key);

    const secretEnvironment = appStackComponentSecretEnvironment(component);
    if (component.environment.length + component.secretFiles.length + secretEnvironment.length > APP_TEMPLATE_LIMITS.environment) {
      refuse(at("environment"), "Too many environment entries");
    }
    const valueNames = new Set(component.environment.map((entry) => entry.name));
    component.environment.forEach((entry, e) => {
      if (appStackEnvValueNameProblem(entry.name) !== null) refuse(at("environment", e, "name"), "Invalid environment name");
      if (textRefused(entry.value)) refuse(at("environment", e, "value"), "Forbidden environment value");
    });
    ascending(component.environment, (a, b) => a.name < b.name, (e) => at("environment", e, "name"), "Environment must be sorted by unique name");
    component.secretFiles.forEach((file, f) => {
      parameterKeys.add(file.parameterKey);
      if (appStackSecretEnvNameProblem(file.envName) !== null || valueNames.has(file.envName)) {
        refuse(at("secretFiles", f, "envName"), "Invalid secret file name");
      }
    });
    ascending(component.secretFiles, (a, b) => a.envName < b.envName, (f) => at("secretFiles", f, "envName"), "Secret files must be sorted by unique name");
    component.secretFiles.forEach((file, f) => pinVersion(file, at("secretFiles", f, "version")));

    secretEnvironment.forEach((entry, s) => {
      if (appStackSecretEnvironmentNameProblem(entry.name) !== null || valueNames.has(entry.name)) {
        refuse(at("secretEnvironment", s, "name"), "Invalid environment secret name");
      }
      let references = 0;
      let literalLength = 0;
      entry.pieces.forEach((piece, p) => {
        if ("parameterKey" in piece) {
          references += 1;
          parameterKeys.add(piece.parameterKey);
          pinVersion(piece, at("secretEnvironment", s, "pieces", p, "version"));
          return;
        }
        literalLength += piece.literal.length;
        if (textRefused(piece.literal)) refuse(at("secretEnvironment", s, "pieces", p, "literal"), "Forbidden environment value");
        const previous = entry.pieces[p - 1];
        if (previous !== undefined && "literal" in previous) refuse(at("secretEnvironment", s, "pieces", p), "Adjacent literal pieces must be one piece");
      });
      if (references === 0) refuse(at("secretEnvironment", s, "pieces"), "An environment secret needs a secret reference");
      if (references > APP_STACK_SECRET_ENV_LIMITS.referencesPerValue) refuse(at("secretEnvironment", s, "pieces"), "Too many secret references");
      if (literalLength > APP_TEMPLATE_LIMITS.envValueLength) refuse(at("secretEnvironment", s, "pieces"), "The environment value is too long");
    });
    ascending(secretEnvironment, (a, b) => a.name < b.name, (s) => at("secretEnvironment", s, "name"), "Environment secrets must be sorted by unique name");

    component.argv?.forEach((item, a) => {
      if (textRefused(item) || (a === 0 ? appStackArgvExecutableProblem(item) : appStackArgvItemProblem(item)) !== null) {
        refuse(at("argv", a), "Forbidden argument");
      }
    });

    ascending(component.expose, (a, b) => a < b, (x) => at("expose", x), "Exposed ports must be sorted and unique");
    exposeTotal += component.expose.length;
    if (component.healthcheck && component.healthcheck.kind !== "exec" && !component.expose.includes(component.healthcheck.port)) {
      refuse(at("healthcheck", "port"), "The health check port is not exposed");
    }

    component.volumes.forEach((mount, m) => {
      mounted.add(mount.volumeKey);
      if (!volumeKeys.has(mount.volumeKey)) refuse(at("volumes", m, "volumeKey"), "Undeclared volume");
      if (appStackContainerPathProblem(mount.containerPath) !== null) refuse(at("volumes", m, "containerPath"), "Invalid container path");
    });
    ascending(component.volumes, (a, b) => a.containerPath < b.containerPath, (m) => at("volumes", m, "containerPath"), "Mounts must be sorted by unique path");
  });
  if (parameterKeys.size > APP_TEMPLATE_LIMITS.secretParameters) refuse(["components"], "Too many secret parameters");
  if (exposeTotal > APP_TEMPLATE_LIMITS.expose) refuse(["components"], "Too many exposed ports");

  plan.volumes.forEach((volume, v) => {
    const problem = appVolumeBackupProblem(volume, plan.components);
    if (problem) refuse(["volumes", v, "backup"], problem);
    if (!mounted.has(volume.key)) refuse(["volumes", v, "key"], "Unused volume");
  });
  ascending(plan.volumes, (a, b) => a.key < b.key, (v) => ["volumes", v, "key"], "Volumes must be sorted by unique key");

  const components = new Map(plan.components.map((component) => [component.key, component]));
  plan.ingress.forEach((route, i) => {
    const target = components.get(route.componentKey);
    if (!target || target.healthcheck === null) refuse(["ingress", i, "componentKey"], "The ingress target needs a health check");
    else if (!target.expose.includes(route.port)) refuse(["ingress", i, "port"], "The ingress port is not exposed");
  });
  ascending(
    plan.ingress,
    (a, b) => a.componentKey < b.componentKey || (a.componentKey === b.componentKey && a.port < b.port),
    (i) => ["ingress", i],
    "Ingress must be sorted and unique",
  );

  for (const field of new Set([...findUnsafeDockerInputFields(plan), ...findPlaintextSecretKeys(plan), ...findForbiddenPublicDtoKeys(plan)])) {
    refuse([], `Forbidden key or value at ${field}`);
  }
}

const PlanIds = {
  stackId: AppStackIdSchema,
  organizationId: AppForeignIdSchema,
  hostAllocationId: AppForeignIdSchema,
  templateVersionId: AppStackIdSchema,
  /** = app_stack_revisions.id of the row that stores this plan. */
  revisionId: AppStackIdSchema,
  planHash: z.string().regex(APP_STACK_HASH_PATTERN),
};
const PlanTail = {
  volumes: z.array(AppStackPlanVolumeSchema).max(APP_TEMPLATE_LIMITS.volumes),
  ingress: z.array(AppStackPlanIngressSchema).max(APP_TEMPLATE_LIMITS.ingress),
};

/** The plan of an `HCP-STACK/v1` template: unchanged since ADR-0035, so stored plans and their hashes never move. */
export const ApprovedStackPlanV1Schema = z
  .object({
    schemaVersion: z.literal(APP_STACK_PLAN_SCHEMA_VERSION),
    ...PlanIds,
    /** Deterministic topological order. */
    components: z.array(AppStackPlanComponentSchema).min(1).max(APP_TEMPLATE_LIMITS.services),
    ...PlanTail,
  })
  .strict();
/** The plan of an `HCP-STACK/v2` template (ADR-0036). */
export const ApprovedStackPlanV2Schema = z
  .object({
    schemaVersion: z.literal(APP_STACK_PLAN_SCHEMA_VERSION_2),
    ...PlanIds,
    /** Deterministic topological order. */
    components: z.array(AppStackPlanComponentV2Schema).min(1).max(APP_TEMPLATE_LIMITS.services),
    ...PlanTail,
  })
  .strict();

/** The schema of a plan for a reading, built from one definition: nothing else of the two differs (issue #135). */
const planSchemaFor = (reading: PlanReading) =>
  z
    .discriminatedUnion("schemaVersion", [ApprovedStackPlanV1Schema, ApprovedStackPlanV2Schema])
    .superRefine((plan, ctx) => appStackPlanRefine(plan, ctx, reading));

/**
 * A key of one version in a plan of the other is an unknown key: a v1 plan can never carry a profile. The schema of every
 * plan that is run, sent to the executor or checked by it: the whole rule, the mark of a platform feature included.
 */
export const ApprovedStackPlanSchema = planSchemaFor("approved");

/**
 * The schema that reads a plan already stored, to show it (issue #135, ADR-0041): the same schema as
 * ApprovedStackPlanSchema, built from the same definition (planSchemaFor), with the same shape and the same type. It
 * differs in one thing: a value or an argument that holds the mark of a platform feature is not refused. A setting that
 * held one was stored before the rule that refuses it, and the plan made from it still holds it; the page of that
 * application and the lists, its health (the page's and the observer's pass), the preview or the deploy that replaces
 * the setting, the runtime's comparison of a deploy with the plan it replaces (what to replace, restart or remove:
 * that plan is never sent) and the recovery's comparison of an interrupted deploy with the applied plan (#248) read
 * that plan, and must open instead of failing as a damaged application. Nothing that
 * sends a plan to the executor or runs the application reads through it: not a start, a restart, a stop, a backup, a
 * restore, a deploy's own compile, a way back to that plan, the executor itself, the addresses and the links. The rule
 * of ADR-0041 (one rule, the mark in no value, argument or secret of a component) stays as it was: it is applied when a
 * plan is made and again by the executor. A source tree test names the users of this schema.
 */
export const StoredStackPlanSchema: typeof ApprovedStackPlanSchema = planSchemaFor("stored");
export type ApprovedStackPlanV1 = z.infer<typeof ApprovedStackPlanV1Schema>;
export type ApprovedStackPlanV2 = z.infer<typeof ApprovedStackPlanV2Schema>;
export type ApprovedStackPlan = z.infer<typeof ApprovedStackPlanSchema>;

export type AppStackPlanHashSource = Pick<ApprovedStackPlan, "schemaVersion" | "templateVersionId" | "components" | "volumes" | "ingress">;

/** The exact object hashed into planHash. */
export function appStackPlanHashInput(plan: AppStackPlanHashSource): AppStackPlanHashSource {
  const { schemaVersion, templateVersionId, components, volumes, ingress } = plan;
  return { schemaVersion, templateVersionId, components, volumes, ingress };
}

/** The exact object hashed into a component hash; null when the key is not in the plan. edge = some ingress entry targets it. */
export function appStackComponentHashInput(
  plan: Pick<ApprovedStackPlan, "schemaVersion" | "components" | "ingress"> & { readonly volumes?: readonly AppVolume[] },
  componentKey: string,
): { readonly schemaVersion: ApprovedStackPlan["schemaVersion"]; readonly component: AppStackPlanComponent; readonly edge: boolean; readonly liveVolumes?: readonly AppVolume[] } | null {
  const component = plan.components.find((candidate) => candidate.key === componentKey);
  if (component === undefined) return null;
  // Bind opt-in to the running container without changing any existing stopped-copy hashes.
  const liveVolumes = plan.volumes?.filter((v) =>
    (v.backup === "files" || v.backup === "mariadb") && component.volumes.some((m) => m.volumeKey === v.key));
  return {
    schemaVersion: plan.schemaVersion,
    component,
    edge: plan.ingress.some((route) => route.componentKey === componentKey),
    ...(liveVolumes?.length ? { liveVolumes } : {}),
  };
}

/** Quota helper for the API: sums of the components; memory as a decimal string. */
export function sumAppStackPlanResources(plan: Pick<ApprovedStackPlan, "components">): {
  readonly components: number;
  readonly cpuMilli: number;
  readonly memoryBytes: string;
} {
  return {
    components: plan.components.length,
    cpuMilli: plan.components.reduce((sum, component) => sum + component.resources.cpuMilli, 0),
    memoryBytes: plan.components.reduce((sum, component) => sum + BigInt(component.resources.memoryBytes), BigInt(0)).toString(),
  };
}

/** Preview = the plan body without ids, hash and secret versions. Same ordering rules as the plan. `profile` and
 *  `secretEnvironment` are present only for a version 2 body. */
export const AppStackPreviewSecretEnvEntrySchema = z
  .object({
    name: AppStackEnvNameSchema,
    pieces: z
      .array(z.union([SecretEnvLiteralPiece, z.object({ parameterKey: AppTemplateParameterKeySchema }).strict()]))
      .min(1)
      .max(APP_STACK_SECRET_ENV_LIMITS.pieces),
  })
  .strict();
export const AppStackPreviewComponentSchema = AppStackPlanComponentSchema.extend({
  healthcheck: AppStackHealthcheckV2Schema.nullable(),
  secretFiles: z
    .array(z.object({ envName: AppStackEnvNameSchema, parameterKey: AppTemplateParameterKeySchema }).strict())
    .max(APP_TEMPLATE_LIMITS.environment),
  profile: z.enum(APP_STACK_RUN_PROFILES).optional(),
  secretEnvironment: z.array(AppStackPreviewSecretEnvEntrySchema).max(APP_TEMPLATE_LIMITS.environment).optional(),
}).strict();
export type AppStackPreviewComponent = z.infer<typeof AppStackPreviewComponentSchema>;
export const AppStackPreviewSchema = z
  .object({
    components: z.array(AppStackPreviewComponentSchema).min(1).max(APP_TEMPLATE_LIMITS.services),
    volumes: z.array(AppStackPlanVolumeSchema).max(APP_TEMPLATE_LIMITS.volumes),
    ingress: z.array(AppStackPlanIngressSchema).max(APP_TEMPLATE_LIMITS.ingress),
  })
  .strict();
export type AppStackPreview = z.infer<typeof AppStackPreviewSchema>;

export function toAppStackPreview(body: {
  readonly components: readonly AppStackPlanComponent[];
  readonly volumes: ApprovedStackPlan["volumes"];
  readonly ingress: ApprovedStackPlan["ingress"];
}): AppStackPreview {
  return {
    components: body.components.map((component): AppStackPreviewComponent => {
      const secretFiles = component.secretFiles.map(({ envName, parameterKey }) => ({ envName, parameterKey }));
      if (!("secretEnvironment" in component)) return { ...component, secretFiles };
      return {
        ...component,
        secretFiles,
        secretEnvironment: component.secretEnvironment.map(({ name, pieces }) => ({
          name,
          pieces: pieces.map((piece) => ("parameterKey" in piece ? { parameterKey: piece.parameterKey } : piece)),
        })),
      };
    }),
    volumes: body.volumes,
    ingress: body.ingress,
  };
}
