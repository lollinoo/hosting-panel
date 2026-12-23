import { z } from "zod";
import { AppVolumeSchema, appVolumeBackupProblem, type AppVolume } from "./volume-backups.js";
import { SITE_TEMPLATE_SIZE_PATTERN } from "../site-templates/spec.js";
import {
  APP_SECRET_GENERATE_BOUNDS,
  APP_SECRET_GENERATE_KINDS,
  APP_STACK_COMPONENT_KEY_MAX,
  APP_STACK_DEFAULT_RUN_PROFILE,
  APP_STACK_DIGEST_PATTERN,
  APP_STACK_RUN_PROFILES,
  APP_TEMPLATE_CATEGORY_PATTERN,
  APP_TEMPLATE_LIMITS,
  APP_TEMPLATE_OPTION_PATTERN,
  APP_TEMPLATE_SPEC_VERSION,
  APP_TEMPLATE_SPEC_VERSION_2,
  type AppStackRunProfile,
  AppStackEnvNameSchema,
  AppStackKeySchema,
  AppStackPortSchema,
  AppStackResourcesSchema,
  AppStackVolumeMountSchema,
  AppTemplateParameterKeySchema,
} from "./limits.js";
import { appTemplateStoredValueProblem, appTemplateValueProblem } from "./parameters.js";
import { APP_DATABASE_TEMPLATE_CATEGORY } from "./stack-links.js";
import {
  AppStackHealthTiming,
  AppStackHealthcheckSchema,
  AppStackHttpHealthcheckSchema,
  AppStackTcpHealthcheckSchema,
  appStackContainerPathProblem,
  appStackEnvValueNameProblem,
  appStackHealthTimingOrdered,
  appStackSecretEnvNameProblem,
  appStackSecretEnvironmentNameProblem,
  appStackStoredTaskArgvProblem,
  appStackTaskArgvProblem,
} from "./text.js";

const noControlCharacter = (text: string): boolean => !/\p{Cc}/u.test(text);
const Label = z.string().min(1).max(APP_TEMPLATE_LIMITS.parameterLabel).refine(noControlCharacter);
const ParameterHead = { key: AppTemplateParameterKeySchema, label: Label };
const IntegerBound = z.number().int().min(-APP_TEMPLATE_LIMITS.integerBound).max(APP_TEMPLATE_LIMITS.integerBound);

export const APP_TEMPLATE_PARAMETER_TYPES = ["enum", "integer", "string", "boolean", "size", "secret"] as const;
export type AppTemplateParameterType = (typeof APP_TEMPLATE_PARAMETER_TYPES)[number];

/** Key order follows the stored spec (fixture spec.json), so a parsed spec serialises like the validator's output. */
const EnumParameter = z
  .object({
    ...ParameterHead,
    type: z.literal("enum"),
    options: z.array(z.string().regex(APP_TEMPLATE_OPTION_PATTERN)).min(1).max(APP_TEMPLATE_LIMITS.options),
    default: z.string(),
    customer: z.boolean(),
  })
  .strict();
const IntegerParameter = z
  .object({
    ...ParameterHead,
    type: z.literal("integer"),
    min: IntegerBound.optional(),
    max: IntegerBound.optional(),
    default: IntegerBound,
    customer: z.boolean(),
  })
  .strict();
const StringParameter = z
  .object({ ...ParameterHead, type: z.literal("string"), default: z.string().max(APP_TEMPLATE_LIMITS.stringValue), customer: z.boolean() })
  .strict();
const BooleanParameter = z.object({ ...ParameterHead, type: z.literal("boolean"), default: z.boolean(), customer: z.boolean() }).strict();
const SizeParameter = z
  .object({ ...ParameterHead, type: z.literal("size"), default: z.string().regex(SITE_TEMPLATE_SIZE_PATTERN), customer: z.boolean() })
  .strict();
const SecretParameter = z.object({ ...ParameterHead, type: z.literal("secret"), required: z.boolean(), customer: z.literal(true) }).strict();

type ValueParameter =
  | z.infer<typeof EnumParameter>
  | z.infer<typeof IntegerParameter>
  | z.infer<typeof StringParameter>
  | z.infer<typeof BooleanParameter>
  | z.infer<typeof SizeParameter>;

/**
 * What reads a default and the command of a task: the whole rule (a template that is checked, and what decides), or the
 * stored one (ADR-0036 §8.4: a version stored before the address rule grew, shown and never decided on).
 */
