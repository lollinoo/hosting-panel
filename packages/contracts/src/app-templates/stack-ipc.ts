import { z } from "zod";
import { TerminalPromptNameSchema, TerminalSessionIdSchema } from "../admin-terminal.js";
import type { ErrorCode } from "../errors.js";
import { AppStackUpstreamBindSchema } from "../ipc-schemas.js";
import { APP_STACK_IMAGE_LOOKUP_MAX_LENGTH, APP_STACK_IMAGE_LOOKUP_PATTERN, APP_STACK_PLAN_IMAGE_PATTERN } from "./images.js";
import {
  APP_STACK_DIGEST_PATTERN,
  APP_STACK_HASH_PATTERN,
  APP_TEMPLATE_LIMITS,
  AppStackKeySchema,
  AppStackPortSchema,
  AppTemplateParameterKeySchema,
} from "./limits.js";
import { ApprovedStackPlanSchema } from "./plan.js";
import { AppStackRegistryAuthSchema } from "./registry-logins.js";
import { AppEntityIdSchema, AppForeignIdSchema } from "./stack-ids.js";
import { MAX_APP_STACK_DOMAINS } from "./stack-operations.js";
import { AppStackHostRouteSchema } from "./stack-routing.js";
import { APP_STACK_PROCESS_MARK_PATTERN, appStackTaskArgvProblem } from "./text.js";

/** Chars of one secret file (= setAppStackSecretTransactional bound). */
export const APP_STACK_SECRET_CONTENT_MAX_CHARS = 16_384;
/** Chars a new secret value needs: the log reader masks no shorter value, so it refuses the read of a component that
 *  holds one (= the executor's APP_STACK_LOG_MASK_MIN_LENGTH). Stored values are not held to it: they still start. */
export const APP_STACK_SECRET_MIN_LENGTH = 6;
/** Lines per log read (= ServiceLogsIpcRequestSchema tail bound). */
export const APP_STACK_LOG_TAIL_MAX = 500;
/** Label io.hostingpanel.network_role of the stack networks. Never site_internal / site_edge. */
export const APP_STACK_NETWORK_ROLES = ["app_internal", "app_edge"] as const;
export type AppStackNetworkRole = (typeof APP_STACK_NETWORK_ROLES)[number];

/** details[0].reason of every executor refusal of the stack routes. Eleven names are in APP_STACK_REASONS. */
export const APP_STACK_EXECUTOR_REASONS = [
  "STACK_PLAN_INVALID",
  "STACK_PLAN_HASH_MISMATCH",
  "STACK_IMAGE_NOT_ALLOWED",
  "STACK_IMAGE_PULL_FAILED",
  "STACK_IMAGE_DIGEST_MISMATCH",
  "STACK_IMAGE_MISSING",
  "STACK_IMAGE_VOLUME_UNCOVERED",
  "STACK_SECRET_MISSING",
  "STACK_NAMESPACE_CONFLICT",
  "STACK_COMPONENT_NOT_READY",
  "STACK_VOLUME_IN_USE",
  "STACK_BUSY",
  "STACK_UNSUPPORTED_FEATURE",
  "STACK_NETWORK_RANGE_FULL",
] as const;
export type AppStackExecutorReason = (typeof APP_STACK_EXECUTOR_REASONS)[number];
export const AppStackExecutorReasonSchema = z.enum(APP_STACK_EXECUTOR_REASONS);
export const APP_STACK_EXECUTOR_REASON_CODES: Readonly<Record<AppStackExecutorReason, ErrorCode>> = Object.freeze({
  STACK_PLAN_INVALID: "VALIDATION_ERROR", // schema/refine failure, image or entry not in the plan, route not in plan.ingress
  STACK_PLAN_HASH_MISMATCH: "HOST_POLICY_DENIED", // computeAppStackPlanHash(plan) !== plan.planHash
  STACK_IMAGE_NOT_ALLOWED: "HOST_POLICY_DENIED", // appStackPlanImageProblems non-empty, or a missing image's registry not public
  STACK_IMAGE_PULL_FAILED: "DOCKER_ENGINE_UNAVAILABLE", // pull HTTP error or "error" line in the 200 stream
  STACK_IMAGE_DIGEST_MISMATCH: "HOST_POLICY_DENIED", // local image has no RepoDigests entry for the plan digest
  STACK_IMAGE_MISSING: "NOT_FOUND", // image not local (create, or pull with pullMissingImages false)
  STACK_IMAGE_VOLUME_UNCOVERED: "HOST_POLICY_DENIED", // the image declares a folder (Config.Volumes) that no mount of a component using it sits at (#98)
  STACK_SECRET_MISSING: "VALIDATION_ERROR", // a (parameterKey, version) the component pins has no content entry
  STACK_NAMESPACE_CONFLICT: "HOST_POLICY_DENIED", // a derived name or a stack_id label belongs to something not ours
  STACK_COMPONENT_NOT_READY: "RESOURCE_LOCKED", // needed resource missing, dependency or route target not running, other plan
  STACK_VOLUME_IN_USE: "RESOURCE_LOCKED", // volume delete answered 409
  STACK_BUSY: "RESOURCE_LOCKED", // a task, a backup, a restore or another mutating call for this stack is running in this executor
  STACK_UNSUPPORTED_FEATURE: "VALIDATION_ERROR", // route host with source "manual" or a redirectTo
  STACK_NETWORK_RANGE_FULL: "HOST_POLICY_DENIED", // no free block is left in the range of the site and application networks (#99); sites raise it too
});

