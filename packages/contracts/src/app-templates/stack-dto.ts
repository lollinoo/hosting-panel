import { z } from "zod";
import { HaTierSchema } from "../ha-workloads.js";
import { DOMAIN_STATUSES } from "../resources.js";
import { CERT_STATUSES } from "../site-domains.js";
import { SiteDomainSchema } from "../site-runtime.js";
import { appStackDisplayValue } from "./display-text.js";
import { APP_STACK_HASH_PATTERN, APP_TEMPLATE_LIMITS, AppStackKeySchema, AppStackPortSchema, AppTemplateParameterKeySchema } from "./limits.js";
import { AppTemplateParameterEntriesSchema, AppTemplateParameterValueSchema } from "./parameters.js";
import { AppStackPlanIngressSchema } from "./plan.js";
import { AppTemplateParameterSchema } from "./spec.js";
import { AppEntityIdSchema } from "./stack-ids.js";
import { APP_STACK_LOG_TAIL_MAX, APP_STACK_SECRET_MIN_LENGTH, AppStackSecretFileContentSchema } from "./stack-ipc.js";
import { APP_STACK_ALLOWED_ACTION_KINDS, APP_STACK_OPERATION_KINDS, MAX_APP_STACK_DOMAINS } from "./stack-operations.js";
import { APP_ROUTE_PASSWORD_PATTERN, APP_ROUTE_USERNAME_PATTERN, AppStackDomainRoutingDtoShape, refineNewRoutePassword } from "./stack-routing.js";
import {
  APP_STACK_RETENTION_POLICIES,
  APP_STACK_VOLUME_STATUSES,
  AppStackComponentHealthSchema,
  AppStackDeploymentStatusSchema,
  AppStackStatusSchema,
} from "./stack-status.js";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);
const noControl = (s: string): boolean => !/[\p{Cc}\p{Cs}]/u.test(s);
const HashSchema = z.string().regex(APP_STACK_HASH_PATTERN);
const OperationIdSchema = z.string().min(1).max(128); // op_<32 hex>[-tN]
const MemoryBytesText = z.string().regex(/^[0-9]{1,20}$/); // decimal bytes, textual like the plan
const QueryText = z.string().max(256);

// ---- customer catalogue ----
export const CustomerAppTemplateSummaryDtoSchema = z.object({
  id: AppEntityIdSchema, // template id
  name: z.string(),
  description: z.string().nullable(),
  category: z.string(),
  versionId: AppEntityIdSchema, // the installable (default) version
  versionNumber: z.number().int().positive(),
  componentCount: z.number().int().positive(),
  cpuMilli: z.number().int().nonnegative(), // sum over spec.services
  memoryBytes: MemoryBytesText, // sum over spec.services
  volumeCount: z.number().int().nonnegative(),
  hasIngress: z.boolean(),
});
export type CustomerAppTemplateSummaryDto = z.infer<typeof CustomerAppTemplateSummaryDtoSchema>;
export const CustomerAppTemplatesDtoSchema = z.object({
  templates: z.array(CustomerAppTemplateSummaryDtoSchema), // ORDER BY lower(name), id
  categories: z.array(z.string()), // distinct categories of `templates`, sorted code-unit
});
export type CustomerAppTemplatesDto = z.infer<typeof CustomerAppTemplatesDtoSchema>;
export const CustomerAppTemplateDtoSchema = CustomerAppTemplateSummaryDtoSchema.extend({
  parameters: z.array(AppTemplateParameterSchema), // appTemplateInstallParameters: customer:true, never a generated secret; source order
  ingress: z.array(AppStackPlanIngressSchema), // {componentKey: service, port}, sorted
  components: z.array(z.object({ key: AppStackKeySchema, cpuMilli: z.number().int(), memoryBytes: MemoryBytesText })), // by key
});
export type CustomerAppTemplateDto = z.infer<typeof CustomerAppTemplateDtoSchema>;

// ---- inputs ----
export const AppStackNameSchema = z.string().trim().min(1).max(64).refine(noControl); // = 0025 CHECK 1..64
/** `compression: true` creates the address with compression on (ADR-0037 R4); left out, it is off. */
export const AppStackDomainEntrySchema = z
  .object({ hostname: SiteDomainSchema, componentKey: AppStackKeySchema, port: AppStackPortSchema, compression: z.boolean().optional() })
  .strict();