type Reading = "whole" | "stored";

/** The rules of a parameter with a default: the same in both formats. */
function refineValueParameter(parameter: ValueParameter, ctx: z.RefinementCtx, reading: Reading): void {
  if (parameter.type === "enum" && new Set(parameter.options).size !== parameter.options.length) {
    ctx.addIssue({ code: "custom", path: ["options"], message: "Options must be unique" });
  }
  if (parameter.type === "integer" && parameter.min !== undefined && parameter.max !== undefined && parameter.min > parameter.max) {
    ctx.addIssue({ code: "custom", path: ["min"], message: "The minimum must not exceed the maximum" });
  }
  // A default is the template's text, whose shape of a key or a token the validator reads with its own code (ENV_VALUE_SECRET_LIKE).
  const problem =
    reading === "whole"
      ? appTemplateValueProblem(parameter, parameter.default, { secretShape: false })
      : appTemplateStoredValueProblem(parameter, parameter.default);
  if (problem !== null) {
    ctx.addIssue({ code: "custom", path: ["default"], message: `The default is not a valid ${parameter.type}` });
  }
}

/** How the platform makes a secret nobody types (v2). Bounds per kind: APP_SECRET_GENERATE_BOUNDS. */
export const AppSecretGenerateSchema = z
  .object({ kind: z.enum(APP_SECRET_GENERATE_KINDS), length: z.number().int().min(1).max(APP_TEMPLATE_LIMITS.stringValue) })
  .strict();
export type AppSecretGenerate = z.infer<typeof AppSecretGenerateSchema>;

export function appSecretGenerateProblem(generate: AppSecretGenerate): "length" | null {
  const bounds = APP_SECRET_GENERATE_BOUNDS[generate.kind];
  return generate.length < bounds.min || generate.length > bounds.max ? "length" : null;
}

/** v2: `generate` null = the customer sets it (customer must be true); otherwise the platform makes it at install, it is
 *  always required, and `customer` says whether the customer may replace it afterwards. */
const SecretParameterV2 = z
  .object({
    ...ParameterHead,
    type: z.literal("secret"),
    required: z.boolean(),
    customer: z.boolean(),
    generate: AppSecretGenerateSchema.nullable(),
  })
  .strict();

export type AppTemplateParameterV1 = z.infer<typeof AppTemplateParameterSchema>;
export type AppTemplateParameterV2 = z.infer<typeof AppTemplateParameterV2Schema>;
export type AppTemplateParameter = AppTemplateParameterV1 | AppTemplateParameterV2;

/** The generation rule of a parameter; null for every v1 parameter and for a v2 secret the customer sets. */
export function appTemplateSecretGenerate(parameter: AppTemplateParameter): AppSecretGenerate | null {
  return parameter.type === "secret" && "generate" in parameter ? parameter.generate : null;
}

/** What the install form asks and the customer may set afterwards, in the version 1 shape: the customer's parameters
 *  without the secrets the platform generates (nobody types those, even when the customer may replace them later). */
export function appTemplateInstallParameters(parameters: readonly AppTemplateParameter[]): AppTemplateParameterV1[] {
  return parameters.flatMap((parameter): AppTemplateParameterV1[] => {
    if (!parameter.customer) return [];
    if (parameter.type !== "secret") return [parameter];
    if (appTemplateSecretGenerate(parameter) !== null) return [];
    return [{ key: parameter.key, label: parameter.label, type: "secret", required: parameter.required, customer: true }];
  });
}

/** The secrets the customer never sees or sets: generated ones with `customer: false` (v2 only). */
export function appTemplateHiddenSecretKeys(parameters: readonly AppTemplateParameter[]): Set<string> {
  return new Set(parameters.filter((parameter) => parameter.type === "secret" && !parameter.customer).map((parameter) => parameter.key));
}

export const AppTemplateImageSchema = z
  .object({
    /** "[registry/]repository" exactly as written. */
    name: z.string().min(1).max(APP_TEMPLATE_LIMITS.imageReferenceLength),
    /** Informative only: the digest is authoritative. */
    tag: z
      .string()
      .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/)
      .refine((tag) => tag !== "latest")
      .nullable(),
    digest: z.string().regex(APP_STACK_DIGEST_PATTERN),
  })
  .strict();

export const AppTemplateEnvValueEntrySchema = z
  .object({ name: AppStackEnvNameSchema, value: z.string().max(APP_TEMPLATE_LIMITS.envValueLength) })
  .strict();