/**
 * The one more error detail of a refusal of the create call that raised it before its first removal or create: the
 * executor changed nothing for this call (#111). Never a reason, never shown to a customer.
 */
export const APP_STACK_REFUSED_BEFORE_CHANGE = Object.freeze({ field: "stage", message: "before_change" } as const);

/** C0 controls but tab and line breaks, and unpaired surrogates: 6 bytes each in JSON, so the start body stays < 1 MiB. */
// eslint-disable-next-line no-control-regex
const SECRET_FORBIDDEN_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\p{Cs}]/u;
export const AppStackSecretFileContentSchema = z
  .object({
    parameterKey: AppTemplateParameterKeySchema,
    version: z.number().int().min(1).max(APP_TEMPLATE_LIMITS.secretVersionMax),
    content: z
      .string()
      .min(1)
      .max(APP_STACK_SECRET_CONTENT_MAX_CHARS)
      .refine((v) => !SECRET_FORBIDDEN_CHARACTER.test(v), "Secret contains a control character or an unpaired surrogate")
      // An image's entry script may export the file as a variable (X_FILE -> X): the text rule of environment values.
      .refine((v) => !APP_STACK_PROCESS_MARK_PATTERN.test(v), "Secret contains the mark of a platform feature"),
  })
  .strict();
export type AppStackSecretFileContent = z.infer<typeof AppStackSecretFileContentSchema>;
/** Transient: start/restart, and create for environment secrets; never persisted, logged or echoed. */
export const AppStackSecretFileContentsSchema = z
  .array(AppStackSecretFileContentSchema)
  .max(APP_TEMPLATE_LIMITS.secretParameters)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach(({ parameterKey }, index) => {
      if (seen.has(parameterKey)) ctx.addIssue({ code: "custom", path: [index, "parameterKey"], message: "Duplicate secret entry" });
      seen.add(parameterKey);
    });
  });

/** prepare. */
export const AppStackPlanIpcRequestSchema = z.object({ plan: ApprovedStackPlanSchema }).strict();
export type AppStackPlanIpcRequest = z.infer<typeof AppStackPlanIpcRequestSchema>;
/** create. `secretContents` is sent only for a plan with environment secrets (version 2): one entry per secret the
 *  environment of some component references. Transient like `secretFileContents`: never persisted, logged or echoed.
 *  `recreate` names one component: only it is replaced, even when current, and no other container is touched (#352). */
