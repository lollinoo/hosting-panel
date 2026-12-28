import { ArchiveChunk, ArchiveImportSchema, AgeRecipientSchema, OwnerArchiveSchema, CloudBackupTargetSchema } from "./cloud-backup.js";
import { z } from "zod";
import { ApprovedStackPlanSchema } from "./app-templates/plan.js";
import { WireguardPublicKeySchema } from "./nodes.js";
import { SharedReadinessReportSchema } from "./pools.js";
import { CERT_CHALLENGES, CERT_PROBLEMS } from "./site-domains.js";
import { TLS_FINGERPRINT_PATTERN, TLS_VERSION_ID_PATTERN } from "./tls-certificates.js";
import { SNI_VIOLATIONS } from "./tls-sni.js";
import { DNS_PROVIDERS, refineDnsCredentials } from "./dns-provider.js";
import { HOST_DISK_PATHS, PANEL_CONTAINERS } from "./admin-health.js";
import { NOTIFICATION_AUDIENCES, NOTIFICATION_MAX_EVENTS, NotificationEventSchema } from "./notifications.js";
import { FIREWALL_MAX_BLOCKS_PER_FAMILY, FIREWALL_PORT_NAMES } from "./admin-firewall.js";
import { TERMINAL_INPUT_MAX_BYTES, TerminalPromptNameSchema, TerminalSessionIdSchema, type TerminalEndReason } from "./admin-terminal.js";
import { AppEntityIdSchema, AppForeignIdSchema } from "./app-templates/stack-ids.js";
import {
  MYSQL_NATIVE_PASSWORD_HASH_PATTERN,
  SITE_DATABASE_CUSTOM_NAME_PATTERN,
  SITE_DATABASE_NAME_PATTERN,
  SITE_DATABASE_SIGNON_USER_PATTERN,
} from "./site-databases.js";
import {
  SITE_FILE_BATCH_MAX,
  SITE_FILE_CHUNK_BYTES,
  SITE_FILE_SEGMENT_MAX_BYTES,
  SiteFileChunkBase64Schema,
  SiteFileEntrySchema,
  SiteFileItemPathSchema,
  SiteFilePathSchema,
  SiteFileUploadIdSchema,
} from "./site-files.js";
import { PhpSettingsSchema } from "./php-settings.js";
import { SiteTypeKeySchema } from "./site-types/keys.js";
import { APP_FOREIGN_ID_PATTERN, APP_STACK_ID_PATTERN, APP_TEMPLATE_LIMITS, AppStackKeySchema } from "./app-templates/limits.js";
import {
  BrandingEmailKindSchema,
  BRANDING_LOCALES,
  EMAIL_CHANGE_MAIL_KINDS,
  PanelMailBrandingSchema,
} from "./branding.js";
import {
  MailFailureDtoSchema,
  MailRelayHostSchema,
  MailSenderDomainSchema,
  MailRelayPasswordSchema,
  MailRelayPortSchema,
  MailRelayUsernameSchema,
  MailTestResultDtoSchema,
} from "./mail-relay.js";
import {
  HostDaemonStatusSchema,
  RuntimeBackendSchema,
  SECRET_KEY_PATTERN,
  SecretKeySchema,
  findPlaintextSecretKeys,
  findUnsafeDockerInputFields,
} from "./resources.js";

import { VOLUME_SUFFIX_PATTERN, validateServiceVolumeMount } from "./service-volume-mount.js";
export * from "./service-volume-mount.js";

// Docker Executor IPC Wire Schemas
export const PortBindingWireSchema = z.object({
  containerPort: z.number().int().min(1).max(65535),
  hostPort: z.number().int().min(1).max(65535).optional(),
});
export type PortBindingWire = z.infer<typeof PortBindingWireSchema>;

export const ServiceVolumeMountWireSchema = z
  .object({
    volumeSuffix: z.string().regex(VOLUME_SUFFIX_PATTERN),
    containerPath: z.string().min(2).max(512),
    readOnly: z.boolean().optional(),
  })
  .superRefine((mount, ctx) => {
    const check = validateServiceVolumeMount(mount);
    if (!check.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: check.reason,
        path: ["containerPath"],
      });
    }
  });
export type ServiceVolumeMountWire = z.infer<typeof ServiceVolumeMountWireSchema>;

export const SiteHostRouteSchema = z.object({
  hostname: z.string().min(1).max(253),
  tls: z.boolean(),
  httpsRedirect: z.boolean(),
  redirectTo: z.string().max(260).nullable(),
  challenge: z.enum(CERT_CHALLENGES).optional(),
  /** "manual": the host is served by an uploaded certificate (tls: {} and no certResolver). The executor refuses it together with `challenge`. */
  source: z.literal("manual").optional(),
});

export const EDGE_UPSTREAM_PORT_MIN = 18000;
export const EDGE_UPSTREAM_PORT_MAX = 27999;
const CANONICAL_IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const STRICT_CANONICAL_IPV4_PATTERN = new RegExp(
  `^(${CANONICAL_IPV4_OCTET})\\.(${CANONICAL_IPV4_OCTET})\\.(${CANONICAL_IPV4_OCTET})\\.(${CANONICAL_IPV4_OCTET})$`,
);

/**
 * Strict allowlist for canonical IPv4 addresses inside RFC 1918 or RFC 6598 CGNAT ranges.
 * Distinct from `isPrivateOrCgnatIpv4` in `nodes.ts`, which is an SSRF denylist returning true
 * for malformed, unspecified, loopback, link-local, and multicast addresses.
 */
export function isPrivateWireguardIpv4(ip: string): boolean {
  if (typeof ip !== "string") {
    return false;
  }
  const match = STRICT_CANONICAL_IPV4_PATTERN.exec(ip);
  if (!match) {
    return false;
  }
  const o1 = Number(match[1]);
  const o2 = Number(match[2]);
  if (o1 === 10) return true;
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  if (o1 === 192 && o2 === 168) return true;
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
  return false;
}

export const PrivateWireguardIpv4Schema = z.string().refine(isPrivateWireguardIpv4, {
  message: "Must be a private RFC 1918 or RFC 6598 WireGuard IPv4 address",
});

export const UpstreamWireguardBindSchema = z
  .object({
    wireguardIp: PrivateWireguardIpv4Schema,
    publishedPort: z.number().int().min(EDGE_UPSTREAM_PORT_MIN).max(EDGE_UPSTREAM_PORT_MAX),
  })
  .strict();
export type UpstreamWireguardBind = z.infer<typeof UpstreamWireguardBindSchema>;

export const AppStackUpstreamBindSchema = z
  .object({
    componentKey: z.string().min(1).max(64),
    containerPort: z.number().int().min(1).max(65535),
    wireguardIp: PrivateWireguardIpv4Schema,
    publishedPort: z.number().int().min(EDGE_UPSTREAM_PORT_MIN).max(EDGE_UPSTREAM_PORT_MAX),
  })
  .strict();
export type AppStackUpstreamBind = z.infer<typeof AppStackUpstreamBindSchema>;