export const AppTemplateEnvSecretEntrySchema = z.object({ name: AppStackEnvNameSchema, secretParameter: AppTemplateParameterKeySchema }).strict();
export const AppTemplateEnvEntrySchema = z.union([AppTemplateEnvValueEntrySchema, AppTemplateEnvSecretEntrySchema]);

export const AppTemplateServiceSchema = z
  .object({
    key: AppStackKeySchema.max(APP_STACK_COMPONENT_KEY_MAX),
    image: AppTemplateImageSchema,
    /** Raw: an item may be a whole "${key}" placeholder. */
    command: z.array(z.string().min(1).max(APP_TEMPLATE_LIMITS.argvItemLength)).min(1).max(APP_TEMPLATE_LIMITS.argvItems).nullable(),
    /** Value entries are raw (placeholders, "$$"). */
    environment: z.array(AppTemplateEnvEntrySchema).max(APP_TEMPLATE_LIMITS.environment),
    volumes: z.array(AppStackVolumeMountSchema).max(APP_TEMPLATE_LIMITS.mountsPerService),
    expose: z.array(AppStackPortSchema).max(APP_TEMPLATE_LIMITS.expose),
    dependsOn: z.array(AppStackKeySchema).max(APP_TEMPLATE_LIMITS.dependsOn),
    /** Defaults already applied by the validator. */
    healthcheck: AppStackHealthcheckSchema.nullable(),
    limits: AppStackResourcesSchema,
  })
  .strict();
/**
 * The health check of a service of the second format: the first format's two kinds, and a check by a command
 * (ADR-0036 section 2.12). The command is run as it is written (no placeholder, "$$" already "$"), under the rule of the
 * command of a task, which the stored reading applies to a text stored before the scanner of url-credentials.ts.
 */
const specHealthcheckV2For = (reading: Reading) =>
  z
    .discriminatedUnion("kind", [
      AppStackTcpHealthcheckSchema,
      AppStackHttpHealthcheckSchema,
      z
        .object({
          kind: z.literal("exec"),
          command: z
            .array(z.string())
            .refine((argv) => (reading === "whole" ? appStackTaskArgvProblem(argv) : appStackStoredTaskArgvProblem(argv)) === null),
          ...AppStackHealthTiming,
        })
        .strict(),
    ])
    .refine(appStackHealthTimingOrdered, { path: ["timeoutSeconds"] });

/** v2: the service also names its run profile (YAML key `x-hp-profile`; absent = "strict"), and may check its health by a command. */
const serviceV2For = (reading: Reading) =>
  AppTemplateServiceSchema.extend({ healthcheck: specHealthcheckV2For(reading).nullable(), profile: z.enum(APP_STACK_RUN_PROFILES) }).strict();
export const AppTemplateServiceV2Schema = serviceV2For("whole");
export type AppTemplateServiceV1 = z.infer<typeof AppTemplateServiceSchema>;
export type AppTemplateServiceV2 = z.infer<typeof AppTemplateServiceV2Schema>;
export type AppTemplateService = AppTemplateServiceV1 | AppTemplateServiceV2;

/** The health check of a service of either format. */
export type AppTemplateHealthcheck = NonNullable<AppTemplateService["healthcheck"]>;

export function appTemplateServiceProfile(service: AppTemplateService): AppStackRunProfile {
  return "profile" in service ? service.profile : APP_STACK_DEFAULT_RUN_PROFILE;
}

export const AppTemplateIngressSchema = z.object({ service: AppStackKeySchema, port: AppStackPortSchema }).strict();

export type AppTemplateTask = z.infer<typeof AppTemplateTaskSchema>;

type Path = (string | number)[];
type SpecShape = {
  readonly schemaVersion: number;
  readonly category: string;
  readonly externalDatabases?: boolean;
  readonly parameters: readonly { readonly key: string; readonly type: string }[];
  readonly services: readonly AppTemplateService[];
  readonly volumes: readonly AppVolume[];
  readonly ingress: readonly { readonly service: string; readonly port: number }[];
  readonly tasks?: readonly { readonly key: string; readonly service: string }[];
};