export const AppStackCreateIpcRequestSchema = z
  .object({
    plan: ApprovedStackPlanSchema,
    secretContents: AppStackSecretFileContentsSchema.optional(),
    recreate: AppStackKeySchema.optional(),
    upstreamBindings: z.array(AppStackUpstreamBindSchema).max(32).optional(),
  })
  .strict();
export type AppStackCreateIpcRequest = z.infer<typeof AppStackCreateIpcRequestSchema>;
/** Tag to digest for the Compose importer and for the test of a registry login: "[registry/]repository[:tag]", no digest,
 *  no credentials in the name. `registryAuth` is the login of that image's registry host (ADR-0036 §8.12), sent only when
 *  the administrator has stored one; the executor refuses one whose host is not the image's. */
export const AppStackImageResolveIpcRequestSchema = z
  .object({
    image: z.string().min(1).max(APP_STACK_IMAGE_LOOKUP_MAX_LENGTH).regex(APP_STACK_IMAGE_LOOKUP_PATTERN),
    registryAuth: AppStackRegistryAuthSchema.optional(),
  })
  .strict();
export type AppStackImageResolveIpcRequest = z.infer<typeof AppStackImageResolveIpcRequestSchema>;
export const AppStackImageResolveIpcResultSchema = z
  .object({
    image: z.string().min(1).max(APP_STACK_IMAGE_LOOKUP_MAX_LENGTH).regex(APP_STACK_IMAGE_LOOKUP_PATTERN),
    /** The registry's digest of that reference (the index digest of a multi-platform image). */
    digest: z.string().regex(APP_STACK_DIGEST_PATTERN),
  })
  .strict();
export type AppStackImageResolveIpcResult = z.infer<typeof AppStackImageResolveIpcResultSchema>;
/** pull. `registryAuth` is the login of the image's registry host, sent only when the administrator has stored one. It is
 *  transient like `secretFileContents`: never persisted, logged or echoed, and it never joins the plan. */
export const AppStackPullIpcRequestSchema = z
  .object({ plan: ApprovedStackPlanSchema, image: z.string().regex(APP_STACK_PLAN_IMAGE_PATTERN), registryAuth: AppStackRegistryAuthSchema.optional() })
  .strict();
export type AppStackPullIpcRequest = z.infer<typeof AppStackPullIpcRequestSchema>;
/** start, restart. */
export const AppStackComponentIpcRequestSchema = z
  .object({ plan: ApprovedStackPlanSchema, componentKey: AppStackKeySchema, secretFileContents: AppStackSecretFileContentsSchema })
  .strict();
export type AppStackComponentIpcRequest = z.infer<typeof AppStackComponentIpcRequestSchema>;
/** unpublish. */
export const AppStackRefIpcRequestSchema = z.object({ stackId: AppEntityIdSchema, organizationId: AppForeignIdSchema }).strict();
export type AppStackRefIpcRequest = z.infer<typeof AppStackRefIpcRequestSchema>;
/**
 * The command of one component that checks its health by one (ADR-0036 section 2.12), as the API reads it from the
 * validated template version of the installed revision. It carries the component, the arguments exactly as they are run
 * (the rule of the command of a task: the executor checks them again) and the interval, which the executor keeps: at
 * most one run per container at a time, none sooner than the interval after the last one started. The timeout stays
 * in the label of the container.
 */
export const AppStackHealthCommandSchema = z
  .object({
    componentKey: AppStackKeySchema,
    command: z
      .array(z.string())
      .max(APP_TEMPLATE_LIMITS.argvItems)
      .refine((argv) => appStackTaskArgvProblem(argv) === null),
    intervalSeconds: z.number().int().min(APP_TEMPLATE_LIMITS.healthIntervalMin).max(APP_TEMPLATE_LIMITS.healthIntervalMax),
  })
  .strict();
export type AppStackHealthCommand = z.infer<typeof AppStackHealthCommandSchema>;
/**
 * status: a read, sent as a POST for it carries the commands (no read of the stack has a body). Without
 * `healthCommands` it is the request of an application that checks by no command.
 */