export const ApprovedServiceSpecWireSchema = z
  .object({
    serviceInstanceId: z.string().min(1).max(128),
    siteId: z.string().min(1).max(128),
    organizationId: z.string().min(1).max(128),
    image: z.string().min(1),
    containerName: z.string().min(1),
    env: z.record(z.string(), z.string()).default({}),
    portBindings: z.array(PortBindingWireSchema).default([]),
    resourceLimits: z
      .object({
        cpuMilli: z.number().int().positive(),
        memoryBytes: z.string().regex(/^\d+$/),
      })
      .nullable()
      .default(null),
    revisionNumber: z.number().int().positive().optional(),
    specHash: z.string().min(1).optional(),
    domains: z.array(z.string().min(1)).optional(),
    hostRoutes: z.array(SiteHostRouteSchema).max(20).optional(),
    exposeHttp: z.boolean().optional(),
    siteMail: z.boolean().optional(),
    internalPort: z.number().int().min(1).max(65535).optional(),
    pidsLimit: z.number().int().min(16).max(4096).optional(),
    volumeMounts: z.array(ServiceVolumeMountWireSchema).optional(),
    resolvedSecrets: z.record(SecretKeySchema, z.string().max(16384)).optional(),
    phpIni: PhpSettingsSchema.optional(),
    upstreamBind: UpstreamWireguardBindSchema.optional(),
    skipLocalIngress: z.boolean().optional(),
    approvedAt: z.string().datetime({ offset: true }).optional(),
  })
  .superRefine((spec, ctx) => {
    const unsafe = findUnsafeDockerInputFields({
      env: spec.env,
      portBindings: spec.portBindings,
    });
    if (unsafe.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unsafe Docker input fields detected: ${unsafe.join(", ")}`,
      });
    }

    const plainSecrets = findPlaintextSecretKeys({ env: spec.env });
    if (plainSecrets.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Plaintext secrets detected in env: ${plainSecrets.join(", ")}`,
        path: ["env"],
      });
    }

    if (spec.resolvedSecrets) {
      for (const envName of Object.keys(spec.resolvedSecrets)) {
        if (!SECRET_KEY_PATTERN.test(envName)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid resolvedSecrets key '${envName}'`,
            path: ["resolvedSecrets", envName],
          });
        }
      }
    }
  });
export type ApprovedServiceSpecWire = z.infer<typeof ApprovedServiceSpecWireSchema>;

export const DeployServiceIpcRequestSchema = z.object({
  operationId: z.string().min(1).max(128).optional(),
  spec: ApprovedServiceSpecWireSchema,
});
export type DeployServiceIpcRequest = z.infer<typeof DeployServiceIpcRequestSchema>;

export const ServiceInstanceActionIpcRequestSchema = z
  .object({
    operationId: z.string().min(1).max(128).optional(),
    serviceInstanceId: z.string().min(1).max(128),
    siteId: z.string().min(1).max(128).optional(),
    organizationId: z.string().min(1).max(128).optional(),
    action: z.enum(["restart", "stop", "delete"]),
    /** Restart only (#7): the secret files are written again before Docker restarts the container. */
    resolvedSecrets: z.record(SecretKeySchema, z.string().max(16384)).optional(),
  })
  .refine((r) => r.resolvedSecrets === undefined || r.action === "restart", {
    message: "resolvedSecrets is allowed with restart only",
    path: ["resolvedSecrets"],
  });
export type ServiceInstanceActionIpcRequest = z.infer<
  typeof ServiceInstanceActionIpcRequestSchema
>;

export const SiteJobIpcRequestSchema = z.object({
  jobId: z.string().min(1).max(128),
  kind: z.enum([
    "db.provision",
    "db.drop",
    "wordpress.install",
    "wordpress.set-url",
    "wordpress.inspect",
    "wordpress.update",
    "wordpress.settle",
    "wordpress.reset-password",
    "db.import",
    "db.import-load",
    "wordpress.import-finalize",
  ]),
  siteId: z.string().min(1).max(128),
  organizationId: z.string().min(1).max(128),
  serviceInstanceId: z.string().min(1).max(128).optional(),
  params: z.record(z.string(), z.string()),
  resolvedSecrets: z.record(z.string(), z.string()).optional(),
});
export type SiteJobIpcRequest = z.infer<typeof SiteJobIpcRequestSchema>;

export const SitePurgeIpcRequestSchema = z.object({ siteId: z.string().min(1).max(128) });
export type SitePurgeIpcRequest = z.infer<typeof SitePurgeIpcRequestSchema>;

export const ServiceLogsIpcRequestSchema = z.object({
  serviceInstanceId: z.string().min(1).max(128),
  tail: z.number().int().min(1).max(500),
});
export type ServiceLogsIpcRequest = z.infer<typeof ServiceLogsIpcRequestSchema>;

export const SiteRoutesIpcRequestSchema = z.object({
  siteId: z.string().min(1).max(128),
  serviceInstanceId: z.string().min(1).max(128),
  containerName: z.string().min(1).max(128),
  internalPort: z.number().int().min(1).max(65535),
  hosts: z.array(SiteHostRouteSchema).max(20),
});
export type SiteRoutesIpcRequest = z.infer<typeof SiteRoutesIpcRequestSchema>;

export const EDGE_ROUTE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const EdgeRouteKeySchema = z
  .string()
  .regex(EDGE_ROUTE_KEY_PATTERN)
  .refine((v) => !v.includes(".."), { message: "routeKey must not contain '..'" });

export const EdgeRouteUpstreamWireSchema = z
  .object({
    hostId: z.string().min(1).max(128),
    wireguardIp: PrivateWireguardIpv4Schema,
    port: z.number().int().min(EDGE_UPSTREAM_PORT_MIN).max(EDGE_UPSTREAM_PORT_MAX),
    weight: z.number().int().min(1).max(65535).optional(),
  })
  .strict();
export type EdgeRouteUpstreamWire = z.infer<typeof EdgeRouteUpstreamWireSchema>;

export const EdgeRouteUpsertIpcRequestSchema = z
  .object({
    routeKey: EdgeRouteKeySchema,
    hostnames: z.array(z.string().min(1).max(253)).min(1).max(64),
    upstreams: z.array(EdgeRouteUpstreamWireSchema).min(1).max(64),
    healthCheckPath: z.string().min(1).max(512).optional(),
    healthCheckIntervalSec: z.number().int().min(1).max(30).optional(),
    healthCheckTimeoutSec: z.number().int().min(1).max(10).optional(),
    acmeControlPlaneUpstreamUrl: z.string().min(1).max(256).nullable().optional(),
    forceHttps: z.boolean().optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (
      req.healthCheckTimeoutSec !== undefined &&
      req.healthCheckIntervalSec !== undefined &&
      req.healthCheckTimeoutSec > req.healthCheckIntervalSec
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["healthCheckTimeoutSec"],
        message: "healthCheckTimeoutSec must be less than or equal to healthCheckIntervalSec",
      });
    }
  });
export type EdgeRouteUpsertIpcRequest = z.infer<typeof EdgeRouteUpsertIpcRequestSchema>;

export const EdgeRouteUpsertIpcResultSchema = z
  .object({
    routeKey: EdgeRouteKeySchema,
    changed: z.boolean(),
  })
  .strict();
export type EdgeRouteUpsertIpcResult = z.infer<typeof EdgeRouteUpsertIpcResultSchema>;

export const EdgeRouteRemoveIpcResultSchema = z
  .object({
    routeKey: EdgeRouteKeySchema,
    removed: z.boolean(),
  })
  .strict();
export type EdgeRouteRemoveIpcResult = z.infer<typeof EdgeRouteRemoveIpcResultSchema>;

export const EdgeRouteListIpcResultSchema = z
  .object({
    routeKeys: z.array(EdgeRouteKeySchema),
  })
  .strict();
export type EdgeRouteListIpcResult = z.infer<typeof EdgeRouteListIpcResultSchema>;

export const IngressEnsureIpcResultSchema = z
  .object({
    component: z.literal("ingress_proxy"),
    status: z.literal("running"),
    ensuredAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type IngressEnsureIpcResult = z.infer<typeof IngressEnsureIpcResultSchema>;

export const FENCING_LEASE_STATUSES = ["active", "fencing", "fenced"] as const;
export const FencingLeaseStatusSchema = z.enum(FENCING_LEASE_STATUSES);
export type FencingLeaseStatus = z.infer<typeof FencingLeaseStatusSchema>;

export const SELF_FENCING_REASONS = ["lease_expired", "superseded_epoch"] as const;
export const SelfFencingReasonSchema = z.enum(SELF_FENCING_REASONS);
export type SelfFencingReason = z.infer<typeof SelfFencingReasonSchema>;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const FencingIdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((value) => !hasAsciiControlChar(value), "Control characters are not allowed");

const FencingContainerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((value) => !/\s/.test(value) && !hasAsciiControlChar(value), "Invalid container name");

const FencingEpochSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const FencingLeaseTtlMsSchema = z.number().int().min(1_000).max(300_000);
const FencingLeaseExpiryMsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const FencingLeaseRegisterIpcRequestSchema = z
  .object({
    workloadId: FencingIdentifierSchema,
    replicaId: FencingIdentifierSchema,
    containerNames: z.array(FencingContainerNameSchema).min(1).max(32),
    fencingEpoch: FencingEpochSchema,
    leaseTtlMs: FencingLeaseTtlMsSchema,
  })
  .strict();
export type FencingLeaseRegisterIpcRequest = z.infer<typeof FencingLeaseRegisterIpcRequestSchema>;

export const FencingLeaseRenewIpcRequestSchema = z
  .object({
    workloadId: FencingIdentifierSchema,
    fencingEpoch: FencingEpochSchema,
    leaseTtlMs: FencingLeaseTtlMsSchema,
  })
  .strict();
export type FencingLeaseRenewIpcRequest = z.infer<typeof FencingLeaseRenewIpcRequestSchema>;

export const FencingLeaseRecordIpcDtoSchema = z
  .object({
    workloadId: FencingIdentifierSchema,
    replicaId: FencingIdentifierSchema,
    containerNames: z.array(FencingContainerNameSchema).min(1).max(32),
    fencingEpoch: FencingEpochSchema,
    leaseExpiresAtMs: FencingLeaseExpiryMsSchema,
    status: FencingLeaseStatusSchema,
  })
  .strict();
export type FencingLeaseRecordIpcDto = z.infer<typeof FencingLeaseRecordIpcDtoSchema>;

export const FencingLeaseRenewIpcResultSchema = z.discriminatedUnion("fenced", [
  z
    .object({
      fenced: z.literal(false),
      leaseExpiresAtMs: FencingLeaseExpiryMsSchema,
    })
    .strict(),
  z
    .object({
      fenced: z.literal(true),
      reason: SelfFencingReasonSchema,
    })
    .strict(),
]);
export type FencingLeaseRenewIpcResult = z.infer<typeof FencingLeaseRenewIpcResultSchema>;

export const FencingLeaseReleaseIpcResultSchema = z
  .object({
    released: z.boolean(),
  })
  .strict();
export type FencingLeaseReleaseIpcResult = z.infer<typeof FencingLeaseReleaseIpcResultSchema>;

export const FencingLeaseListIpcResultSchema = z
  .object({
    leases: z.array(FencingLeaseRecordIpcDtoSchema),
  })
  .strict();
export type FencingLeaseListIpcResult = z.infer<typeof FencingLeaseListIpcResultSchema>;

export const CertificateStatusIpcRequestSchema = z.object({
  failuresSince: z.string().datetime({ offset: true }),
});
export type CertificateStatusIpcRequest = z.infer<typeof CertificateStatusIpcRequestSchema>;

export const CertificateStatusReportWireSchema = z.object({
  acmeEnabled: z.boolean(),
  trusted: z.boolean(),
  readable: z.boolean(),
  certificates: z.array(
    z.object({
      hostname: z.string().min(1).max(253),
      notAfter: z.string().datetime({ offset: true }),
      serialNumber: z.string().max(128),
    }),
  ),
  failures: z.array(
    z.object({
      hostname: z.string().min(1).max(253),
      at: z.string().datetime({ offset: true }),
      kind: z.enum(["obtain", "renew"]),
      problem: z.enum(CERT_PROBLEMS),
      detail: z.string().max(1024),
    }),
  ),
  dnsChallenge: z.boolean().optional(),
});

export const ObservedServiceStateWireSchema = z.object({
  serviceInstanceId: z.string().min(1).max(128).optional(),
  observedStatus: z.string().min(1),
  observedRevisionHash: z.string().nullable().optional(),
  outOfBandModified: z.boolean().optional().default(false),
  observedAt: z.string().datetime({ offset: true }).nullable().optional(),
  restartCount: z.number().int().nonnegative().optional(),
  internalDockerRef: z.string().min(1).optional(),
  /** A deploy, restart or stop of this service is running in the executor now, so what is seen may be half done. Absent from an older answer. */
  changing: z.boolean().optional(),
});
export type ObservedServiceStateWire = z.infer<typeof ObservedServiceStateWireSchema>;

export const ExecutorHealthResponseSchema = z.object({
  component: z.literal("docker_executor"),
  status: HostDaemonStatusSchema,
  version: z.string().min(1),
  runtimeBackend: RuntimeBackendSchema.optional(),
  dockerEngineReachable: z.boolean(),
  checkedAt: z.string().datetime({ offset: true }),
});
export type ExecutorHealthResponse = z.infer<typeof ExecutorHealthResponseSchema>;

// Host Agent IPC Wire Schemas
export const IPC_ALLOWLISTED_HOST_MAINTENANCE_ACTIONS = [
  "collect_diagnostics",
  "verify_storage_posture",
  "refresh_host_inventory",
] as const;

export const IPC_ALLOWLISTED_HOST_SECURITY_POLICIES = [
  "verify_baseline_firewall",
  "apply_dedicated_nftables_22_80_443",
] as const;

export const HostMaintenanceIpcRequestSchema = z.object({
  operationId: z.string().min(1).max(128).optional(),
  hostId: z.string().min(1).max(128),
  action: z.enum(IPC_ALLOWLISTED_HOST_MAINTENANCE_ACTIONS),
  reason: z.string().min(1).optional(),
});
export type HostMaintenanceIpcRequest = z.infer<typeof HostMaintenanceIpcRequestSchema>;

export const HostSecurityIpcRequestSchema = z.object({
  operationId: z.string().min(1).max(128).optional(),
  hostId: z.string().min(1).max(128),
  policyRef: z.enum(IPC_ALLOWLISTED_HOST_SECURITY_POLICIES),
  reason: z.string().min(1).optional(),
});
export type HostSecurityIpcRequest = z.infer<typeof HostSecurityIpcRequestSchema>;

export const IPC_HOST_JOBS = ["restart_hp_api", "restart_hp_web", "restart_hp_docker_executor", "restart_hp_host_agent", "panel_update", "os_refresh", "os_upgrade"] as const;
export const IPC_HOST_JOURNAL_UNITS = ["hp-api", "hp-web", "hp-docker-executor", "hp-host-agent", "hp-panel-update", "hp-os-refresh", "hp-os-upgrade"] as const;
const isoInstant = z.string().datetime();
export const HostJobIpcRequestSchema = z.object({ job: z.enum(IPC_HOST_JOBS) }).strict();
export const HostFirewallSetsIpcSchema = z.object({
  openedPorts: z.array(z.number().int().min(1).max(65535)).max(FIREWALL_PORT_NAMES.length),
  blockedV4: z.array(z.string().min(7).max(18)).max(FIREWALL_MAX_BLOCKS_PER_FAMILY),
  blockedV6: z.array(z.string().min(2).max(43)).max(FIREWALL_MAX_BLOCKS_PER_FAMILY),
}).strict();
export const HostFirewallStateWireSchema = HostFirewallSetsIpcSchema.extend({
  baseRules: z.enum(["absent", "outdated", "current", "unmanaged"]), readAt: isoInstant,
}).strict();
export const HostServiceStateWireSchema = z.object({
  unit: z.enum(["hp-api", "hp-web", "hp-docker-executor", "hp-host-agent"]),
  active: z.boolean(), activeState: z.string().regex(/^[a-z-]{1,32}$/), since: isoInstant.nullable(), restarts: z.number().int().min(0),
}).strict();
export const HostJournalLineWireSchema = z.object({ at: isoInstant, message: z.string().max(4096) }).strict();
export const HostOsPackagesWireSchema = z.object({
  packages: z.array(z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9+.-]{0,127}(:[a-z0-9-]{1,32})?$/),
    installedVersion: z.string().regex(/^[A-Za-z0-9.+~:-]{1,128}$/),
    newVersion: z.string().regex(/^[A-Za-z0-9.+~:-]{1,128}$/),
    origin: z.enum(["security", "distribution", "other"]),
  }).strict()).max(5000),
  rebootRequired: z.boolean(), canUpgrade: z.boolean(), listsReadAt: isoInstant.nullable(),
}).strict();
export const HostJobStateWireSchema = z.object({
  job: z.enum(IPC_HOST_JOBS), state: z.enum(["never_run", "running", "succeeded", "failed"]),
  exitStatus: z.number().int().min(0).max(255).nullable(), startedAt: isoInstant.nullable(), endedAt: isoInstant.nullable(),
}).strict();

export const PANEL_CONTAINER_STATES = ["running", "stopped", "degraded", "missing", "unknown"] as const;
export type PanelContainerState = (typeof PANEL_CONTAINER_STATES)[number];

export const PanelContainerStatusWireSchema = z.object({
  component: z.enum(PANEL_CONTAINERS),
  state: z.enum(PANEL_CONTAINER_STATES),
  expected: z.boolean(),
  startedAt: z.string().datetime({ offset: true }).nullable(),
  restartCount: z.number().int().nonnegative(),
  imageCurrent: z.boolean().nullable().optional(),
}).strict();
export const PanelContainersDataEnvelopeSchema = z.object({
  data: z.array(PanelContainerStatusWireSchema).length(PANEL_CONTAINERS.length),
});

export const PanelContainerLogsIpcRequestSchema = z.object({
  component: z.enum(PANEL_CONTAINERS),
  tail: z.number().int().min(1).max(500),
}).strict();

export const TERMINAL_EXECUTOR_END_REASONS = ["closed", "shell_exited", "idle", "time_limit", "container_gone"] as const satisfies readonly TerminalEndReason[];
const TerminalEndedWireSchema = z.object({
  reason: z.enum(TERMINAL_EXECUTOR_END_REASONS),
  at: z.string().datetime({ offset: true }),
}).strict();
export const TerminalOpenIpcRequestSchema = z.object({
  sessionId: TerminalSessionIdSchema,
  siteId: z.string().min(1).max(128),
  serviceInstanceId: z.string().min(1).max(128),
  siteType: SiteTypeKeySchema.optional(),
  promptName: TerminalPromptNameSchema,
}).strict();
export const TerminalOpenWireSchema = z.object({
  containerName: z.string().min(1).max(128),
  openedAt: z.string().datetime({ offset: true }),
}).strict();
export const TerminalWriteIpcRequestSchema = z.object({
  sessionId: TerminalSessionIdSchema,
  input: z.string().min(1).refine(
    (s) => new TextEncoder().encode(s).length <= TERMINAL_INPUT_MAX_BYTES,
    `Input longer than ${TERMINAL_INPUT_MAX_BYTES} bytes`,
  ),
}).strict();
export const TerminalReadIpcRequestSchema = z.object({
  sessionId: TerminalSessionIdSchema,
  cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();
export const TerminalReadWireSchema = z.object({
  output: z.string(),
  cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  dropped: z.boolean(),
  ended: TerminalEndedWireSchema.nullable(),
}).strict();
export const TerminalSessionIpcRequestSchema = z.object({ sessionId: TerminalSessionIdSchema }).strict();
export const TerminalEndedEnvelopeSchema = z.object({ data: TerminalEndedWireSchema });
export const TerminalSessionRecordWireSchema = z.object({
  sessionId: TerminalSessionIdSchema,
  siteId: z.string().min(1).max(128),
  serviceInstanceId: z.string().min(1).max(128),
  containerName: z.string().min(1).max(128),
  openedAt: z.string().datetime({ offset: true }),
  ended: TerminalEndedWireSchema.nullable(),
}).strict();
/** A session in a component of an application (ADR-0041): the request it was opened with, never a site. */
export const AppStackTerminalSessionRecordWireSchema = z.object({
  sessionId: TerminalSessionIdSchema,
  stackId: AppEntityIdSchema,
  organizationId: AppForeignIdSchema,
  componentKey: AppStackKeySchema,
  containerName: z.string().min(1).max(128),
  openedAt: z.string().datetime({ offset: true }),
  ended: TerminalEndedWireSchema.nullable(),
}).strict();
export const TerminalSessionsEnvelopeSchema = z.object({
  data: z.array(z.union([TerminalSessionRecordWireSchema, AppStackTerminalSessionRecordWireSchema])).max(256),
});
export const PanelContainerRestartIpcRequestSchema = z.object({ component: z.enum(PANEL_CONTAINERS) }).strict();
export const PanelContainerRestartWireSchema = z.object({ startedAt: z.string().datetime({ offset: true }).nullable() }).strict();
export const EmptyDataEnvelopeSchema = z.object({ data: z.null() });

export const HostDiskWireSchema = z.object({
  paths: z.array(z.enum(HOST_DISK_PATHS)).min(1).max(HOST_DISK_PATHS.length),
  usedBytes: z.string().regex(/^\d+$/),
  totalBytes: z.string().regex(/^\d+$/),
}).strict();
export type HostDiskWire = z.infer<typeof HostDiskWireSchema>;

export const HostTelemetryWireSchema = z.object({
  hostId: z.string().min(1).max(128),
  cpuUsagePercent: z.number().min(0).max(100),
  memoryUsedBytes: z.string().regex(/^\d+$/),
  memoryTotalBytes: z.string().regex(/^\d+$/).optional(),
  storageUsedBytes: z.string().regex(/^\d+$/),
  storageTotalBytes: z.string().regex(/^\d+$/).optional(),
  uptimeSeconds: z.number().nonnegative().optional(),
  kernelVersion: z.string().min(1).optional(),
  dockerEngineReachable: z.boolean().optional(),
  collectedAt: z.string().datetime({ offset: true }),
  disks: z.array(HostDiskWireSchema).max(HOST_DISK_PATHS.length).optional(),
});
export type HostTelemetryWire = z.infer<typeof HostTelemetryWireSchema>;

export const HostAgentHealthResponseSchema = z.object({
  component: z.literal("host_agent"),
  status: HostDaemonStatusSchema,
  version: z.string().min(1),
  runtimeBackend: RuntimeBackendSchema.optional(),
  checkedAt: z.string().datetime({ offset: true }),
});
export type HostAgentHealthResponse = z.infer<typeof HostAgentHealthResponseSchema>;

export const SharedReadinessReportWireSchema = SharedReadinessReportSchema;
export type SharedReadinessReportWire = z.infer<typeof SharedReadinessReportWireSchema>;

export const WireguardPeerSpecWireSchema = z
  .object({
    publicKey: WireguardPublicKeySchema,
    allowedIps: z.array(z.string().min(3).max(64)).min(1),
    endpoint: z.string().min(3).max(260).nullable().optional(),
    persistentKeepalive: z.number().int().min(0).max(65535).nullable().optional(),
  })
  .strict();
export type WireguardPeerSpecWire = z.infer<typeof WireguardPeerSpecWireSchema>;

export const WireguardReconcileIpcRequestSchema = z
  .object({
    interfaceName: z.literal("hp-wg0").default("hp-wg0"),
    addressCidr: z.string().min(5).max(64),
    listenPort: z.number().int().min(1024).max(65535).default(51820),
    mtu: z.number().int().min(1280).max(1500).default(1420),
    peers: z.array(WireguardPeerSpecWireSchema).max(512),
    edgeUpstreamAllowedIps: z.array(PrivateWireguardIpv4Schema).max(256).optional(),
  })
  .strict();
export type WireguardReconcileIpcRequest = z.infer<typeof WireguardReconcileIpcRequestSchema>;

export const WireguardReconcileIpcResultSchema = z
  .object({
    interfaceName: z.string().min(1).max(15),
    applied: z.boolean(),
    peerCount: z.number().int().nonnegative(),
    activePeerCount: z.number().int().nonnegative(),
    status: z.enum(["applied", "skipped_no_wg", "failed"]),
    message: z.string().max(512).nullable().optional(),
    edgeFirewallStatus: z.enum(["applied", "skipped_no_worker_table", "skipped_disabled"]).optional(),
  })
  .strict();
export type WireguardReconcileIpcResult = z.infer<typeof WireguardReconcileIpcResultSchema>;

export const WireguardPeerStatusSchema = z
  .object({
    publicKey: WireguardPublicKeySchema,
    endpoint: z.string().min(1).max(260).nullable(),
    allowedIps: z.array(z.string().min(3).max(64)),
    latestHandshakeEpoch: z.number().int().min(0),
    rxBytes: z.number().int().min(0),
    txBytes: z.number().int().min(0),
  })
  .strict();
export type WireguardPeerStatus = z.infer<typeof WireguardPeerStatusSchema>;

export const WireguardPeersProbeResultSchema = z
  .object({
    available: z.boolean(),
    interfaceName: z.string().min(1).max(15),
    sampledAt: z.string().datetime({ offset: true }),
    peers: z.array(WireguardPeerStatusSchema).max(512),
  })
  .strict();
export type WireguardPeersProbeResult = z.infer<typeof WireguardPeersProbeResultSchema>;

export const DecommissionWorkerIpcRequestSchema = z
  .object({
    hostId: z.string().min(1).max(128),
    reason: z.string().max(256).optional(),
  })
  .strict();
export type DecommissionWorkerIpcRequest = z.infer<typeof DecommissionWorkerIpcRequestSchema>;

export const DecommissionWorkerIpcResultSchema = z
  .object({
    hostId: z.string().min(1).max(128),
    accepted: z.boolean(),
    scheduledUnitsStopped: z.array(z.string()),
    message: z.string().max(512),
  })
  .strict();
export type DecommissionWorkerIpcResult = z.infer<typeof DecommissionWorkerIpcResultSchema>;

export const MailRelayApplyRequestSchema = z.object({
  host: MailRelayHostSchema,
  port: MailRelayPortSchema,
  username: MailRelayUsernameSchema,
  password: MailRelayPasswordSchema,
  senderDomain: MailSenderDomainSchema,
});
export type MailRelayApplyRequest = z.infer<typeof MailRelayApplyRequestSchema>;

export const MailRelayApplyIpcRequestSchema = z.object({
  config: MailRelayApplyRequestSchema.nullable(),
});

export const DnsProviderApplyRequestSchema = z
  .object({
    provider: z.enum(DNS_PROVIDERS),
    credentials: z.record(z.string().max(64), z.string().max(2048)),
  })
  .superRefine(refineDnsCredentials(true));
export type DnsProviderApplyRequest = z.infer<typeof DnsProviderApplyRequestSchema>;

export const DnsProviderApplyIpcRequestSchema = z.object({
  config: DnsProviderApplyRequestSchema.nullable(),
});

export const MailRelayStatusIpcRequestSchema = z.object({
  since: z.string().datetime({ offset: true }),
});

export const MailRelayStatusReportWireSchema = z.object({
  present: z.boolean(),
  running: z.boolean(),
  sentCount: z.number().int().nonnegative(),
  failures: z.array(MailFailureDtoSchema).max(50),
});
export type MailRelayStatusReport = z.infer<typeof MailRelayStatusReportWireSchema>;

export const PANEL_MAIL_KINDS = ["password_reset", "notification", ...EMAIL_CHANGE_MAIL_KINDS, "account_notice"] as const;
// Printable ASCII only: no space, CR or LF can reach the mail body.
const PanelMailLinkSchema = z
  .string()
  .max(512)
  .regex(/^https:\/\/[\x21-\x7e]+$/)
  .refine((u) => URL.canParse(u) && new URL(u).protocol === "https:");

export const MailTestIpcRequestSchema = z
  .object({
    to: z.string().email().max(254),
    from: z.string().email().max(254),
    kind: BrandingEmailKindSchema.optional(),
    audience: z.enum(NOTIFICATION_AUDIENCES).optional(),
    locale: z.enum(BRANDING_LOCALES).optional(),
    panelUrl: PanelMailLinkSchema.nullable().optional(),
    branding: PanelMailBrandingSchema.optional(),
  })
  .strict();
export const MailTestIpcResponseSchema = MailTestResultDtoSchema;
export type MailTestRequest = z.infer<typeof MailTestIpcRequestSchema>;

const panelMailEnvelope = {
  to: z.string().email().max(254),
  from: z.string().email().max(254),
  locale: z.enum(["it", "en"]),
  branding: PanelMailBrandingSchema.optional(),
};
export const PasswordResetMailIpcRequestSchema = z
  .object({ kind: z.literal("password_reset"), ...panelMailEnvelope, link: PanelMailLinkSchema })
  .strict();
export const EmailChangeMailIpcRequestSchema = z
  .object({ kind: z.enum(EMAIL_CHANGE_MAIL_KINDS), ...panelMailEnvelope, link: PanelMailLinkSchema })
  .strict();
const AccountNoticeSchema = z.enum(["review", "account", "organization", "emailChanged"]);
export function accountNoticePath(notice: z.infer<typeof AccountNoticeSchema>) {
  return notice === "review" ? "/admin/users?tab=requests" : "/account";
}
/** Only the signed-in panel can show request details. */
const AccountNoticeMailIpcRequestSchema = z
  .object({ kind: z.literal("account_notice"), ...panelMailEnvelope, notice: AccountNoticeSchema, link: PanelMailLinkSchema })
  .strict()
  .refine((m) => URL.canParse(m.link) && m.link === new URL(m.link).origin + accountNoticePath(m.notice));
/** A notification (ADR-0040) carries events, never text: the executor writes the words from them. */
export const NotificationMailIpcRequestSchema = z
  .object({
    kind: z.literal("notification"),
    ...panelMailEnvelope,
    audience: z.enum(NOTIFICATION_AUDIENCES),
    events: z.array(NotificationEventSchema).max(NOTIFICATION_MAX_EVENTS),
    omitted: z.number().int().nonnegative().max(1_000_000),
    test: z.boolean(),
    link: PanelMailLinkSchema.nullable(),
  })
  .strict()
  .refine((m) => m.test || m.events.length > 0, "A notification holds at least one event.");
export const PanelMailIpcRequestSchema = z.discriminatedUnion("kind", [
  PasswordResetMailIpcRequestSchema,
  NotificationMailIpcRequestSchema,
  EmailChangeMailIpcRequestSchema,
  AccountNoticeMailIpcRequestSchema,
]);
export const PanelMailIpcResponseSchema = z.object({ outcome: z.enum(["queued", "failed"]) });
export type PanelMailRequest = z.infer<typeof PanelMailIpcRequestSchema>;
export type PasswordResetMailRequest = z.infer<typeof PasswordResetMailIpcRequestSchema>;
export type EmailChangeMailRequest = z.infer<typeof EmailChangeMailIpcRequestSchema>;
export type AccountNoticeMailRequest = z.infer<typeof AccountNoticeMailIpcRequestSchema>;
export type NotificationMailRequest = z.infer<typeof NotificationMailIpcRequestSchema>;
export type PanelMailResult = z.infer<typeof PanelMailIpcResponseSchema>;

export const SITE_FILES_LIST_MAX = 5_000;
export const SITE_FILES_MAX_FILE_BYTES = 2_147_483_648;

export const SiteFilesServiceIdSchema = z.string().min(1).max(128);
export const SiteFileOffsetSchema = z.number().int().min(0).max(SITE_FILES_MAX_FILE_BYTES);
const SiteFilesBatchSchema = z.array(SiteFileItemPathSchema).min(1).max(SITE_FILE_BATCH_MAX);

/** The files operations every site type has; site-files-ipc.ts adds the type's own. */
export const SITE_FILES_CORE_REQUESTS = [
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("list"),
      path: SiteFilePathSchema,
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("stat"),
      path: SiteFilePathSchema,
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("read"),
      path: SiteFileItemPathSchema,
      offset: SiteFileOffsetSchema,
      length: z.number().int().min(1).max(SITE_FILE_CHUNK_BYTES),
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("write"),
      path: SiteFileItemPathSchema,
      uploadId: SiteFileUploadIdSchema,
      offset: SiteFileOffsetSchema,
      dataBase64: SiteFileChunkBase64Schema,
      final: z.boolean(),
      overwrite: z.boolean(),
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("mkdir"),
      path: SiteFileItemPathSchema,
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("move"),
      from: SiteFileItemPathSchema,
      to: SiteFileItemPathSchema,
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("delete"),
      paths: SiteFilesBatchSchema,
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("archive"),
      paths: SiteFilesBatchSchema,
      to: SiteFileItemPathSchema,
    })
    .strict(),
  z
    .object({
      serviceInstanceId: SiteFilesServiceIdSchema,
      siteType: SiteTypeKeySchema.optional(),
      op: z.literal("extract"),
      path: SiteFileItemPathSchema,
      to: SiteFilePathSchema,
    })
    .strict(),
] as const;

const SiteFilesEmptyResultSchema = z.object({}).strict();
const SiteFilesCountResultSchema = z.object({ entries: z.number().int().nonnegative() });
// Root stat returns { name: "" }; directory entries in list always require non-empty names.
const SiteFilesStatEntrySchema = z
  .object({
    ...SiteFileEntrySchema.shape,
    name: z.string().max(SITE_FILE_SEGMENT_MAX_BYTES),
  })
  .strict();

export const SITE_FILES_CORE_RESULTS = {
  list: z.object({
    entries: z.array(SiteFileEntrySchema).max(SITE_FILES_LIST_MAX),
    truncated: z.boolean(),
  }),
  stat: z.object({ entry: SiteFilesStatEntrySchema }),
  read: z.object({
    dataBase64: SiteFileChunkBase64Schema,
    size: z.number().int().nonnegative(),
    eof: z.boolean(),
  }),
  write: z.object({ received: z.number().int().nonnegative() }),
  mkdir: SiteFilesEmptyResultSchema,
  move: SiteFilesEmptyResultSchema,
  delete: SiteFilesEmptyResultSchema,
  archive: SiteFilesCountResultSchema,
  extract: SiteFilesCountResultSchema,
} as const;

export const SFTP_USERNAME_PATTERN = /^[a-z][a-z0-9]{1,14}_[a-z0-9]{1,16}$/;
/** sha512-crypt; the charset excludes ':' and newlines, so it is safe to render into /etc/shadow. */
export const SHA512_CRYPT_HASH_PATTERN =
  /^\$6\$(?:rounds=[0-9]{4,9}\$)?[./0-9A-Za-z]{1,16}\$[./0-9A-Za-z]{86}$/;
/** Ids rendered into passwd lines, chroot paths and volume names. */
const SftpIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const SFTP_MAX_USERS = 2000;

export const SftpAccessUserSchema = z
  .object({
    username: z.string().regex(SFTP_USERNAME_PATTERN),
    passwordHash: z.string().regex(SHA512_CRYPT_HASH_PATTERN),
    siteId: SftpIdSchema,
    serviceInstanceId: SftpIdSchema,
    siteType: SiteTypeKeySchema.optional(),
  })
  .strict();

export const SftpAccessApplyIpcRequestSchema = z
  .object({ users: z.array(SftpAccessUserSchema).max(SFTP_MAX_USERS) })
  .strict()
  .superRefine(({ users }, ctx) => {
    const names = new Set<string>();
    const volumeOf = new Map<string, string>();
    users.forEach((u, i) => {
      if (names.has(u.username)) {
        ctx.addIssue({ code: "custom", path: ["users", i, "username"], message: "duplicate username" });
      }
      names.add(u.username);
      const svc = volumeOf.get(u.siteId);
      if (svc !== undefined && svc !== u.serviceInstanceId) {
        ctx.addIssue({
          code: "custom",
          path: ["users", i, "serviceInstanceId"],
          message: "one service per site",
        });
      }
      volumeOf.set(u.siteId, u.serviceInstanceId);
    });
  });

export const SftpApplyIpcResponseSchema = z.object({ applied: z.number().int().nonnegative() });

export const SftpStatusReportWireSchema = z.object({
  running: z.boolean(),
  port: z.number().int().min(1).max(65535),
  hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/).nullable(),
});

export type SftpAccessUser = z.infer<typeof SftpAccessUserSchema>;
export type SftpAccessApplyRequest = z.infer<typeof SftpAccessApplyIpcRequestSchema>;
export type SftpApplyResult = z.infer<typeof SftpApplyIpcResponseSchema>;
export type SftpStatusReport = z.infer<typeof SftpStatusReportWireSchema>;

const SiteDatabasesSiteIdSchema = z.string().min(1).max(128);
const SiteDatabaseNameSchema = z.string().regex(SITE_DATABASE_NAME_PATTERN);
const SiteDatabaseCustomNameSchema = z.string().regex(SITE_DATABASE_CUSTOM_NAME_PATTERN);
const MysqlPasswordHashSchema = z.string().regex(MYSQL_NATIVE_PASSWORD_HASH_PATTERN);

export const SiteDatabasesIpcRequestSchema = z.discriminatedUnion("op", [
  z.object({ siteId: SiteDatabasesSiteIdSchema, op: z.literal("list") }).strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("createDatabase"),
      database: SiteDatabaseCustomNameSchema,
    })
    .strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("deleteDatabase"),
      database: SiteDatabaseCustomNameSchema,
    })
    .strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("createUser"),
      user: SiteDatabaseCustomNameSchema,
      passwordHash: MysqlPasswordHashSchema,
    })
    .strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("setUserPassword"),
      user: SiteDatabaseCustomNameSchema,
      passwordHash: MysqlPasswordHashSchema,
    })
    .strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("deleteUser"),
      user: SiteDatabaseCustomNameSchema,
    })
    .strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("grant"),
      user: SiteDatabaseCustomNameSchema,
      database: SiteDatabaseNameSchema,
    })
    .strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("revoke"),
      user: SiteDatabaseCustomNameSchema,
      database: SiteDatabaseNameSchema,
    })
    .strict(),
  z
    .object({
      siteId: SiteDatabasesSiteIdSchema,
      op: z.literal("phpMyAdminSignOn"),
      passwordHash: MysqlPasswordHashSchema,
    })
    .strict(),
  z.object({ siteId: SiteDatabasesSiteIdSchema, op: z.literal("dropAll") }).strict(),
]);
export type SiteDatabasesIpcRequest = z.infer<typeof SiteDatabasesIpcRequestSchema>;
export type SiteDatabasesOp = SiteDatabasesIpcRequest["op"];

export const SiteDatabaseEntrySchema = z
  .object({ name: SiteDatabaseNameSchema, primary: z.boolean(), sizeBytes: z.number().int().min(0) })
  .strict();
export const SiteDatabaseUserEntrySchema = z
  .object({
    name: SiteDatabaseNameSchema,
    primary: z.boolean(),
    databases: z.array(SiteDatabaseNameSchema),
  })
  .strict();
export type SiteDatabaseEntry = z.infer<typeof SiteDatabaseEntrySchema>;
export type SiteDatabaseUserEntry = z.infer<typeof SiteDatabaseUserEntrySchema>;

const SiteDatabasesEmptyResultSchema = z.object({}).strict();
export const SITE_DATABASES_RESULT_SCHEMAS = {
  list: z
    .object({
      databases: z.array(SiteDatabaseEntrySchema),
      users: z.array(SiteDatabaseUserEntrySchema),
    })
    .strict(),
  createDatabase: SiteDatabasesEmptyResultSchema,
  deleteDatabase: SiteDatabasesEmptyResultSchema,
  createUser: SiteDatabasesEmptyResultSchema,
  setUserPassword: SiteDatabasesEmptyResultSchema,
  deleteUser: SiteDatabasesEmptyResultSchema,
  grant: SiteDatabasesEmptyResultSchema,
  revoke: SiteDatabasesEmptyResultSchema,
  phpMyAdminSignOn: z.object({ username: z.string().regex(SITE_DATABASE_SIGNON_USER_PATTERN) }).strict(),
  dropAll: SiteDatabasesEmptyResultSchema,
} as const satisfies { [K in SiteDatabasesOp]: z.ZodType };
export type SiteDatabasesResultByOp = {
  [K in SiteDatabasesOp]: z.infer<(typeof SITE_DATABASES_RESULT_SCHEMAS)[K]>;
};

export const BACKUP_FAILURE_CLASSES = [
  "unreachable",
  "tls_failed",
  "wrong_region",
  "auth_failed",
  "bucket_missing",
  "write_denied",
  "wrong_key",
  "key_file_missing",
  "tool_unavailable",
  "no_space",
  "database_dump_failed",
  "files_unreadable",
  "repository_locked",
  "timeout",
  "interrupted",
  "other",
  "restore_prepare_failed",
  "switch_undone",
  "undo_incomplete",
  "definer_missing",
  "panel_dump_missing",
  "local_target_unmounted",
  "local_target_readonly",
  "local_target_unsafe",
] as const;

export type BackupFailureClass = (typeof BACKUP_FAILURE_CLASSES)[number];

export const BACKUP_JOB_STATES = ["running", "succeeded", "failed", "unknown"] as const;
export type BackupJobState = (typeof BACKUP_JOB_STATES)[number];

/** `-apply` is the job that writes an application's data back (ADR-0038). */
export const BACKUP_JOB_ID_PATTERN = /^op_[0-9a-f]{32}(?:-t2|-forget|-forget-t[2-9]|-apply)?$/;
const BackupOpJobIdSchema = z.string().regex(/^op_[0-9a-f]{32}$/);
const BackupSnapshotIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
const BackupPathIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
// Exclude backtick because AWS credentials INI wraps values in backticks to preserve '#' and ';'.
const BackupKeySchema = z.string().regex(/^(?!.*`)[\x21-\x7e]{1,256}$/);
const LOOPBACK_HOST =
  /^(?:(?:.+\.)?localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\])$/i;