export type AppStackDomainEntry = z.infer<typeof AppStackDomainEntrySchema>;
const CreateAppStackBaseSchema = z
  .object({
    templateVersionId: AppEntityIdSchema,
    name: AppStackNameSchema,
    parameters: AppTemplateParameterEntriesSchema.default([]), // public values only; secrets go to …/secrets
    domains: z
      .array(AppStackDomainEntrySchema)
      .max(MAX_APP_STACK_DOMAINS)
      .default([])
      .refine((d) => new Set(d.map((e) => e.hostname)).size === d.length, { message: "Each web address once." }),
    // absent: placement is resolved from the caller's default allocation or eligible hosts
    hostId: EntityIdSchema.optional(),
    nodePoolId: EntityIdSchema.optional(),
    deploy: z.boolean(), // false = draft (set secrets first, then deploy)
  })
  .strict();

function validateAppStackPlacement(
  v: { readonly hostId?: string | undefined; readonly nodePoolId?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (v.hostId !== undefined && v.nodePoolId !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["hostId"],
      message: "Choose either a specific server or a node pool, not both.",
      params: { reason: "placement_conflict" },
    });
  }
}

export const InstallDeletedAppStackBackupInputSchema = z.object({
  name: AppStackNameSchema,
  templateVersionId: AppEntityIdSchema,
}).strict();
export const CreateAppStackInputSchema = CreateAppStackBaseSchema.superRefine(validateAppStackPlacement);
export type CreateAppStackInput = z.infer<typeof CreateAppStackInputSchema>;
export const AdminCreateAppStackInputSchema = CreateAppStackBaseSchema.extend({
  ownerOrganizationId: z.string().min(1).max(128).refine(noControl),
})
  .strict()
  .superRefine(validateAppStackPlacement);
export type AdminCreateAppStackInput = z.infer<typeof AdminCreateAppStackInputSchema>;
export const DeployAppStackInputSchema = z.object({ parameters: AppTemplateParameterEntriesSchema.optional() }).strict();
export type DeployAppStackInput = z.infer<typeof DeployAppStackInputSchema>;
/** start, stop, restart: an empty object (or no body). */
export const AppStackActionInputSchema = z.object({}).strict();
export const PlanAppStackInputSchema = z
  .object({
    templateVersionId: AppEntityIdSchema.optional(), // upgrade preview
    revisionId: AppEntityIdSchema.optional(), // rollback preview
    parameters: AppTemplateParameterEntriesSchema.optional(),
  })
  .strict()
  .refine((p) => !(p.templateVersionId !== undefined && p.revisionId !== undefined), { message: "Choose a version or a revision." })
  .refine((p) => !(p.revisionId !== undefined && p.parameters !== undefined), { message: "A rollback keeps the settings of that revision." });
export type PlanAppStackInput = z.infer<typeof PlanAppStackInputSchema>;
/**
 * A new private value: the executor's rule, and long enough for the log reader to mask (BUG-43; a stored shorter one
 * still starts). The reader cleans each line first and refuses a read when the cleaned form of a value is shorter than
 * the minimum, so the characters a log line does not show are not counted. Both refusals are a `too_small` at the
 * value, which the controller answers as `value_too_short`.
 */
const NewAppStackSecretValueSchema = AppStackSecretFileContentSchema.shape.content
  .min(APP_STACK_SECRET_MIN_LENGTH)
  .superRefine((value, ctx) => {
    // A value too short as written is already refused by `min`: one issue each.
    if (value.length >= APP_STACK_SECRET_MIN_LENGTH && appStackDisplayValue(value).length < APP_STACK_SECRET_MIN_LENGTH) {
      ctx.addIssue({ code: "too_small", origin: "string", minimum: APP_STACK_SECRET_MIN_LENGTH, inclusive: true, input: value });
    }
  });
/** A private value an upgrade brings (issue #89): the same rule as SetAppStackSecretInputSchema, write-only alike. */
const UpgradeAppStackSecretSchema = z.object({ parameterKey: AppTemplateParameterKeySchema, value: NewAppStackSecretValueSchema }).strict();
export const UpgradeAppStackInputSchema = z
  .object({
    templateVersionId: AppEntityIdSchema,
    parameters: AppTemplateParameterEntriesSchema.optional(),
    planHash: HashSchema,
    // The required private values the target version brings and the application has none of (the plan's `newSecrets`).
    // Their values are never echoed, logged or hashed into a request hash: the hash covers their keys only.
    secrets: z
      .array(UpgradeAppStackSecretSchema)
      .max(APP_TEMPLATE_LIMITS.secretParameters)
      .refine((s) => new Set(s.map((e) => e.parameterKey)).size === s.length, { message: "Each private value once." })
      .optional(),
  })
  .strict();