export const AppStackStatusIpcRequestSchema = AppStackRefIpcRequestSchema.extend({
  healthCommands: z
    .array(AppStackHealthCommandSchema)
    .max(APP_TEMPLATE_LIMITS.services)
    .refine((commands) => new Set(commands.map((command) => command.componentKey)).size === commands.length, "Duplicate component key")
    .optional(),
}).strict();
export type AppStackStatusIpcRequest = z.infer<typeof AppStackStatusIpcRequestSchema>;
/** The keys of the applied plan's components in plan order. A hint for the order of a stop or a remove only: it never
 *  selects what is touched, and a key that names no container is ignored. */
const AppStackOrderSchema = z
  .array(AppStackKeySchema)
  .min(1)
  .max(APP_TEMPLATE_LIMITS.services)
  .refine((keys) => new Set(keys).size === keys.length, "Duplicate component key");
/** stop: every container, by reverse position in `order` when it is given. */
export const AppStackStopIpcRequestSchema = AppStackRefIpcRequestSchema.extend({ order: AppStackOrderSchema.optional() }).strict();
export type AppStackStopIpcRequest = z.infer<typeof AppStackStopIpcRequestSchema>;
export const AppStackRemoveIpcRequestSchema = AppStackRefIpcRequestSchema.extend({
  removeVolumes: z.boolean(),
  order: AppStackOrderSchema.optional(),
}).strict();
export type AppStackRemoveIpcRequest = z.infer<typeof AppStackRemoveIpcRequestSchema>;
/** Upgrade/rollback cleanup: only these containers; the keys need not be in the plan. */
export const AppStackComponentsRemoveIpcRequestSchema = z
  .object({
    plan: ApprovedStackPlanSchema,
    componentKeys: z
      .array(AppStackKeySchema)
      .min(1)
      .max(APP_TEMPLATE_LIMITS.services)
      .refine((keys) => new Set(keys).size === keys.length, "Duplicate component key"),
  })
  .strict();
export type AppStackComponentsRemoveIpcRequest = z.infer<typeof AppStackComponentsRemoveIpcRequestSchema>;
export const AppStackLogsIpcRequestSchema = AppStackRefIpcRequestSchema.extend({
  componentKey: AppStackKeySchema,
  tail: z.number().int().min(1).max(APP_STACK_LOG_TAIL_MAX),
}).strict();
export type AppStackLogsIpcRequest = z.infer<typeof AppStackLogsIpcRequestSchema>;
/**
 * Opens a terminal in one component (ADR-0041): no container name, no user and no command; the executor derives and checks them.
 * The prompt's name is only what the shell prints before the path (ADR-0046).
 */
export const AppStackTerminalOpenIpcRequestSchema = AppStackRefIpcRequestSchema.extend({
  sessionId: TerminalSessionIdSchema,
  componentKey: AppStackKeySchema,
  promptName: TerminalPromptNameSchema,
}).strict();
export type AppStackTerminalOpenIpcRequest = z.infer<typeof AppStackTerminalOpenIpcRequestSchema>;
export const AppStackRouteWireSchema = z
  .object({
    componentKey: AppStackKeySchema,
    internalPort: AppStackPortSchema,
    hosts: z.array(AppStackHostRouteSchema).min(1).max(MAX_APP_STACK_DOMAINS),
  })
  .strict();
export type AppStackRouteWire = z.infer<typeof AppStackRouteWireSchema>;
/** The full route set of the stack; [] equals unpublish. */
export const AppStackRoutesIpcRequestSchema = z
  .object({ plan: ApprovedStackPlanSchema, routes: z.array(AppStackRouteWireSchema).max(APP_TEMPLATE_LIMITS.ingress) })
  .strict()
  .superRefine(({ routes }, ctx) => {
    const pairs = new Set<string>();
    const hostnames = new Set<string>();
    let total = 0;
    routes.forEach((route, index) => {
      const pair = `${route.componentKey}:${String(route.internalPort)}`;
      if (pairs.has(pair)) ctx.addIssue({ code: "custom", path: ["routes", index], message: "Duplicate route" });
      pairs.add(pair);
      route.hosts.forEach(({ hostname }, hostIndex) => {
        if (hostnames.has(hostname)) {
          ctx.addIssue({ code: "custom", path: ["routes", index, "hosts", hostIndex, "hostname"], message: "Duplicate hostname" });
        }
        hostnames.add(hostname);
      });
      total += route.hosts.length;
    });
    if (total > MAX_APP_STACK_DOMAINS) ctx.addIssue({ code: "custom", path: ["routes"], message: "Too many hostnames" });
  });