export const BackupTargetSchema = z
  .object({
    endpoint: z
      .string()
      .max(255)
      .regex(
        /^https?:\/\/(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/,
      )
      .refine((v) => {
        try {
          const u = new URL(v);
          const port = u.port === "" ? 1 : Number(u.port);
          return !LOOPBACK_HOST.test(u.hostname) && port >= 1 && port <= 65535;
        } catch {
          // Node WHATWG URL rejects out-of-range ports and invalid IPv6 literals by throwing.
          return false;
        }
      }),
    region: z.string().regex(/^[a-z0-9-]{1,64}$/),
    bucket: z.string().regex(/^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    prefix: z
      .string()
      .max(255)
      .regex(/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){0,7})?$/),
    accessKeyId: BackupKeySchema,
    secretAccessKey: BackupKeySchema,
  })
  .strict();

export type BackupTarget = z.infer<typeof BackupTargetSchema>;

export const BACKUP_TARGET_ID_PATTERN = /^bkt_[0-9a-f]{32}$/;
/** Local repository on this server: the executor resolves the path from the target id, never from a request. */
export const LocalBackupTargetSchema = z
  .object({
    kind: z.literal("local"),
    targetId: z.string().regex(BACKUP_TARGET_ID_PATTERN),
  })
  .strict();