export type UpgradeAppStackInput = z.infer<typeof UpgradeAppStackInputSchema>;
export const RollbackAppStackInputSchema = z.object({ revisionId: AppEntityIdSchema, planHash: HashSchema }).strict();
export type RollbackAppStackInput = z.infer<typeof RollbackAppStackInputSchema>;
export const DeleteAppStackInputSchema = z.object({ confirmName: z.string().max(64), destroyData: z.boolean() }).strict();
export type DeleteAppStackInput = z.infer<typeof DeleteAppStackInputSchema>;
/** Write-only. `value` is never echoed, logged, hashed into a request hash or stored outside app_stack_secrets. */
export const SetAppStackSecretInputSchema = z
  .object({
    parameterKey: AppTemplateParameterKeySchema,
    value: NewAppStackSecretValueSchema,
  })
  .strict();
export type SetAppStackSecretInput = z.infer<typeof SetAppStackSecretInputSchema>;
/**
 * A new address of an application. `protection` puts the address behind a user name and a password from its first route
 * file (#51); the password is write-only and only its verifier is stored. Not part of the entries of a create: a
 * password stays out of that body.
 */
export const AddAppStackDomainInputSchema = AppStackDomainEntrySchema.extend({
  protection: z
    .object({
      username: z.string().regex(APP_ROUTE_USERNAME_PATTERN),
      password: z.string().regex(APP_ROUTE_PASSWORD_PATTERN),
    })
    .strict()
    .superRefine(refineNewRoutePassword)
    .optional(),
}).strict();
export type AddAppStackDomainInput = z.infer<typeof AddAppStackDomainInputSchema>;
export const AppStackListQuerySchema = z.object({ limit: QueryText.optional(), cursor: QueryText.optional() }).strict();
export const APP_STACK_LOG_TAIL_DEFAULT = 200;
export const AppStackLogsQuerySchema = z
  .object({
    tail: z
      .string()
      .regex(/^[0-9]{1,3}$/)
      .transform(Number)
      .refine((n) => n >= 1 && n <= APP_STACK_LOG_TAIL_MAX, { message: "tail must be 1..500." })
      .optional(),
  })
  .strict();

// ---- responses ----
export const AppStackAcceptedDtoSchema = z.object({
  stackId: AppEntityIdSchema,
  operationId: OperationIdSchema.nullable(), // null only for a draft create
  deploymentId: AppEntityIdSchema.nullable(),
  status: AppStackStatusSchema, // the stack status after the request (replay: the current one)
  // true only when the route that asks for it (the backup and the restore) answers a key it already knew: the answer is
  // the first request's again and nothing was queued; absent for a first request (issue #460)
  idempotentReplay: z.boolean().optional(),
});
export const AppStackAcceptedEnvelopeSchema = z.object({
  data: AppStackAcceptedDtoSchema,
  links: z.object({ stack: z.string(), operation: z.string().nullable() }),
});
export type AppStackAcceptedEnvelope = z.infer<typeof AppStackAcceptedEnvelopeSchema>;