/** The cross-field rules of both formats; each issue path is the offending field. */
function appTemplateSpecRefine(spec: SpecShape, ctx: z.RefinementCtx): void {
  const refuse = (path: Path, message: string) => ctx.addIssue({ code: "custom", path, message });
  const unique = (items: readonly unknown[], pathOf: (index: number) => Path, message: string) => {
    const seen = new Set<unknown>();
    items.forEach((item, index) => {
      if (seen.has(item)) refuse(pathOf(index), message);
      seen.add(item);
    });
  };
  const ascending = (keys: readonly string[], pathOf: (index: number) => Path, message: string) => {
    keys.forEach((key, index) => {
      if (index > 0 && !((keys[index - 1] as string) < key)) refuse(pathOf(index), message);
    });
  };
  /** v2 only: a secret entry whose name does not end in "_FILE" is delivered as an environment variable. */
  const environmentSecrets = spec.schemaVersion === APP_TEMPLATE_SPEC_VERSION_2;
  if (spec.category === APP_DATABASE_TEMPLATE_CATEGORY && spec.externalDatabases === true) {
    refuse(["externalDatabases"], "A database template cannot accept external databases");
  }

  unique(spec.parameters.map((parameter) => parameter.key), (i) => ["parameters", i, "key"], "Duplicate parameter key");
  const secretKeys = new Set(spec.parameters.filter((parameter) => parameter.type === "secret").map((parameter) => parameter.key));
  if (secretKeys.size > APP_TEMPLATE_LIMITS.secretParameters) refuse(["parameters"], "Too many secret parameters");

  ascending(spec.services.map((service) => service.key), (i) => ["services", i, "key"], "Services must be sorted by unique key");
  ascending(spec.volumes.map((volume) => volume.key), (i) => ["volumes", i, "key"], "Volumes must be sorted by unique key");
  const services = new Map(spec.services.map((service) => [service.key, service]));
  const declaredVolumes = new Set(spec.volumes.map((volume) => volume.key));
  const mountedVolumes = new Set<string>();
  let exposeTotal = 0;

  spec.services.forEach((service, s) => {
    const at = (...path: Path): Path => ["services", s, ...path];
    service.volumes.forEach((mount, m) => {
      mountedVolumes.add(mount.volumeKey);
      if (!declaredVolumes.has(mount.volumeKey)) refuse(at("volumes", m, "volumeKey"), "Undeclared volume");
      if (appStackContainerPathProblem(mount.containerPath) !== null) refuse(at("volumes", m, "containerPath"), "Invalid container path");
    });
    unique(service.volumes.map((mount) => mount.containerPath), (m) => at("volumes", m, "containerPath"), "Duplicate container path");
    unique(service.expose, (e) => at("expose", e), "Duplicate exposed port");
    exposeTotal += service.expose.length;
    unique(service.dependsOn, (d) => at("dependsOn", d), "Duplicate dependency");
    service.dependsOn.forEach((dependency, d) => {
      if (dependency === service.key || !services.has(dependency)) refuse(at("dependsOn", d), "Invalid dependency");
    });
    unique(service.environment.map((entry) => entry.name), (e) => at("environment", e, "name"), "Duplicate environment name");
    service.environment.forEach((entry, e) => {
      if ("value" in entry) {
        if (appStackEnvValueNameProblem(entry.name) !== null) refuse(at("environment", e, "name"), "Invalid environment name");
      } else {
        const asFile = appStackSecretEnvNameProblem(entry.name) === null;
        const asVariable = environmentSecrets && appStackSecretEnvironmentNameProblem(entry.name) === null;
        if (!asFile && !asVariable) refuse(at("environment", e, "name"), environmentSecrets ? "Invalid secret name" : "Invalid secret file name");
        if (!secretKeys.has(entry.secretParameter)) refuse(at("environment", e, "secretParameter"), "Not a secret parameter");
      }
    });
    if (service.healthcheck && service.healthcheck.kind !== "exec" && !service.expose.includes(service.healthcheck.port)) {
      refuse(at("healthcheck", "port"), "The health check port is not exposed");
    }
  });
  spec.volumes.forEach((volume, v) => {
    const problem = appVolumeBackupProblem(volume, spec.services);
    if (problem) refuse(["volumes", v, "backup"], problem);
    if (!mountedVolumes.has(volume.key)) refuse(["volumes", v, "key"], "Unused volume");
  });
  if (exposeTotal > APP_TEMPLATE_LIMITS.expose) refuse(["services"], "Too many exposed ports");

  unique(spec.ingress.map((route) => `${route.service}:${route.port}`), (i) => ["ingress", i], "Duplicate ingress");
  spec.ingress.forEach((route, i) => {
    const target = services.get(route.service);
    if (!target || target.healthcheck === null) refuse(["ingress", i, "service"], "The ingress target needs a health check");
    else if (!target.expose.includes(route.port)) refuse(["ingress", i, "port"], "The ingress port is not exposed");
  });

  const tasks = spec.tasks ?? [];
  unique(tasks.map((task) => task.key), (t) => ["tasks", t, "key"], "Duplicate task key");
  tasks.forEach((task, t) => {
    if (!services.has(task.service)) refuse(["tasks", t, "service"], "The task names no component of this template");
  });
}