export type LocalBackupTarget = z.infer<typeof LocalBackupTargetSchema>;

/** The S3 object stays the frozen one (no `kind`), so single-target S3 requests keep their bytes. */
export const BackupDispatchTargetSchema = z.union([BackupTargetSchema, LocalBackupTargetSchema, CloudBackupTargetSchema]);
export type BackupDispatchTarget = z.infer<typeof BackupDispatchTargetSchema>;
/** Same schema under the name the executor designs use. */
export const BackupRepositoryTargetSchema = BackupDispatchTargetSchema;
export type BackupRepositoryTarget = BackupDispatchTarget;
export const isLocalBackupTarget = (target: BackupDispatchTarget): target is LocalBackupTarget =>
  "kind" in target && target.kind === "local";

/** Job id of one copy of a logical backup: the first copy keeps `op_x`, the second is `op_x-t2`. */
export const BACKUP_COPY_JOB_ID_PATTERN = /^op_[0-9a-f]{32}(?:-t2)?$/;
const BackupCopyJobIdSchema = z.string().regex(BACKUP_COPY_JOB_ID_PATTERN);

/** The job that writes an application's data back: one per restore operation. */
export const APP_STACK_RESTORE_JOB_ID_PATTERN = /^op_[0-9a-f]{32}-apply$/;
const BackupStackIdSchema = z.string().regex(APP_STACK_ID_PATTERN);
const BackupStackVolumeKeysSchema = z
  .array(AppStackKeySchema)
  .min(1)
  .max(APP_TEMPLATE_LIMITS.volumes)
  .refine((keys) => new Set(keys).size === keys.length, { message: "Each volume once." });