export const AppStackSummaryDtoSchema = z.object({
  id: AppEntityIdSchema,
  name: z.string(),
  status: AppStackStatusSchema,
  templateId: AppEntityIdSchema,
  templateName: z.string(),
  templateVersionNumber: z.number().int().positive(),
  // the applied revision whenever it is not the desired one (a change running, a failure after create, a take-back
  // declined, a deploy with new settings that failed before create); the status of the list and of the detail follows
  // the plan that runs (issue #130)
  installed: z.object({ revisionNumber: z.number().int().positive(), templateVersionNumber: z.number().int().positive() }).nullable(),
  componentCount: z.number().int().nonnegative(),
  unhealthyCount: z.number().int().nonnegative(), // effective health unhealthy or missing (stale reads as unknown)
  primaryHostname: z.string().nullable(), // the primary address the page marks (ADR-0037 R14), whatever its DNS state; null when none
  updatedAt: IsoDateTimeSchema,
});
export type AppStackSummaryDto = z.infer<typeof AppStackSummaryDtoSchema>;
/** Work of the platform that holds an application's lock: the page says what it is, nothing else of it (ADR-0038). */
export const APP_STACK_PLATFORM_WORK = ["backups_cleanup"] as const;
export type AppStackPlatformWork = (typeof APP_STACK_PLATFORM_WORK)[number];
export const AppStackDetailDtoSchema = AppStackSummaryDtoSchema.extend({
  templateVersionId: AppEntityIdSchema,
  createdAt: IsoDateTimeSchema,
  activeOperationId: OperationIdSchema.nullable(), // the customer's own operation only: it holds the application, or is a task run waiting for its turn without holding it (ADR-0042)
  platformWork: z.enum(APP_STACK_PLATFORM_WORK).nullable(), // the application is busy with work of the platform
  // what the stored status, the lock and this caller's permissions allow now (appStackAllowedActions); a request can
  // still be refused for a reason of its own; upgrade and rollback also need their target below; [] while an operation
  // holds the application
  allowedActions: z.array(z.enum(APP_STACK_ALLOWED_ACTION_KINDS)),
  outcomeUnknown: z.boolean(), // the stored status is `unknown`: the outcome of an operation is not known (not a stale reading)
  // a container of the shown plan still has the settings of an earlier release of the panel (its last reading said so); only
  // a Reinstall replaces it. False when no reading said so, and for a draft (#172)
  olderSettings: z.boolean(),
  isDatabase: z.boolean(), // the template is a database: what the links of this application call its role (ADR-0039)
  // the template reads the application's own address (HP_APP_HOST, HP_APP_URL; ADR-0036 section 8.13): changing the primary
  // address restarts it with the new one, and the page says so where the address is changed
  readsAddress: z.boolean(),
  // what this caller may change on this application, decided as the routes' guards decide it (a grant or a denial on this one
  // application counts): `update` the private values, the links and the addresses (`app.update`), `control` the tasks
  // (`app.control`). The page offers no button its caller is refused; the routes stay the authority.
  can: z.object({ update: z.boolean(), control: z.boolean() }),
  revisionNumber: z.number().int().positive().nullable(), // desired revision; null for a draft
  // desired plan order; a draft: spec services by key
  components: z.array(
    z.object({
      key: AppStackKeySchema,
      health: AppStackComponentHealthSchema, // effective: stale → unknown, but a stopped application keeps its `stopped` reading (#208)
      healthObservedAt: IsoDateTimeSchema.nullable(),
      dependsOn: z.array(AppStackKeySchema),
      ingress: z.boolean(),
      cpuMilli: z.number().int(),
      memoryBytes: MemoryBytesText,
    }),
  ),
  parameters: z.array(z.object({ key: AppTemplateParameterKeySchema, label: z.string(), value: AppTemplateParameterValueSchema })),
  secretParameters: z.array(
    z.object({
      key: AppTemplateParameterKeySchema,
      label: z.string(),
      required: z.boolean(),
      isSet: z.boolean(),
      version: z.number().int().positive().nullable(),
      setAt: IsoDateTimeSchema.nullable(),
      // Only on a private value the installed version does not declare but the application keeps (an upgrade taken back
      // before create leaves it): the number of the offered version it is kept for (issue #193).
      forUpgradeVersion: z.number().int().positive().optional(),
    }),
  ),
  volumes: z.array(
    z.object({ key: AppStackKeySchema, status: z.enum(APP_STACK_VOLUME_STATUSES), retentionPolicy: z.enum(APP_STACK_RETENTION_POLICIES) }),
  ),
  ingress: z.array(AppStackPlanIngressSchema),
  pathTargets: z.array(AppStackPlanIngressSchema), // ADR-0037: what a path rule may point at now (the plan that runs and the desired one)
  httpAddresses: z.array(SiteDomainSchema).max(MAX_APP_STACK_DOMAINS).optional(), // publication confirms HTTP without an HTTPS redirect
  routesPending: z.boolean(), // ADR-0037: the saved addresses/options are not what the last published route file holds
  cpuMilli: z.number().int().nonnegative(),
  memoryBytes: MemoryBytesText,
  haTier: HaTierSchema.optional(),
  desiredReplicas: z.number().int().min(1).max(32).optional(),
  fencingEpoch: z.number().int().min(1).optional(),
  nodePoolId: z.string().min(1).max(128).nullable().optional(),
  upgrade: z.object({ templateVersionId: AppEntityIdSchema, versionNumber: z.number().int().positive() }).nullable(),
  rollback: z
    .object({ revisionId: AppEntityIdSchema, revisionNumber: z.number().int().positive(), templateVersionNumber: z.number().int().positive() })
    .nullable(),
});
export type AppStackDetailDto = z.infer<typeof AppStackDetailDtoSchema>;
export const AppStackSecretStateDtoSchema = z.object({
  key: AppTemplateParameterKeySchema,
  isSet: z.literal(true),
  version: z.number().int().positive(),
  setAt: IsoDateTimeSchema,
});
export type AppStackSecretStateDto = z.infer<typeof AppStackSecretStateDtoSchema>;
export const AppStackDeploymentDtoSchema = z.object({
  id: AppEntityIdSchema,
  operationId: OperationIdSchema,
  kind: z.enum(APP_STACK_OPERATION_KINDS),
  revisionNumber: z.number().int().positive().nullable(),
  status: AppStackDeploymentStatusSchema,
  problem: z.string().nullable(), // UPPER_SNAKE reason or ErrorCode, never text
  startedAt: IsoDateTimeSchema,
  endedAt: IsoDateTimeSchema.nullable(),
});
export type AppStackDeploymentDto = z.infer<typeof AppStackDeploymentDtoSchema>;
export const AppStackDomainDtoSchema = z.object({
  id: AppEntityIdSchema,
  hostname: z.string(),
  componentKey: AppStackKeySchema,
  port: z.number().int(),
  status: z.enum(DOMAIN_STATUSES),
  certificateStatus: z.enum(CERT_STATUSES),
  certificateProblem: z.string().nullable(),
  certificateExpiresAt: IsoDateTimeSchema.nullable(),
  checkedAt: IsoDateTimeSchema.nullable(), // dns_checked_at
  ...AppStackDomainRoutingDtoShape, // ADR-0037
  removing: z.boolean(), // being removed: it keeps its name until its route is withdrawn, and takes no change (issue #112)
  isPrimary: z.boolean(), // the address a template reads as its own (ADR-0037 R14): at most one, never a redirect, never one being removed
});
export type AppStackDomainDto = z.infer<typeof AppStackDomainDtoSchema>;
export const APP_STACK_DIFF_CHANGES = ["added", "updated", "removed", "unchanged"] as const;
const Change = z.enum(APP_STACK_DIFF_CHANGES);
export const AppStackPlanDiffDtoSchema = z.object({
  planHash: HashSchema, // what upgrade/rollback must echo back
  fromRevisionId: AppEntityIdSchema.nullable(),
  fromVersionNumber: z.number().int().positive().nullable(),
  toTemplateVersionId: AppEntityIdSchema,
  toVersionNumber: z.number().int().positive(),
  newRevision: z.boolean(), // false: deploy would redeploy the desired revision as is
  // `newImageOnData`: the component keeps data (it mounts a volume in either version) and runs another image. A yes or no:
  // never the image, its tag or its digest. False for an added or removed component and for a first deploy (issue #214).
  components: z.array(z.object({ key: AppStackKeySchema, change: Change, restart: z.boolean(), newImageOnData: z.boolean() })),
  volumes: z.array(z.object({ key: AppStackKeySchema, change: Change })), // "removed" = no longer mounted, data kept
  // names only, secrets included (not the ones the customer never sees). `label` is the parameter's own label from the
  // version being moved to (from the version the application has, for a removed one), the key when none names it.
  parameters: z.array(z.object({ key: AppTemplateParameterKeySchema, label: z.string(), change: Change })),
  // upgrade: the required private values the customer types that the new version brings and the application has none
  // of; the upgrade must carry them. Empty for a deploy and a rollback.
  newSecrets: z.array(z.object({ key: AppTemplateParameterKeySchema, label: z.string() })),
  ingress: z.array(z.object({ componentKey: AppStackKeySchema, port: z.number().int(), change: Change })),
  downtime: z.boolean(),
  dataRisk: z.boolean(),
});
export type AppStackPlanDiffDto = z.infer<typeof AppStackPlanDiffDtoSchema>;
export const AppStackLogLineDtoSchema = z.object({
  at: IsoDateTimeSchema.nullable(),
  stream: z.enum(["stdout", "stderr"]),
  text: z.string(),
});
export const AppStackComponentLogsDtoSchema = z.object({ componentKey: AppStackKeySchema, lines: z.array(AppStackLogLineDtoSchema) });
export type AppStackComponentLogsDto = z.infer<typeof AppStackComponentLogsDtoSchema>;
export const AppStackComponentHealthDtoSchema = z.object({
  componentKey: AppStackKeySchema,
  health: AppStackComponentHealthSchema, // effective
  observedAt: IsoDateTimeSchema.nullable(),
  stale: z.boolean(), // the stored observation is older than APP_STACK_HEALTH_STALE_AFTER_MS
  source: z.enum(["tcp", "http", "exec", "running_state"]), // the plan's healthcheck kind; running_state when it declares none
});
export type AppStackComponentHealthDto = z.infer<typeof AppStackComponentHealthDtoSchema>;