const SpecHead = {
  name: z.string().min(1).max(APP_TEMPLATE_LIMITS.stackName).refine(noControlCharacter),
  category: z.string().regex(APP_TEMPLATE_CATEGORY_PATTERN),
  /** "" when the source has none. */
  description: z.string().max(APP_TEMPLATE_LIMITS.stackDescription).refine(noControlCharacter),
  /** Whether the application accepts external catalog database links (ADR-0039). Omitted when absent so existing stored specs keep their hash. */
  externalDatabases: z.boolean().optional(),
};
const STORED_SERVICE_V2 = serviceV2For("stored");
/**
 * Every schema that reads a default or the command of a task, built from this one definition for a reading and nothing
 * else of them differs (ADR-0036 §8.4). Not exported: the results below are what a caller takes.
 */
function specSchemasFor(reading: Reading) {
  /** A parameter of an `HCP-STACK/v1` template: a secret is always set by the customer. */
  const parameter = z
    .discriminatedUnion("type", [EnumParameter, IntegerParameter, StringParameter, BooleanParameter, SizeParameter, SecretParameter])
    .superRefine((value, ctx) => {
      if (value.type !== "secret") refineValueParameter(value, ctx, reading);
    });

  /** A parameter of an `HCP-STACK/v2` template. */
  const parameterV2 = z
    .discriminatedUnion("type", [EnumParameter, IntegerParameter, StringParameter, BooleanParameter, SizeParameter, SecretParameterV2])
    .superRefine((value, ctx) => {
      if (value.type !== "secret") {
        refineValueParameter(value, ctx, reading);
        return;
      }
      if (value.generate === null) {
        if (!value.customer) ctx.addIssue({ code: "custom", path: ["customer"], message: "A secret the customer does not set must be generated" });
        return;
      }
      if (appSecretGenerateProblem(value.generate) !== null) {
        ctx.addIssue({ code: "custom", path: ["generate", "length"], message: "The generated length is outside the bounds of its kind" });
      }
      if (!value.required) ctx.addIssue({ code: "custom", path: ["required"], message: "A generated secret is always required" });
    });

  /**
   * A command the template declares for one of its components (ADR-0042). A customer runs it or chooses when it runs;
   * nobody sends its arguments, and nothing is filled into them.
   */
  const task = z
    .object({
      key: AppStackKeySchema.max(APP_STACK_COMPONENT_KEY_MAX),
      label: z.string().min(1).max(APP_TEMPLATE_LIMITS.taskLabel).refine(noControlCharacter),
      /** "" when the source has none. */
      description: z.string().max(APP_TEMPLATE_LIMITS.taskDescription).refine(noControlCharacter),
      service: AppStackKeySchema,
      /** The arguments exactly as they are run: no placeholder, and a "$$" of the source is already "$". */
      command: z
        .array(z.string())
        .refine((argv) => (reading === "whole" ? appStackTaskArgvProblem(argv) : appStackStoredTaskArgvProblem(argv)) === null),
      /** The default is already applied by the validator. */
      timeoutSeconds: z.number().int().min(APP_TEMPLATE_LIMITS.taskTimeoutMin).max(APP_TEMPLATE_LIMITS.taskTimeoutMax),
    })
    .strict();

  const tail = {
    volumes: z.array(AppVolumeSchema).max(APP_TEMPLATE_LIMITS.volumes),
    ingress: z.array(AppTemplateIngressSchema).max(APP_TEMPLATE_LIMITS.ingress),
    /** Both formats (ADR-0042). Only when the source declares a task, in its order: a template without tasks keeps its spec and its hash. */
    tasks: z.array(task).min(1).max(APP_TEMPLATE_LIMITS.tasks).optional(),
  };

  /** `HCP-STACK/v1`: unchanged since ADR-0035; its stored specs and their hashes never move. */
  const specV1 = z
    .object({
      schemaVersion: z.literal(APP_TEMPLATE_SPEC_VERSION),
      ...SpecHead,
      parameters: z.array(parameter).max(APP_TEMPLATE_LIMITS.parameters),
      services: z.array(AppTemplateServiceSchema).min(1).max(APP_TEMPLATE_LIMITS.services),
      ...tail,
    })
    .strict();
  /** `HCP-STACK/v2` (ADR-0036): generated secrets, environment secrets, a run profile per service. */
  const specV2 = z
    .object({
      schemaVersion: z.literal(APP_TEMPLATE_SPEC_VERSION_2),
      ...SpecHead,
      parameters: z.array(parameterV2).max(APP_TEMPLATE_LIMITS.parameters),
      services: z.array(reading === "whole" ? AppTemplateServiceV2Schema : STORED_SERVICE_V2).min(1).max(APP_TEMPLATE_LIMITS.services),
      ...tail,
    })
    .strict();
  const spec = z.discriminatedUnion("schemaVersion", [specV1, specV2]).superRefine(appTemplateSpecRefine);
  return { parameter, parameterV2, task, specV1, specV2, spec };
}