export const BackupKeyOverrideSchema = z
  .string()
  .trim()
  .min(16, "Invalid backup key override")
  .max(4096, "Invalid backup key override")
  .refine(
    (value) => {
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return false;
      }
      return true;
    },
    { message: "Invalid backup key override" },
  );

export const BackupRepoKeyScopeSchema = z
  .object({
    organizationId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "Invalid backup key organizationId"),
    keyVersion: z.number().int().min(1).max(1_000_000),
  })
  .strict();
export type BackupRepoKeyScope = z.infer<typeof BackupRepoKeyScopeSchema>;

/** A copy of an application the executor may restore from: a snapshot and the destination that holds it. */
const AppStackRestoreSourceSchema = z
  .object({
    snapshotId: BackupSnapshotIdSchema,
    target: BackupDispatchTargetSchema,
    backupKeyOverride: BackupKeyOverrideSchema.optional(),
    repoKeyScope: BackupRepoKeyScopeSchema.optional(),
  })
  .strict();

const ArchiveRemoval = z.array(z.string().regex(/^v[1-9][0-9]{0,9}-[a-f0-9]{64}$/)).min(1).max(100);
const CloudTransferSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("stage") }).strict(),
  z.object({ action: z.literal("send"), sourceJobId: BackupCopyJobIdSchema, snapshotId: BackupSnapshotIdSchema }).strict(),
]);
export type CloudTransfer = z.infer<typeof CloudTransferSchema>;