export type AppStackRoutesIpcRequest = z.infer<typeof AppStackRoutesIpcRequestSchema>;

export const AppStackPullIpcResultSchema = z
  .object({ image: z.string().regex(APP_STACK_PLAN_IMAGE_PATTERN), pulled: z.boolean() })
  .strict();
export type AppStackPullIpcResult = z.infer<typeof AppStackPullIpcResultSchema>;
export const AppStackPrepareIpcResultSchema = z
  .object({
    networks: z
      .array(z.object({ role: z.enum(APP_STACK_NETWORK_ROLES), created: z.boolean() }).strict())
      .max(APP_STACK_NETWORK_ROLES.length),
    /** Plan order. */
    volumes: z
      .array(z.object({ volumeKey: AppStackKeySchema, created: z.boolean() }).strict())
      .max(APP_TEMPLATE_LIMITS.volumes),
  })
  .strict();
export type AppStackPrepareIpcResult = z.infer<typeof AppStackPrepareIpcResultSchema>;
export const APP_STACK_CREATE_OUTCOMES = ["created", "replaced", "unchanged"] as const;
export const AppStackCreateIpcResultSchema = z
  .object({
    /** Plan order. */
    components: z
      .array(z.object({ componentKey: AppStackKeySchema, outcome: z.enum(APP_STACK_CREATE_OUTCOMES) }).strict())
      .max(APP_TEMPLATE_LIMITS.services),
    /** Keys no longer in the plan, ascending. */
    removedComponents: z.array(AppStackKeySchema).max(64),
  })
  .strict();
export type AppStackCreateIpcResult = z.infer<typeof AppStackCreateIpcResultSchema>;
export const APP_STACK_COMPONENT_OUTCOMES = ["started", "already_running", "restarted"] as const;
export const AppStackComponentActionIpcResultSchema = z
  .object({ componentKey: AppStackKeySchema, outcome: z.enum(APP_STACK_COMPONENT_OUTCOMES) })
  .strict();
export type AppStackComponentActionIpcResult = z.infer<typeof AppStackComponentActionIpcResultSchema>;
export const AppStackStopIpcResultSchema = z
  .object({
    /** Stop order. */
    components: z
      .array(z.object({ componentKey: AppStackKeySchema, outcome: z.enum(["stopped", "already_stopped"]) }).strict())
      .max(64),
  })
  .strict();
export type AppStackStopIpcResult = z.infer<typeof AppStackStopIpcResultSchema>;
export const AppStackRoutesIpcResultSchema = z
  .object({
    routeCount: z.number().int().min(0).max(APP_TEMPLATE_LIMITS.ingress),
    /** Ascending. */
    hostnames: z.array(z.string().min(1).max(253)).max(MAX_APP_STACK_DOMAINS),
    /** The file was written or removed. */
    changed: z.boolean(),
  })
  .strict();
export type AppStackRoutesIpcResult = z.infer<typeof AppStackRoutesIpcResultSchema>;
export const AppStackComponentsRemoveIpcResultSchema = z
  .object({
    /** Keys actually removed, ascending (absent ones skipped). */
    removedComponents: z.array(AppStackKeySchema).max(APP_TEMPLATE_LIMITS.services),
  })
  .strict();
export type AppStackComponentsRemoveIpcResult = z.infer<typeof AppStackComponentsRemoveIpcResultSchema>;
export const AppStackRemoveIpcResultSchema = z
  .object({
    removedComponents: z.array(AppStackKeySchema).max(64),
    removedNetworks: z.array(z.enum(APP_STACK_NETWORK_ROLES)).max(APP_STACK_NETWORK_ROLES.length),
    removedVolumes: z.array(AppStackKeySchema).max(64),
    retainedVolumes: z.array(AppStackKeySchema).max(64),
  })
  .strict();
