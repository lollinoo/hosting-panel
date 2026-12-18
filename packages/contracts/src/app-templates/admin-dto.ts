import { z } from "zod";
import { AppTemplateIssueSchema } from "./issues.js";
import {
  APP_STACK_HASH_PATTERN,
  APP_STACK_RUN_PROFILES,
  APP_TEMPLATE_CATEGORY_PATTERN,
  APP_TEMPLATE_LIMITS,
  AppStackKeySchema,
  AppTemplateParameterKeySchema,
} from "./limits.js";
import { AppStackPreviewSchema } from "./plan.js";
import { AppTemplateAnyParameterSchema } from "./spec.js";
import { AppEntityIdSchema } from "./stack-ids.js";
import { APP_TEMPLATE_STATES, AppStackComponentHealthSchema, AppStackStatusSchema } from "./stack-status.js";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);
const noControl = (s: string): boolean => !/[\p{Cc}\p{Cs}]/u.test(s);

/** = the 0025 CHECK on app_templates.slug: 2..48 chars. */
export const APP_TEMPLATE_SLUG_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
/** UTF-8 bytes ≤ 65 536 (= parser limit); TextEncoder keeps it browser-safe. */
export const AppTemplateSourceSchema = z
  .string()
  .min(1)
  .refine((s) => new TextEncoder().encode(s).length <= APP_TEMPLATE_LIMITS.sourceBytes, { message: "The template is larger than 64 KiB." });
const TemplateNameSchema = z.string().trim().min(1).max(APP_TEMPLATE_LIMITS.stackName).refine(noControl);
const TemplateDescriptionSchema = z.string().trim().max(APP_TEMPLATE_LIMITS.stackDescription).refine(noControl);
const TemplateCategorySchema = z.string().regex(APP_TEMPLATE_CATEGORY_PATTERN);
const QueryText = z.string().max(256);

// ---- inputs ----
export const ValidateAppTemplateInputSchema = z.object({ source: AppTemplateSourceSchema }).strict();
export type ValidateAppTemplateInput = z.infer<typeof ValidateAppTemplateInputSchema>;
/** name, description and category come from the source header (x-hp-stack); PATCH may change them later. */
export const CreateAppTemplateInputSchema = z
  .object({ slug: z.string().regex(APP_TEMPLATE_SLUG_PATTERN), source: AppTemplateSourceSchema })
  .strict();
export type CreateAppTemplateInput = z.infer<typeof CreateAppTemplateInputSchema>;
export const AddAppTemplateVersionInputSchema = z
  .object({ source: AppTemplateSourceSchema, makeDefault: z.boolean().default(false) })
  .strict();
export type AddAppTemplateVersionInput = z.infer<typeof AddAppTemplateVersionInputSchema>;
export const UpdateAppTemplateInputSchema = z
  .object({
    slug: z.string().regex(APP_TEMPLATE_SLUG_PATTERN).optional(), // not for a built-in template; a clash is slug_taken
    name: TemplateNameSchema.optional(),
    description: TemplateDescriptionSchema.nullable().optional(), // "" and null both store NULL
    category: TemplateCategorySchema.optional(),
    enabled: z.boolean().optional(),
    defaultVersionId: AppEntityIdSchema.optional(),
  })
  .strict()
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), { message: "Nothing to update." });
export type UpdateAppTemplateInput = z.infer<typeof UpdateAppTemplateInputSchema>;
export const ArchiveAppTemplateInputSchema = z.object({}).strict();
/** Query of GET /v1/admin/app-templates; limit/cursor are then read by parsePaginationQuery. Unknown keys → 400. */
export const AdminAppTemplateListQuerySchema = z
  .object({
    state: z.enum(APP_TEMPLATE_STATES).optional(),
    category: TemplateCategorySchema.optional(),
    limit: QueryText.optional(),
    cursor: QueryText.optional(),
  })
  .strict();