export const MAX_RECOVERY_KIT_CHARS = 32 * 1024;
export const RecoveryPasswordSchema = z.string().min(16).max(128).regex(/^[ -~]+$/).refine((value) => value.trim().length >= 16);
export const RecoveryKitInputSchema = z.object({
  password: RecoveryPasswordSchema,
  code: z.string().regex(/^\d{6}$/),
}).strict();

export const BackupsIpcRequestSchema = z
  .discriminatedUnion("action", [
    z.object({
      action: z.literal("recoveryKit"),
      password: RecoveryPasswordSchema,
      destinations: z.array(CloudBackupTargetSchema.refine(({ remote }) => "accessToken" in remote
        ? remote.accessToken === "REAUTHORIZE"
        : remote.password === "REAUTHORIZE" && !remote.approvedPrivate)).max(2),
    }).strict(),
    z.object({ action: z.literal("archiveUpload"), ...ArchiveImportSchema.shape, ...ArchiveChunk }).strict(),
    z.object({ action: z.literal("ageChallenge"), recipient: AgeRecipientSchema }).strict(),
    z
      .object({
        action: z.literal("test"),
        target: BackupDispatchTargetSchema,
        probeOnly: z.literal(true).optional(),
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
      })
      .strict(),
    z
      .object({
        ownerArchive: OwnerArchiveSchema.optional(),
        ownerImport: ArchiveImportSchema.optional(),
        action: z.literal("start"),
        transfer: CloudTransferSchema.optional(),
        jobId: BackupCopyJobIdSchema,
        siteId: BackupPathIdSchema,
        serviceInstanceId: BackupPathIdSchema,
        target: BackupDispatchTargetSchema,
        siteType: SiteTypeKeySchema.optional(),
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("localInit"),
        target: LocalBackupTargetSchema,
      })
      .strict(),
    z
      .object({
        action: z.literal("status"),
        jobId: z.string().regex(BACKUP_JOB_ID_PATTERN),
      })
      .strict(),
    z
      .object({
        ownerObjects: ArchiveRemoval.optional(),
        action: z.literal("forget"),
        jobId: z.string().regex(BACKUP_JOB_ID_PATTERN),
        siteId: BackupPathIdSchema,
        target: BackupDispatchTargetSchema,
        snapshotIds: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(100),
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("restore"),
        jobId: BackupOpJobIdSchema,
        siteId: BackupPathIdSchema,
        serviceInstanceId: BackupPathIdSchema,
        target: BackupDispatchTargetSchema,
        snapshotId: BackupSnapshotIdSchema,
        createVolume: z.literal(true).optional(),
        siteType: SiteTypeKeySchema.optional(),
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("archive"),
        jobId: BackupOpJobIdSchema,
        siteId: BackupPathIdSchema,
        target: BackupDispatchTargetSchema,
        snapshotId: BackupSnapshotIdSchema,
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("readArchive"),
        jobId: BackupOpJobIdSchema,
        offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        length: z.number().int().min(1).max(SITE_FILE_CHUNK_BYTES),
      })
      .strict(),
    z
      .object({
        action: z.literal("discardArchive"),
        jobId: BackupOpJobIdSchema,
      })
      .strict(),
    z
      .object({
        action: z.literal("settle"),
        jobId: BackupOpJobIdSchema,
      })
      .strict(),
    z
      .object({
        action: z.literal("panelStart"),
        transfer: CloudTransferSchema.optional(),
        jobId: BackupCopyJobIdSchema,
        // The dump file the API keeps until both copies settle; the second copy (`op_x-t2`) re-reads the first one's.
        dumpId: BackupOpJobIdSchema.optional(),
        target: BackupDispatchTargetSchema,
        masterKey: z.string().regex(/^[0-9a-f]{64}$/),
        retentionDays: z.number().int().min(1).max(365),
      })
      .strict(),
    z
      .object({
        action: z.literal("siteState"),
        siteId: BackupPathIdSchema,
        serviceInstanceId: BackupPathIdSchema,
        siteType: SiteTypeKeySchema.optional(),
      })
      .strict(),
    // Read-only: does anything hold the site, so the API can refuse a delete before it drops the databases (#221).
    z
      .object({
        action: z.literal("siteIdle"),
        siteId: BackupPathIdSchema,
      })
      .strict(),
    // Applications (ADR-0038). The executor names the volumes itself from the stack id and the keys.
    z
      .object({
        ownerArchive: OwnerArchiveSchema.optional(),
        ownerImport: ArchiveImportSchema.optional(),
        action: z.literal("stackStart"),
        transfer: CloudTransferSchema.optional(),
        livePlan: ApprovedStackPlanSchema.optional(),
        jobId: BackupCopyJobIdSchema,
        stackId: BackupStackIdSchema,
        organizationId: z.string().regex(APP_FOREIGN_ID_PATTERN),
        volumeKeys: BackupStackVolumeKeysSchema,
        target: BackupDispatchTargetSchema,
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("stackRestore"),
        // Only the read-only repository is selected by this id. Volume ownership always follows stackId.
        sourceStackId: BackupStackIdSchema.optional(),
        jobId: z.string().regex(APP_STACK_RESTORE_JOB_ID_PATTERN),
        stackId: BackupStackIdSchema,
        organizationId: z.string().regex(APP_FOREIGN_ID_PATTERN),
        volumeKeys: BackupStackVolumeKeysSchema,
        target: BackupDispatchTargetSchema,
        snapshotId: BackupSnapshotIdSchema,
        // The next copy of the same backup, on another destination. The same job tries it, once, only when the first
        // could not be opened and nothing was written (ADR-0038 K5).
        fallback: AppStackRestoreSourceSchema.optional(),
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict(),
    // The tar archive of one application's backup, for the server administrator's download (#61). The job reads the
    // snapshot in the repository and writes one file in the executor's archives folder (read with `readArchive`, dropped
    // with `discardArchive`, both by this job id); it never reads or mounts a volume of the application.
    z
      .object({
        action: z.literal("stackArchive"),
        jobId: BackupOpJobIdSchema,
        stackId: BackupStackIdSchema,
        target: BackupDispatchTargetSchema,
        snapshotId: BackupSnapshotIdSchema,
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict(),
    z
      .object({
        ownerObjects: ArchiveRemoval.optional(),
        action: z.literal("stackForget"),
        jobId: z.string().regex(BACKUP_JOB_ID_PATTERN),
        stackId: BackupStackIdSchema,
        target: BackupDispatchTargetSchema,
        snapshotIds: z.array(BackupSnapshotIdSchema).min(1).max(100).optional(),
        // Copies that never recorded a snapshot id: the executor finds their snapshots by the tag of the job that made them.
        jobIds: z
          .array(BackupCopyJobIdSchema)
          .min(1)
          .max(100)
          .refine((ids) => new Set(ids).size === ids.length, { message: "Each job once." })
          .optional(),
        backupKeyOverride: BackupKeyOverrideSchema.optional(),
        repoKeyScope: BackupRepoKeyScopeSchema.optional(),
      })
      .strict()
      .refine((r) => r.snapshotIds !== undefined || r.jobIds !== undefined, {
        message: "A forget names a snapshot or a job.",
      }),
  ])
  .superRefine((req, ctx) => {
    if ("ownerImport" in req && req.ownerImport && (req.ownerArchive || req.transfer?.action === "send")) {
      ctx.addIssue({ code: "custom", path: ["ownerImport"], message: "Invalid archive import" });
    }
    if ("ownerObjects" in req && req.ownerObjects && !CloudBackupTargetSchema.safeParse(req.target).success) {
      ctx.addIssue({ code: "custom", path: ["ownerObjects"], message: "Cloud destination required" });
    }
    if ("ownerArchive" in req && req.ownerArchive && req.transfer?.action !== "send") {
      ctx.addIssue({ code: "custom", path: ["ownerArchive"], message: "Cloud destination required" });
    }
    if ("transfer" in req && req.transfer &&
        (!("kind" in req.target) || req.target.kind !== "cloud" ||
          (req.transfer.action === "send" && req.jobId === req.transfer.sourceJobId))) {
      ctx.addIssue({ code: "custom", path: ["transfer"], message: "Invalid cloud transfer" });
    }
    if (req.action === "test" && req.probeOnly === true && isLocalBackupTarget(req.target)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["probeOnly"],
        message: "Probe-only backup tests are only supported for S3 targets",
      });
    }
    if ("repoKeyScope" in req && req.repoKeyScope !== undefined && req.backupKeyOverride === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["backupKeyOverride"],
        message: "repoKeyScope requires backupKeyOverride",
      });
    }
    if (req.action === "stackRestore" && [req.repoKeyScope, req.fallback?.repoKeyScope].some(
      (scope) => scope !== undefined && scope.organizationId !== req.organizationId,
    )) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["repoKeyScope"], message: "Restore keys must belong to this organization" });
    }
    if (
      req.action === "stackRestore" &&
      req.fallback?.repoKeyScope !== undefined &&
      req.fallback.backupKeyOverride === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fallback", "backupKeyOverride"],
        message: "fallback.repoKeyScope requires fallback.backupKeyOverride",
      });
    }
  });