const WHOLE_READING = specSchemasFor("whole");
const STORED_READING = specSchemasFor("stored");

/** A parameter of an `HCP-STACK/v1` template: a secret is always set by the customer. */
export const AppTemplateParameterSchema = WHOLE_READING.parameter;
/** A parameter of an `HCP-STACK/v2` template. */
export const AppTemplateParameterV2Schema = WHOLE_READING.parameterV2;
/** A parameter of either format, as the administrator's pages receive it. */
export const AppTemplateAnyParameterSchema = z.union([AppTemplateParameterSchema, AppTemplateParameterV2Schema]);
/** A command the template declares for one of its components (ADR-0042). */
export const AppTemplateTaskSchema = WHOLE_READING.task;
export const AppTemplateSpecV1Schema = WHOLE_READING.specV1;
export const AppTemplateSpecV2Schema = WHOLE_READING.specV2;

/**
 * The last guard on what the validator produced (it reports each rule with a precise code first): a failure here is
 * SPEC_INTERNAL. Acyclicity is checked by the validator and by the plan order rule. A key of one format in a spec of
 * the other is an unknown key. It applies the whole text rule to every default and every task command, so it is the
 * schema of what decides.
 */
export const AppTemplateSpecSchema = WHOLE_READING.spec;

/**
 * The schema that reads a version already stored, to show it (ADR-0036 §8.4): the same schema as AppTemplateSpecSchema,
 * built from the same definition, with the same type. It differs in one thing: an address with a password is refused
 * in a default and in a task command only in the shape the rule saw before the scanner of url-credentials.ts (a user
 * without an "@"), as an approved plan is read (appStackStoredTextProblem). A version stored under that rule stays
 * readable, so the page of an application installed from it, the plan of an upgrade away from it and the figures of its
 * template do not fail. Nothing that decides reads through it: not the validator, the compile, an install, a deploy,
 * an upgrade, a rollback, the saving of a private value, the tasks, the executor. A source tree test names its users.
 */
export const StoredAppTemplateSpecSchema: typeof AppTemplateSpecSchema = STORED_READING.spec;
export type AppTemplateSpecV1 = z.infer<typeof AppTemplateSpecV1Schema>;
export type AppTemplateSpecV2 = z.infer<typeof AppTemplateSpecV2Schema>;
export type AppTemplateSpec = z.infer<typeof AppTemplateSpecSchema>;

/** Whether a template accepts external catalog database links (ADR-0039): omitted defaults to true for non-database templates. */
export function appTemplateAcceptsExternalDatabases(spec: {
  readonly category: string;
  readonly externalDatabases?: boolean;
}): boolean {
  return spec.category !== APP_DATABASE_TEMPLATE_CATEGORY && spec.externalDatabases !== false;
}

/** Reads `externalDatabases` from a stored template version spec JSON without requiring full re-validation. */
export function appTemplateStoredSpecAcceptsExternalDatabases(spec: unknown): boolean {
  if (typeof spec !== "object" || spec === null) return true;
  const record = spec as { readonly category?: unknown; readonly externalDatabases?: unknown };
  if (record.category === APP_DATABASE_TEMPLATE_CATEGORY) return false;
  return record.externalDatabases !== false;
}