export type AdminAppTemplateListQuery = z.infer<typeof AdminAppTemplateListQuerySchema>;
/** A Docker Compose file to read into a draft; the same size bound as a template source (UTF-8 bytes). */
export const ComposeFileSchema = z
  .string()
  .min(1)
  .refine((s) => new TextEncoder().encode(s).length <= APP_TEMPLATE_LIMITS.sourceBytes, { message: "The Compose file is larger than 64 KiB." });
/** Who fills in a secret parameter of the draft: the platform generates it, or the customer types it when installing. */
export const COMPOSE_IMPORT_FILLED_BY = ["platform", "customer"] as const;
export type ComposeImportFilledBy = (typeof COMPOSE_IMPORT_FILLED_BY)[number];
/**
 * What the administrator decides about one parameter of the draft in the import page (#49), by the key the first draft
 * gave it: its label (the rule of a template's label) and, for a secret the platform would generate, who fills it in.
 */
export const ImportComposeParameterSchema = z
  .object({
    key: AppTemplateParameterKeySchema,
    label: z
      .string()
      .min(1)
      .max(APP_TEMPLATE_LIMITS.parameterLabel)
      // A control character or a lone surrogate (\p{Cs}), as the importer refuses them, so no label passes here and fails there.
      .refine(noControl, { message: "A label is plain text." })
      .optional(),
    filledBy: z.enum(COMPOSE_IMPORT_FILLED_BY).optional(),
  })
  .strict();
export type ImportComposeParameter = z.infer<typeof ImportComposeParameterSchema>;
/** Body of POST /v1/admin/app-templates/import-compose. Without name or category the importer reads the file's header comments. */
export const ImportComposeInputSchema = z
  .object({
    compose: ComposeFileSchema,
    name: TemplateNameSchema.optional(),
    category: TemplateCategorySchema.optional(),
    parameters: z
      .array(ImportComposeParameterSchema)
      .max(APP_TEMPLATE_LIMITS.parameters)
      .refine((list) => new Set(list.map((entry) => entry.key)).size === list.length, { message: "A parameter is named once." })
      .optional(),
  })
  .strict();
export type ImportComposeInput = z.infer<typeof ImportComposeInputSchema>;

// ---- responses ----
export const AppTemplateValidationDtoSchema = z.object({
  valid: z.boolean(),
  issues: z.array(AppTemplateIssueSchema), // [] when valid; sorted, ≤ 50
  parameters: z.array(AppTemplateAnyParameterSchema), // all of spec.parameters (customer:false and secret too); [] when invalid
  preview: AppStackPreviewSchema.nullable(), // null when invalid
});
export type AppTemplateValidationDto = z.infer<typeof AppTemplateValidationDtoSchema>;

/** What the importer did with one part of the file: kept with a remark, changed, left out, or refused. */
export const COMPOSE_IMPORT_LEVELS = ["info", "changed", "dropped", "refused"] as const;
export type ComposeImportLevel = (typeof COMPOSE_IMPORT_LEVELS)[number];
export const COMPOSE_IMPORT_REPORT_MAX = 200;
export const ComposeImportNoteDtoSchema = z
  .object({
    level: z.enum(COMPOSE_IMPORT_LEVELS),
    /** A fixed code of the importer (IMAGE_PINNED, PORTS_DROPPED, KEY_UNKNOWN, ...). */
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    /** Where in the file, as formatTemplatePath writes it; "" = the whole file. */
    path: z.string().max(512),
    /** Fixed English; never echoes a value of the file. */
    message: z.string().min(1).max(600),
  })
  .strict();
export type ComposeImportNoteDto = z.infer<typeof ComposeImportNoteDtoSchema>;
/** Nothing is stored: the administrator reviews the draft and saves it through the template routes, which validate again. */
export const ComposeImportDtoSchema = z
  .object({
    /** The draft HCP-STACK/v2 source; null when one refusal is in the report. */
    source: AppTemplateSourceSchema.nullable(),
    report: z.array(ComposeImportNoteDtoSchema).max(COMPOSE_IMPORT_REPORT_MAX),
    /** The validator's verdict on the draft, as POST validate gives it; null without a draft. */
    validation: AppTemplateValidationDtoSchema.nullable(),
  })
  .strict();