const BackupCountSchema = z.number().int().nonnegative();

export const BackupTestResultSchema = z
  .object({
    outcome: z.enum(["ok", "failed"]),
    problem: z.enum(BACKUP_FAILURE_CLASSES).nullable(),
    // Cloud capacity is optional. Only local targets can return an executor root.
    availableBytes: BackupCountSchema.optional(),
    totalBytes: BackupCountSchema.optional(),
    localRoot: z.string().max(255).regex(/^\/[A-Za-z0-9._@+/-]*$/).optional(),
  })
  .strict();

export type BackupTestResult = z.infer<typeof BackupTestResultSchema>;

export const BackupJobStatusSchema = z
  .object({
    jobId: z.string().regex(BACKUP_JOB_ID_PATTERN),
    state: z.enum(BACKUP_JOB_STATES),
    failure: z.enum(BACKUP_FAILURE_CLASSES).nullable(),
    snapshot: z
      .object({
        snapshotId: z.string().regex(/^[0-9a-f]{64}$/),
        bytesAdded: BackupCountSchema,
        totalBytes: BackupCountSchema,
        fileCount: BackupCountSchema,
        durationMs: BackupCountSchema,
      })
      .strict()
      .nullable(),
    archive: z
      .object({
        sizeBytes: BackupCountSchema,
        readyAt: z.string().datetime(),
        expiresAt: z.string().datetime(),
      })
      .strict()
      .nullable()
      .optional(),
    // A failed write-back of an application that provably left every volume as it found it (ADR-0038 K5). Absent says nothing.
    wroteNothing: z.literal(true).optional(),
  })
  .strict();