export type AppStackRemoveIpcResult = z.infer<typeof AppStackRemoveIpcResultSchema>;

export const APP_STACK_CONTAINER_STATES = ["created", "running", "restarting", "exited", "dead"] as const;
/** A running component without a health check is healthy; starting/unknown/missing are the API's judgement. */
export const APP_STACK_OBSERVED_HEALTH = ["healthy", "unhealthy", "stopped"] as const;
export const APP_STACK_PROBE_OUTCOMES = ["passed", "failed", "none", "not_run"] as const;
export const AppStackComponentObservationSchema = z
  .object({
    componentKey: AppStackKeySchema,
    state: z.enum(APP_STACK_CONTAINER_STATES),
    health: z.enum(APP_STACK_OBSERVED_HEALTH),
    /**
     * What the health check said. `not_run` is a container that is not running, and also a running one whose command
     * check has not finished its first run: it is then `unhealthy` and no failure (the API reads it as not known yet, #365).
     */
    probe: z.enum(APP_STACK_PROBE_OUTCOMES),
    /** Label app_component_hash; null when malformed. */
    componentHash: z.string().regex(APP_STACK_HASH_PATTERN).nullable(),
    /** Label app_revision_id: the revision that created the container. */
    revisionId: AppEntityIdSchema.nullable(),
    startedAt: z.string().datetime({ offset: true }).nullable(),
    restartCount: z.number().int().min(0),
    exitCode: z.number().int().nullable(),
    oomKilled: z.boolean(),
    /**
     * False only when the container was built by an earlier release of the container builder (no version label, or a
     * lower number): it keeps those settings until the next create (#172). A container of a newer builder reads true.
     * Never the label's value. Absent from an older answer, which says nothing about it.
     */
    bodyCurrent: z.boolean().optional(),
  })
  .strict();
export type AppStackComponentObservation = z.infer<typeof AppStackComponentObservationSchema>;
export const AppStackStatusIpcResultSchema = z
  .object({
    stackId: AppEntityIdSchema,
    observedAt: z.string().datetime({ offset: true }),
    /** Observed containers only, by componentKey ascending. */
    components: z.array(AppStackComponentObservationSchema).max(64),
    networks: z.object({ internal: z.boolean(), edge: z.boolean() }).strict(),
    /** Observed volume keys, ascending. */
    volumes: z.array(AppStackKeySchema).max(64),
    routes: z
      .object({ published: z.boolean(), hostnames: z.array(z.string().min(1).max(253)).max(MAX_APP_STACK_DOMAINS) })
      .strict(),
    /** A call of the executor is changing this stack now, so what is seen may be half done. Absent from an older answer. */
    changing: z.boolean().optional(),
  })
  .strict();
export type AppStackStatusIpcResult = z.infer<typeof AppStackStatusIpcResultSchema>;
/**
 * The size of the writable layer of each container of a stack (issue #47), by component key. `writableBytes` is
 * what the Engine reports as `SizeRw`, or null when it did not report one. A container id never crosses the wire.
 */
export const AppStackWritableSizesIpcResultSchema = z
  .object({
    /** Own containers only, by componentKey ascending. */
    components: z
      .array(z.object({ componentKey: AppStackKeySchema, writableBytes: z.number().int().min(0).nullable() }).strict())
      .max(64),
  })
  .strict();
export type AppStackWritableSizesIpcResult = z.infer<typeof AppStackWritableSizesIpcResultSchema>;
export const AppStackLogLineWireSchema = z
  .object({
    at: z.string().nullable(),
    stream: z.enum(["stdout", "stderr"]),
    /** 2000-char lines plus masking growth. */
    text: z.string().max(4_096),
  })
  .strict();
export type AppStackLogLineWire = z.infer<typeof AppStackLogLineWireSchema>;
export const AppStackLogsIpcResultSchema = z.array(AppStackLogLineWireSchema).max(APP_STACK_LOG_TAIL_MAX);