export type ComposeImportDto = z.infer<typeof ComposeImportDtoSchema>;

export const AdminAppTemplateSummaryDtoSchema = z.object({
  id: AppEntityIdSchema,
  slug: z.string(),
  name: z.string(),
  category: z.string(),
  description: z.string().nullable(),
  builtIn: z.boolean(),
  enabled: z.boolean(),
  archivedAt: IsoDateTimeSchema.nullable(),
  state: z.enum(APP_TEMPLATE_STATES),
  defaultVersionId: AppEntityIdSchema.nullable(),
  defaultVersionNumber: z.number().int().positive().nullable(),
  installations: z.number().int().nonnegative(), // non-deleted stacks on any version
  componentCount: z.number().int().nonnegative(), // of the default version (display figures)
  hasIngress: z.boolean(),
  hasVolumes: z.boolean(),
  updatedAt: IsoDateTimeSchema,
});
export type AdminAppTemplateSummaryDto = z.infer<typeof AdminAppTemplateSummaryDtoSchema>;
export const AdminAppTemplateVersionSummaryDtoSchema = z.object({
  id: AppEntityIdSchema,
  versionNumber: z.number().int().positive(),
  specHash: z.string().regex(APP_STACK_HASH_PATTERN),
  createdAt: IsoDateTimeSchema,
  installations: z.number().int().nonnegative(),
});
export const AdminAppTemplateDetailDtoSchema = AdminAppTemplateSummaryDtoSchema.extend({
  createdAt: IsoDateTimeSchema,
  versions: z.array(AdminAppTemplateVersionSummaryDtoSchema), // version_number DESC
});
export type AdminAppTemplateDetailDto = z.infer<typeof AdminAppTemplateDetailDtoSchema>;
export const AdminAppTemplateVersionCreatedDtoSchema = z.object({
  template: AdminAppTemplateDetailDtoSchema,
  versionId: AppEntityIdSchema,
  versionNumber: z.number().int().positive(),
  created: z.boolean(), // false: same source and spec hash as the latest, nothing stored
});
export type AdminAppTemplateVersionCreatedDto = z.infer<typeof AdminAppTemplateVersionCreatedDtoSchema>;
/** The stored source re-validated with today's validator: an old version may now be invalid. */
export const AdminAppTemplateVersionDtoSchema = z.object({
  id: AppEntityIdSchema,
  templateId: AppEntityIdSchema,
  versionNumber: z.number().int().positive(),
  specHash: z.string().regex(APP_STACK_HASH_PATTERN),
  createdAt: IsoDateTimeSchema,
  source: z.string(),
  valid: z.boolean(),
  issues: z.array(AppTemplateIssueSchema),
  parameters: z.array(AppTemplateAnyParameterSchema),
  preview: AppStackPreviewSchema.nullable(),
});
export type AdminAppTemplateVersionDto = z.infer<typeof AdminAppTemplateVersionDtoSchema>;
export const ADMIN_APP_TEMPLATE_USAGE_MAX = 200;
export const AdminAppTemplateUsageDtoSchema = z.object({
  templateId: AppEntityIdSchema,
  // ORDER BY organization name, stack name, id; ≤ ADMIN_APP_TEMPLATE_USAGE_MAX
  stacks: z.array(
    z.object({
      id: AppEntityIdSchema,
      name: z.string(),
      organizationId: z.string(),
      organizationName: z.string(),
      versionNumber: z.number().int().positive(),
      status: AppStackStatusSchema,
    }),
  ),
  truncated: z.boolean(), // more than ADMIN_APP_TEMPLATE_USAGE_MAX non-deleted stacks exist
});
export type AdminAppTemplateUsageDto = z.infer<typeof AdminAppTemplateUsageDtoSchema>;
export const ADMIN_APP_STACKS_MAX = 200;
/**
 * Query of GET /v1/admin/app-stacks (#172): `olderSettings=true` lists only the applications that still run with the
 * settings of an earlier release of the panel, chosen before the cap above is applied; `false` is the whole list. Any
 * other value is refused. Other keys are ignored, as the list has always ignored them.
 */