export type BackupJobStatus = z.infer<typeof BackupJobStatusSchema>;

export const BackupArchiveChunkSchema = z
  .object({
    dataBase64: SiteFileChunkBase64Schema,
    size: BackupCountSchema,
    eof: z.boolean(),
  })
  .strict();

export type BackupArchiveChunk = z.infer<typeof BackupArchiveChunkSchema>;

export const BackupSiteStateSchema = z
  .object({ filesVolume: z.boolean(), container: z.boolean() })
  .strict();
export type BackupSiteState = z.infer<typeof BackupSiteStateSchema>;

/** What holds a site, nothing else: a job on its lane ("job"), or a restore note that has not ended ("restore"). */
export const BackupSiteIdleSchema = z
  .object({ busy: z.enum(["job", "restore"]).nullable() })
  .strict();
export type BackupSiteIdle = z.infer<typeof BackupSiteIdleSchema>;

export type BackupsIpcRequest = z.infer<typeof BackupsIpcRequestSchema>;
export type BackupsAction = BackupsIpcRequest["action"];

export const BACKUPS_RESULT_SCHEMAS = {
  recoveryKit: z.object({
    armored: z.string().max(MAX_RECOVERY_KIT_CHARS).regex(/^-----BEGIN AGE ENCRYPTED FILE-----\n[A-Za-z0-9+/=\n]+\n-----END AGE ENCRYPTED FILE-----\n?$/),
  }).strict(),
  archiveUpload: z.object({ verified: z.boolean() }).strict(),
  ageChallenge: z.object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    challenge: z.string().max(4096).startsWith("-----BEGIN AGE ENCRYPTED FILE-----"),
  }).strict(),
  test: BackupTestResultSchema,
  localInit: BackupTestResultSchema,
  start: BackupJobStatusSchema,
  status: BackupJobStatusSchema,
  forget: BackupJobStatusSchema,
  restore: BackupJobStatusSchema,
  archive: BackupJobStatusSchema,
  readArchive: BackupArchiveChunkSchema,
  discardArchive: z.object({ discarded: z.boolean() }).strict(),
  settle: BackupJobStatusSchema,
  panelStart: BackupJobStatusSchema,
  siteState: BackupSiteStateSchema,
  siteIdle: BackupSiteIdleSchema,
  stackStart: BackupJobStatusSchema,
  stackRestore: BackupJobStatusSchema,
  stackArchive: BackupJobStatusSchema,
  stackForget: BackupJobStatusSchema,
} as const satisfies { [K in BackupsAction]: z.ZodType };

export type BackupsResultByAction = {
  [K in BackupsAction]: z.infer<(typeof BACKUPS_RESULT_SCHEMAS)[K]>;
};

// ---------------------------------------------------------------------------------------------------------------
// Manual TLS store (POST /v1/ingress/manual-tls). PEM goes in only; no result ever carries a PEM or a private key.
// ---------------------------------------------------------------------------------------------------------------

export const TlsVersionIdSchema = z.string().regex(TLS_VERSION_ID_PATTERN);
const TlsFingerprintSchema = z.string().regex(TLS_FINGERPRINT_PATTERN);
const TlsHostnameSchema = z.string().min(1).max(253);

export const MANUAL_TLS_ACTIONS = ["putVersion", "publish", "probe", "inventory", "gc"] as const;
export type ManualTlsAction = (typeof MANUAL_TLS_ACTIONS)[number];
export const MANUAL_TLS_FULLCHAIN_MAX_CHARS = 600_000;
export const MANUAL_TLS_KEY_MAX_CHARS = 64_000;
export const MANUAL_TLS_PUBLISH_MAX_ENTRIES = 500;
export const MANUAL_TLS_PUBLISH_MAX_HOSTS_PER_ENTRY = 64;
export const MANUAL_TLS_MAX_EXPECTATIONS = 200;

export const ManualTlsIpcRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("putVersion"),
      versionId: TlsVersionIdSchema,
      fullchainPem: z.string().min(1).max(MANUAL_TLS_FULLCHAIN_MAX_CHARS),
      keyPem: z.string().min(1).max(MANUAL_TLS_KEY_MAX_CHARS),
      fingerprintSha256: TlsFingerprintSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("publish"),
      baseGeneration: z.number().int().min(0),
      entries: z
        .array(
          z
            .object({
              versionId: TlsVersionIdSchema,
              assignedHosts: z.array(TlsHostnameSchema).min(1).max(MANUAL_TLS_PUBLISH_MAX_HOSTS_PER_ENTRY),
            })
            .strict(),
        )
        .max(MANUAL_TLS_PUBLISH_MAX_ENTRIES),
      expect: z
        .array(
          z
            .object({
              hostname: TlsHostnameSchema,
              fingerprintSha256: TlsFingerprintSchema.optional(),
              notFingerprintSha256: TlsFingerprintSchema.optional(),
            })
            .strict(),
        )
        .max(MANUAL_TLS_MAX_EXPECTATIONS),
      /** Administrator-confirmed cold cleanup of acme.json (proxy stopped); false when omitted. */
      evictAcme: z.boolean().default(false),
    })
    .strict(),
  z.object({ action: z.literal("probe"), hostnames: z.array(TlsHostnameSchema).min(1).max(MANUAL_TLS_MAX_EXPECTATIONS) }).strict(),
  z.object({ action: z.literal("inventory") }).strict(),
  z.object({ action: z.literal("gc"), baseGeneration: z.number().int().min(0) }).strict(),
]);
/** What a caller sends (evictAcme optional). The executor parses it into ManualTlsIpcRequestParsed. */
export type ManualTlsIpcRequest = z.input<typeof ManualTlsIpcRequestSchema>;
export type ManualTlsIpcRequestParsed = z.output<typeof ManualTlsIpcRequestSchema>;

export const SniViolationWireSchema = z
  .object({
    kind: z.enum(SNI_VIOLATIONS),
    hostname: z.string().max(253),
    versionId: TlsVersionIdSchema.nullable(),
    blockerIds: z.array(z.string().min(1).max(128)),
  })
  .strict();

export const ManualTlsServedSchema = z
  .object({ hostname: TlsHostnameSchema, fingerprintSha256: TlsFingerprintSchema.nullable() })
  .strict();

export const MANUAL_TLS_PUBLISH_OUTCOMES = [
  "served",
  "not_served_reverted",
  "acme_eviction_required",
  "manual_overlap",
  "captures_host",
  "start_failed_restored",
] as const;
export type ManualTlsPublishOutcome = (typeof MANUAL_TLS_PUBLISH_OUTCOMES)[number];

const GenerationSchema = z.number().int().min(0);

export const MANUAL_TLS_RESULT_SCHEMAS = {
  putVersion: z.object({ versionId: TlsVersionIdSchema, written: z.boolean() }).strict(),
  publish: z
    .object({
      generation: GenerationSchema,
      outcome: z.enum(MANUAL_TLS_PUBLISH_OUTCOMES),
      served: z.array(ManualTlsServedSchema),
      violations: z.array(SniViolationWireSchema),
      evicted: z.array(z.object({ resolver: z.string().max(64), main: z.string().max(253) }).strict()),
      collateralHosts: z.array(TlsHostnameSchema),
    })
    .strict(),
  probe: z.object({ served: z.array(ManualTlsServedSchema) }).strict(),
  inventory: z
    .object({
      generation: GenerationSchema,
      verified: z.boolean(),
      versions: z.array(
        z
          .object({
            versionId: TlsVersionIdSchema,
            fingerprintSha256: TlsFingerprintSchema,
            notAfter: z.string().datetime({ offset: true }),
            names: z.array(z.string().max(253)),
          })
          .strict(),
      ),
      entries: z.array(z.object({ versionId: TlsVersionIdSchema, assignedHosts: z.array(TlsHostnameSchema) }).strict()),
      missing: z.array(TlsVersionIdSchema),
      acme: z.array(
        z
          .object({
            id: z.string().min(1).max(128),
            resolver: z.string().max(64),
            names: z.array(z.string().max(253)),
            notAfter: z.string().datetime({ offset: true }),
          })
          .strict(),
      ),
    })
    .strict(),
  gc: z.object({ removed: z.array(TlsVersionIdSchema) }).strict(),
} as const satisfies Record<ManualTlsAction, z.ZodType>;
export type ManualTlsResultByAction = { [A in ManualTlsAction]: z.infer<(typeof MANUAL_TLS_RESULT_SCHEMAS)[A]> };