export const AdminAppStacksQuerySchema = z.object({ olderSettings: z.enum(["true", "false"]).optional() });
export type AdminAppStacksQuery = z.infer<typeof AdminAppStacksQuerySchema>;
/** The administrator's «Applicazioni» list: every customer's live application stacks, read-only. No secret, no parameter value, no plan. */
export const AdminAppStacksDtoSchema = z.object({
  // non-deleted stacks of every organization; ORDER BY organization name, stack name, id; ≤ ADMIN_APP_STACKS_MAX
  stacks: z.array(
    z.object({
      id: AppEntityIdSchema,
      name: z.string(),
      organizationName: z.string(),
      templateId: AppEntityIdSchema,
      templateName: z.string(),
      versionNumber: z.number().int().positive(),
      status: AppStackStatusSchema,
      primaryHostname: z.string().nullable(), // the primary address the page marks (ADR-0037 R14), whatever its DNS state; null when none
      olderSettings: z.boolean(), // a container still has the settings of an earlier release of the panel (#172)
      // Admin-only infrastructure placement metadata; never exposed on tenant-facing stack DTOs.
      hostId: EntityIdSchema.optional(),
      hostHostname: z.string().min(1).optional(),
      nodePoolId: EntityIdSchema.nullable().optional(),
      faultDomainName: z.string().min(1).nullable().optional(),
    }),
  ),
  truncated: z.boolean(), // more than ADMIN_APP_STACKS_MAX live stacks exist
});
export type AdminAppStacksDto = z.infer<typeof AdminAppStacksDtoSchema>;
/** One application for the administrator (ADR-0041): the row of the list, its customer and its components. No secret, no parameter value, no plan. */
export const AdminAppStackDtoSchema = z.object({
  id: AppEntityIdSchema,
  name: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  templateId: AppEntityIdSchema,
  templateName: z.string(),
  versionNumber: z.number().int().positive(),
  status: AppStackStatusSchema,
  primaryHostname: z.string().nullable(), // the primary address, as in the list
  olderSettings: z.boolean(), // same rule as the list
  // the customer's page order (desired plan order; a draft: spec services by key)
  // health effective: stale → unknown; profile: only a standard component can be recreated (its root is writable)
  components: z.array(z.object({ key: AppStackKeySchema, health: AppStackComponentHealthSchema, profile: z.enum(APP_STACK_RUN_PROFILES) })),
  // the volumes whose files the administrator may open (ADR-0045): the present ones, by key; never a Docker name
  volumes: z.array(z.object({ key: AppStackKeySchema }).strict()),
  // Admin-only infrastructure placement metadata; never exposed on tenant-facing stack DTOs.
  hostId: EntityIdSchema.optional(),
  hostHostname: z.string().min(1).optional(),
  nodePoolId: EntityIdSchema.nullable().optional(),
  faultDomainName: z.string().min(1).nullable().optional(),
});
export type AdminAppStackDto = z.infer<typeof AdminAppStackDtoSchema>;

/** The recreation of one component (#352): the administrator types the component's own key, as the page asks. */
export const AdminAppStackRecreateRequestSchema = z.object({ confirmComponentKey: AppStackKeySchema }).strict();
export type AdminAppStackRecreateRequest = z.infer<typeof AdminAppStackRecreateRequestSchema>;
/** What the route answers: the operation to follow. No container id, no path. */
export const AdminAppStackRecreateAcceptedDtoSchema = z
  .object({ stackId: AppEntityIdSchema, componentKey: AppStackKeySchema, operationId: z.string().min(1).max(128) })
  .strict();
export type AdminAppStackRecreateAcceptedDto = z.infer<typeof AdminAppStackRecreateAcceptedDtoSchema>;
