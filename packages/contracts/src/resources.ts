import { z } from "zod";
import { PresetRoleNameSchema } from "./permissions.js";
import { SiteDomainSchema, SUPPORTED_PHP_VERSIONS } from "./site-runtime.js";
import { CertificateAlertDtoSchema } from "./site-domains.js";
import { AdminSiteTemplateRefDtoSchema } from "./site-templates/dto.js";
import { SiteTypeKeySchema } from "./site-types/keys.js";
import {
  NodeNetworkExposureSchema,
  NodeRoleSchema,
  NodeTransportModeSchema,
} from "./nodes.js";
import { SharedReadinessReportSchema } from "./pools.js";
import { HaTierSchema, WarmFailoverIntervalMinutesSchema } from "./ha-workloads.js";

export const PLATFORM_OPS_ORG_ID = "org_platform_ops";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);

export const FORBIDDEN_PUBLIC_DTO_KEYS = [
  "dockerContainerId",
  "dockerNetworkId",
  "dockerVolumeName",
  "internalDockerRef",
  "socketPath",
  "dockerSocket",
  "hostPath",
  "bindMount",
  "secretRef",
  "password",
  "passwordHash",
  "accessToken",
  "refreshToken",
  "privateKey",
  "privateKeyPem",
  "keyPem",
  "apiKey",
  "ciphertext",
  "ciphertextBase64",
  "ivBase64",
  "authTagBase64",
  "secretValue",
  "resolvedSecrets",
  "secretAccessKey",
  "token",
  "registryAuth",
  "sshPassword",
  "sshPrivateKey",
  "sshPassphrase",
  "sudoPassword",
  "backupKeyOverride",
  "backup_key_override",
] as const;

const FORBIDDEN_KEY_PATTERN =
  /^(dockerContainerId|dockerNetworkId|dockerVolumeName|internalDockerRef|socketPath|dockerSocket|hostPath|bindMount|secretRef|password|passwordHash|accessToken|refreshToken|privateKey|privateKeyPem|keyPem|apiKey|ciphertext|ciphertextBase64|ivBase64|authTagBase64|secretValue|resolvedSecrets|secretAccessKey|token|registryAuth|sshPassword|sshPrivateKey|sshPassphrase|sudoPassword|backupKeyOverride|docker_container_id|docker_network_id|docker_volume_name|internal_docker_ref|socket_path|docker_socket|host_path|bind_mount|secret_ref|password_hash|access_token|refresh_token|private_key|private_key_pem|key_pem|api_key|ciphertext_base64|iv_base64|auth_tag_base64|secret_value|resolved_secrets|secret_access_key|registry_auth|ssh_password|ssh_private_key|ssh_passphrase|sudo_password|backup_key_override)$/i;

export function findForbiddenPublicDtoKeys(value: unknown): string[] {
  const found: string[] = [];

  function walk(current: unknown, pathPrefix: string): void {
    if (current === null || typeof current !== "object") {
      return;
    }

    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        walk(current[index], `${pathPrefix}[${String(index)}]`);
      }
      return;
    }

    for (const [key, nested] of Object.entries(current as Record<string, unknown>)) {
      const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (FORBIDDEN_KEY_PATTERN.test(key)) {
        found.push(fullPath);
      }
      walk(nested, fullPath);
    }
  }

  walk(value, "");
  return found;
}

export const UNSAFE_DOCKER_KEYS = new Set([
  "privileged",
  "hostPath",
  "binds",
  "dockerSocket",
  "capAdd",
  "devices",
  "dockerEndpoint",
  "dockerFlags",
  "networkMode",
  "pidMode",
  "ipcMode",
]);

export function findUnsafeDockerInputFields(value: unknown): string[] {
  const violations: string[] = [];

  function walk(current: unknown, pathPrefix: string): void {
    if (current === null || typeof current !== "object") {
      if (typeof current === "string" && current.includes("/var/run/docker.sock")) {
        violations.push(pathPrefix);
      }
      return;
    }

    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) {
        walk(current[i], `${pathPrefix}[${i}]`);
      }
      return;
    }

    for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
      const fullPath = pathPrefix ? `${pathPrefix}.${k}` : k;

      if (
        k === "privileged" &&
        (v === true || v === "true" || v === 1)
      ) {
        violations.push(fullPath);
      } else if (
        k === "hostPath" ||
        k === "binds" ||
        k === "dockerSocket" ||
        k === "capAdd" ||
        k === "devices" ||
        k === "dockerEndpoint" ||
        k === "dockerFlags"
      ) {
        violations.push(fullPath);
      } else if (
        (k === "networkMode" || k === "pidMode" || k === "ipcMode") &&
        v === "host"
      ) {
        violations.push(fullPath);
      } else if (typeof v === "string" && v.includes("/var/run/docker.sock")) {
        violations.push(fullPath);
      }

      walk(v, fullPath);
    }
  }

  walk(value, "");
  return violations;
}

const PLAINTEXT_SECRET_KEY_PATTERN =
  /^(password|secret|masterKey|apiKey|privateKey|privateKeyPem|keyPem|token|connectionString|secretValue|resolvedSecrets|backupKeyOverride|api_key|private_key|private_key_pem|key_pem|connection_string|client_secret|auth_token|secret_value|resolved_secrets|backup_key_override)$/i;

export function findPlaintextSecretKeys(value: unknown): string[] {
  const violations: string[] = [];

  function walk(current: unknown, pathPrefix: string): void {
    if (current === null || typeof current !== "object") {
      return;
    }

    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) {
        walk(current[i], `${pathPrefix}[${i}]`);
      }
      return;
    }

    for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
      const fullPath = pathPrefix ? `${pathPrefix}.${k}` : k;
      if (PLAINTEXT_SECRET_KEY_PATTERN.test(k) && v !== null && v !== undefined && v !== "") {
        violations.push(fullPath);
      }
      walk(v, fullPath);
    }
  }

  walk(value, "");
  return violations;
}

/**
 * A PEM block up to its END line, or to the end of the string when the text is cut short. The label is any 1..64
 * characters that are neither a line break nor a dash (`X9.42 DH PRIVATE KEY`, lowercase labels): bounded, so linear.
 */
const PEM_BLOCK_PATTERN = /-----BEGIN [^\r\n-]{1,64}-----[\s\S]*?(?:-----END [^\r\n-]{1,64}-----|$)/g;

export function redactSensitiveString(str: string): string {
  return str
    .replace(PEM_BLOCK_PATTERN, "[REDACTED_PEM]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]");
}

/** Paths of the strings that carry (part of) a PEM block: they must never reach logs, outbox or audit. */
export function findPemValues(value: unknown): string[] {
  const found: string[] = [];

  function walk(current: unknown, pathPrefix: string): void {
    if (typeof current === "string") {
      if (current.includes("-----BEGIN")) {
        found.push(pathPrefix);
      }
      return;
    }
    if (current === null || typeof current !== "object") {
      return;
    }
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        walk(current[index], `${pathPrefix}[${String(index)}]`);
      }
      return;
    }
    for (const [key, nested] of Object.entries(current as Record<string, unknown>)) {
      walk(nested, pathPrefix ? `${pathPrefix}.${key}` : key);
    }
  }

  walk(value, "");
  return found;
}

export function redactSensitiveValue<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string") {
      return redactSensitiveString(value) as unknown as T;
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item)) as unknown as T;
  }

  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY_PATTERN.test(k) || PLAINTEXT_SECRET_KEY_PATTERN.test(k)) {
      result[k] = "[REDACTED]";
    } else {
      result[k] = redactSensitiveValue(v);
    }
  }
  return result as unknown as T;
}

/**
 * A quoted value up to its closing quote, or to the end of the line when the quote is cut off. A backslash escapes the next
 * character and a doubled quote is one quote, so a password that holds a quote is masked whole.
 *
 * A value that opens with a doubled quote (`''x''`, SQL quoted again inside another string) runs to the next doubled quote,
 * or to the end of the line. It is taken for that only when something other than a space, `;`, `,`, `)` or the end follows
 * the pair, so an empty `''` stays empty (`d` is the second quote of the pair). Every alternative takes one character or one
 * fixed pair and the group never backtracks into itself, so it is linear.
 */
const QUOTED_VALUE = String.raw`(?<q>['"])(?:(?<d>\k<q>)(?![\s;,)]|$)(?:(?!\k<q>\k<q>)[^\r\n])*(?:\k<q>\k<q>)?|(?:(?!\k<q>)[^\\\r\n]|\\[^\r\n]|\k<q>\k<q>)*\k<q>?)`;

/**
 * Where a database password sits in the SQL of a failed job (MariaDB quotes the SQL it refuses): `p` is what stays, then the
 * value. These apply to every string of a row. Every gap is bounded, so no pattern backtracks over a long run.
 */
const AUDIT_SQL_PASSWORD_RULES: readonly RegExp[] = [
  // IDENTIFIED BY 'x', IDENTIFIED WITH <plugin> BY 'x', IDENTIFIED BY PASSWORD 'hash'.
  new RegExp(String.raw`\b(?<p>IDENTIFIED\s{1,64}(?:WITH\s{1,64}\w{1,64}\s{1,64})?BY\s{1,64}(?:PASSWORD\s{1,64})?)${QUOTED_VALUE}`, "gi"),
  // SET PASSWORD [FOR user] = 'x' and = PASSWORD('x').
  new RegExp(String.raw`\b(?<p>SET\s{1,64}PASSWORD\b[^=\r\n]{0,200}=\s{0,64}(?:PASSWORD\s{0,64}\(\s{0,64})?)${QUOTED_VALUE}`, "gi"),
  new RegExp(String.raw`\b(?<p>PASSWORD\s{0,64}\(\s{0,64})${QUOTED_VALUE}`, "gi"),
];

/**
 * A command line echoed in the raw output of a failed job: --password=x, MYSQL_PWD=x and -px. These read the text of a shell
 * line, so they apply only to the raw output (see AUDIT_RAW_OUTPUT_KEYS): in any other string a word like `-print`, `-port`
 * or `-prod` is not a password. `-p` counts only where it starts a word and a value follows it, so `mkdir -p /x` and
 * `--skip-password` stay.
 */
const AUDIT_COMMAND_PASSWORD_RULES: readonly RegExp[] = [
  new RegExp(String.raw`(?<p>--password=)(?:${QUOTED_VALUE}|\S*)`, "gi"),
  new RegExp(String.raw`\b(?<p>MYSQL_PWD=)(?:${QUOTED_VALUE}|\S*)`, "gi"),
  new RegExp(String.raw`(?<![^\s'"])(?<p>-p)(?:${QUOTED_VALUE}|\S+)`, "g"),
];

/**
 * The keys that hold the raw output of a failed job, compared in lower case without `_` and `-`. The writers name it
 * `outputTail` (a site provisioning step and a site domains job); there is no other name in any writer.
 */
const AUDIT_RAW_OUTPUT_KEYS: ReadonlySet<string> = new Set(["outputtail"]);

function redactAuditPasswords(str: string, rules: readonly RegExp[]): string {
  let out = str;
  for (const rule of rules) {
    out = out.replace(rule, (...args: unknown[]) => {
      const match = args[0] as string;
      const { p, q, d } = args[args.length - 1] as { p: string; q?: string; d?: string };
      if (!q) return `${p}[REDACTED]`;
      // An empty value (`''` or `""`) is no password: it stays as it was written.
      if (match === `${p}${q}${q}`) return match;
      const doubled = d ? `${q}${q}` : q;
      return `${p}${doubled}[REDACTED]${doubled}`;
    });
  }
  return out;
}

/** Every string of the value, with the command-line rules too where the path runs under a raw output key. */
function redactAuditStrings(value: unknown, raw: boolean): unknown {
  if (typeof value === "string") {
    const sql = redactAuditPasswords(value, AUDIT_SQL_PASSWORD_RULES);
    return raw ? redactAuditPasswords(sql, AUDIT_COMMAND_PASSWORD_RULES) : sql;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactAuditStrings(item, raw));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      redactAuditStrings(v, raw || AUDIT_RAW_OUTPUT_KEYS.has(k.toLowerCase().replace(/[_-]/g, ""))),
    ]),
  );
}

/**
 * The details of an audit row as a reader may see them. A row is append-only, so a password that reached one before the
 * writers were fixed (a cut-off piece of it in a failed job's output tail) is masked here, on read: key names, PEM blocks
 * and bearer tokens first, then, in every string, the password of IDENTIFIED BY, IDENTIFIED WITH <plugin> BY, PASSWORD('...')
 * and SET PASSWORD, and, in the raw output of a failed job (`outputTail`) only, --password=, -p and MYSQL_PWD=.
 */
export function redactAuditDetails(details: Record<string, unknown>): Record<string, unknown> {
  return redactAuditStrings(redactSensitiveValue(details), false) as Record<string, unknown>;
}

// Envelopes
export const ReadMetaSchema = z.object({
  total: z.number().int().nonnegative().optional(),
  cursor: z.string().nullable().optional(),
  requestId: z.string().min(1),
  timestamp: IsoDateTimeSchema,
});
export type ReadMeta = z.infer<typeof ReadMetaSchema>;

export const CursorPageSchema = z.object({
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});
export type CursorPage = z.infer<typeof CursorPageSchema>;

export function createSingleReadSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    data: itemSchema,
  });
}

export function createPaginatedListSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    data: z.array(itemSchema),
    meta: ReadMetaSchema,
    page: CursorPageSchema,
  });
}

// Capabilities
export const RUNTIME_BACKENDS = ["linux-systemd", "local-simulator", "disabled"] as const;
export const RuntimeBackendSchema = z.enum(RUNTIME_BACKENDS);
export type RuntimeBackend = z.infer<typeof RuntimeBackendSchema>;

/** SFTP is available only when the control plane runs on the Linux systemd backend. */
export function isSftpAvailable(runtimeBackend: RuntimeBackend): boolean {
  return runtimeBackend === "linux-systemd";
}

/** phpMyAdmin runs only on the Linux systemd backend. */
export function isPhpMyAdminAvailable(runtimeBackend: RuntimeBackend): boolean {
  return runtimeBackend === "linux-systemd";
}

/** Site backups run only on the Linux systemd backend. */
export function isBackupAvailable(runtimeBackend: RuntimeBackend): boolean {
  return runtimeBackend === "linux-systemd";
}

/** WordPress tools run only on the Linux systemd backend. */
export function isWordpressToolsAvailable(runtimeBackend: RuntimeBackend): boolean {
  return runtimeBackend === "linux-systemd";
}

/** Imported (manual) TLS certificates run only on the Linux systemd backend. */
export function isManualTlsAvailable(runtimeBackend: RuntimeBackend): boolean {
  return runtimeBackend === "linux-systemd";
}

/** A backup destination on this server's own disk runs only on the Linux systemd backend. */
export function isLocalBackupTargetsAvailable(runtimeBackend: RuntimeBackend): boolean {
  return runtimeBackend === "linux-systemd";
}

/** Encrypted backup export: designed, not built (an owner decision, issue #101). */
export function isEncryptedBackupExportAvailable(_runtimeBackend: RuntimeBackend): boolean {
  return false;
}

/**
 * HCP-SPEC-005 feature switches. A server takes them from its runtime backend (`appFeaturesFor`); only a test injects
 * another value.
 */
export interface AppFeatureFlags {
  readonly applicationTemplatesAvailable: boolean;
  readonly applicationStacksAvailable: boolean;
  readonly stackPublicPortsAvailable: boolean;
  readonly gitBuildsAvailable: boolean;
}
export const APP_FEATURES_OFF: AppFeatureFlags = Object.freeze({
  applicationTemplatesAvailable: false,
  applicationStacksAvailable: false,
  stackPublicPortsAvailable: false,
  gitBuildsAvailable: false,
});
const APP_FEATURES_LINUX_SYSTEMD: AppFeatureFlags = Object.freeze({
  ...APP_FEATURES_OFF,
  applicationTemplatesAvailable: true,
  applicationStacksAvailable: true,
});

/**
 * The application features of a runtime backend (ADR-0036 §2.10): the template catalog and the stacks run only on the
 * Linux systemd backend; public ports and Git builds run nowhere.
 */
export function appFeaturesFor(runtimeBackend: RuntimeBackend): AppFeatureFlags {
  return runtimeBackend === "linux-systemd" ? APP_FEATURES_LINUX_SYSTEMD : APP_FEATURES_OFF;
}

export const PlatformCapabilitiesDtoSchema = z.object({
  phase: z.enum(["phase-1", "phase-2"]),
  runtimeBackend: RuntimeBackendSchema.default("disabled"),
  hostingMode: z.literal("dedicated"),
  sharedHostingEnabled: z.literal(false),
  dockerExecutorRuntimeAvailable: z.boolean(),
  hostAgentRuntimeAvailable: z.boolean(),
  acmeTlsRuntimeAvailable: z.boolean(),
  sftpAvailable: z.boolean(),
  phpMyAdminAvailable: z.boolean(),
  productionBackupRuntimeAvailable: z.boolean(),
  wordpressToolsAvailable: z.boolean(),
  manualTlsCertificatesAvailable: z.boolean().default(false),
  localBackupTargetsAvailable: z.boolean().default(false),
  encryptedBackupExportAvailable: z.boolean().default(false),
  applicationTemplatesAvailable: z.boolean().default(false),
  applicationStacksAvailable: z.boolean().default(false),
  stackPublicPortsAvailable: z.boolean().default(false),
  gitBuildsAvailable: z.boolean().default(false),
});
export type PlatformCapabilitiesDto = z.infer<typeof PlatformCapabilitiesDtoSchema>;

export const DEFAULT_PLATFORM_CAPABILITIES: PlatformCapabilitiesDto = Object.freeze({
  phase: "phase-1",
  runtimeBackend: "disabled",
  hostingMode: "dedicated",
  sharedHostingEnabled: false,
  dockerExecutorRuntimeAvailable: false,
  hostAgentRuntimeAvailable: false,
  acmeTlsRuntimeAvailable: false,
  sftpAvailable: false,
  phpMyAdminAvailable: false,
  productionBackupRuntimeAvailable: false,
  wordpressToolsAvailable: false,
  manualTlsCertificatesAvailable: false,
  localBackupTargetsAvailable: false,
  encryptedBackupExportAvailable: false,
  applicationTemplatesAvailable: false,
  applicationStacksAvailable: false,
  stackPublicPortsAvailable: false,
  gitBuildsAvailable: false,
});

export interface CreatePlatformCapabilitiesOptions {
  readonly runtimeBackend: RuntimeBackend;
  readonly dockerExecutorRuntimeAvailable?: boolean;
  readonly hostAgentRuntimeAvailable?: boolean;
  /** Left out, the features are those of the runtime backend (`appFeaturesFor`). */
  readonly appFeatures?: AppFeatureFlags;
}

export function createPlatformCapabilities(
  options: CreatePlatformCapabilitiesOptions,
): PlatformCapabilitiesDto {
  const isDisabled = options.runtimeBackend === "disabled";
  const appFeatures = options.appFeatures ?? appFeaturesFor(options.runtimeBackend);
  return Object.freeze(
    PlatformCapabilitiesDtoSchema.parse({
      phase: isDisabled ? "phase-1" : "phase-2",
      runtimeBackend: options.runtimeBackend,
      hostingMode: "dedicated",
      sharedHostingEnabled: false,
      dockerExecutorRuntimeAvailable: isDisabled
        ? false
        : Boolean(options.dockerExecutorRuntimeAvailable),
      hostAgentRuntimeAvailable: isDisabled
        ? false
        : Boolean(options.hostAgentRuntimeAvailable),
      acmeTlsRuntimeAvailable: options.runtimeBackend === "linux-systemd",
      sftpAvailable: isSftpAvailable(options.runtimeBackend),
      phpMyAdminAvailable: isPhpMyAdminAvailable(options.runtimeBackend),
      productionBackupRuntimeAvailable: isBackupAvailable(options.runtimeBackend),
      wordpressToolsAvailable: isWordpressToolsAvailable(options.runtimeBackend),
      manualTlsCertificatesAvailable: isManualTlsAvailable(options.runtimeBackend),
      localBackupTargetsAvailable: isLocalBackupTargetsAvailable(options.runtimeBackend),
      encryptedBackupExportAvailable: isEncryptedBackupExportAvailable(options.runtimeBackend),
      applicationTemplatesAvailable: appFeatures.applicationTemplatesAvailable === true,
      applicationStacksAvailable: appFeatures.applicationStacksAvailable === true,
      stackPublicPortsAvailable: appFeatures.stackPublicPortsAvailable === true,
      gitBuildsAvailable: appFeatures.gitBuildsAvailable === true,
    }),
  );
}

export const OrganizationCapabilitiesDtoSchema = z.object({
  hostingMode: z.enum(["dedicated", "shared"]),
  sharedHostingEnabled: z.literal(false),
  dockerExecutorRuntimeAvailable: z.boolean(),
  hostAgentRuntimeAvailable: z.boolean(),
  acmeTlsRuntimeAvailable: z.boolean(),
  sftpAvailable: z.boolean(),
  phpMyAdminAvailable: z.boolean(),
  productionBackupRuntimeAvailable: z.boolean(),
  wordpressToolsAvailable: z.boolean(),
  manualTlsCertificatesAvailable: z.boolean().default(false),
  localBackupTargetsAvailable: z.boolean().default(false),
  encryptedBackupExportAvailable: z.boolean().default(false),
  applicationTemplatesAvailable: z.boolean().default(false),
  applicationStacksAvailable: z.boolean().default(false),
  stackPublicPortsAvailable: z.boolean().default(false),
  gitBuildsAvailable: z.boolean().default(false),
});
export type OrganizationCapabilitiesDto = z.infer<typeof OrganizationCapabilitiesDtoSchema>;

// Auth & Dev Persona
export const DevPersonaDtoSchema = z.object({
  id: EntityIdSchema,
  email: z.string().email(),
  name: z.string().min(1),
  description: z.string().min(1),
  role: PresetRoleNameSchema,
  organizationId: EntityIdSchema.nullable().optional(),
  globalRoles: z.array(PresetRoleNameSchema),
});
export type DevPersonaDto = z.infer<typeof DevPersonaDtoSchema>;

export const ORGANIZATION_STATUSES = ["active", "suspended", "archived"] as const;
export const OrganizationStatusSchema = z.enum(ORGANIZATION_STATUSES);
export type OrganizationStatus = z.infer<typeof OrganizationStatusSchema>;

export const MeMembershipDtoSchema = z.object({
  id: EntityIdSchema,
  organizationId: EntityIdSchema,
  organizationName: z.string().min(1),
  organizationSlug: z.string().min(1),
  role: PresetRoleNameSchema,
  organizationStatus: OrganizationStatusSchema,
});
export type MeMembershipDto = z.infer<typeof MeMembershipDtoSchema>;

export const SupportAccessDtoSchema = z.object({
  organizationId: EntityIdSchema,
  organizationName: z.string().min(1),
  expiresAt: IsoDateTimeSchema,
});
export type SupportAccessDto = z.infer<typeof SupportAccessDtoSchema>;

export const MeDtoSchema = z.object({
  user: z.object({
    id: EntityIdSchema,
    email: z.string().email(),
    name: z.string().min(1),
    locale: z.enum(["it", "en"]),
    totpEnabled: z.boolean(),
    mustChangePassword: z.boolean(),
    isServerAdmin: z.boolean(),
  }),
  globalRoles: z.array(PresetRoleNameSchema),
  hostingAdminOrgIds: z.array(EntityIdSchema),
  memberships: z.array(MeMembershipDtoSchema),
  platformCapabilities: PlatformCapabilitiesDtoSchema,
  supportAccess: SupportAccessDtoSchema.optional(),
});
export type MeDto = z.infer<typeof MeDtoSchema>;

// Hosts & Allocations
export const HOST_STATUSES = [
  "ready",
  "maintenance",
  "provisioning",
  "draining",
  "drained",
  "offline",
] as const;
export const HostStatusSchema = z.enum(HOST_STATUSES);
export type HostStatus = z.infer<typeof HostStatusSchema>;

export const HOSTING_MODES = ["dedicated", "shared"] as const;
export const HostingModeSchema = z.enum(HOSTING_MODES);
export type HostingMode = z.infer<typeof HostingModeSchema>;

export const HostDtoSchema = z.object({
  id: EntityIdSchema,
  name: z.string().min(1),
  hostname: z.string().min(1),
  ipv4Address: z.string().ipv4(),
  ipv6Address: z.string().ipv6().nullable().optional(),
  status: HostStatusSchema,
  hostingMode: HostingModeSchema,
  totalCpuMilli: z.number().int().positive(),
  totalMemoryBytes: z.string().regex(/^\d+$/),
  totalStorageBytes: z.string().regex(/^\d+$/),
  securityReviewed: z.boolean(),
  sharedApproved: z.boolean(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  clusterId: z.string().optional(),
  clusterName: z.string().nullable().optional(),
  faultDomainId: z.string().optional(),
  faultDomainName: z.string().nullable().optional(),
  nodeRoles: z.array(NodeRoleSchema).optional(),
  transportMode: NodeTransportModeSchema.optional(),
  networkExposure: NodeNetworkExposureSchema.optional(),
  privateIpv4: z.string().ipv4().nullable().optional(),
  publicIpv4: z.string().ipv4().nullable().optional(),
  wireguardIp: z.string().nullable().optional(),
  wireguardEndpoint: z.string().nullable().optional(),
  enrollmentStatus: z.enum(["pending", "enrolled", "revoked"]).optional(),
  fencingEpoch: z.number().int().positive().optional(),
  tunnelConnected: z.boolean().optional(),
  lastHeartbeatAt: IsoDateTimeSchema.nullable().optional(),
  nodePoolId: z.string().nullable().optional(),
  sharedReadiness: SharedReadinessReportSchema.nullable().optional(),
  sharedReadinessCheckedAt: IsoDateTimeSchema.nullable().optional(),
});
export type HostDto = z.infer<typeof HostDtoSchema>;
export const HostSummaryDtoSchema = HostDtoSchema;
export type HostSummaryDto = HostDto;

export const UpdateHostModeInputSchema = z.object({
  hostingMode: HostingModeSchema,
  reason: z.string().min(1).optional(),
});
export type UpdateHostModeInput = z.infer<typeof UpdateHostModeInputSchema>;

export const HostMaintenanceInputSchema = z.object({
  action: z.string().min(1),
  reason: z.string().min(1).optional(),
});
export type HostMaintenanceInput = z.infer<typeof HostMaintenanceInputSchema>;

export const HostSecurityInputSchema = z.object({
  policyRef: z.string().min(1),
  reason: z.string().min(1).optional(),
});
export type HostSecurityInput = z.infer<typeof HostSecurityInputSchema>;

export const HOST_ALLOCATION_STATUSES = ["pending", "active", "suspended", "released"] as const;
export const HostAllocationStatusSchema = z.enum(HOST_ALLOCATION_STATUSES);
export type HostAllocationStatus = z.infer<typeof HostAllocationStatusSchema>;

export const HostAllocationDtoSchema = z.object({
  id: EntityIdSchema,
  hostId: EntityIdSchema,
  organizationId: EntityIdSchema,
  status: HostAllocationStatusSchema,
  hostingMode: HostingModeSchema,
  dedicatedScope: z.boolean(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type HostAllocationDto = z.infer<typeof HostAllocationDtoSchema>;

export const CreateHostAllocationInputSchema = z.object({
  hostId: EntityIdSchema,
  organizationId: EntityIdSchema,
  hostingMode: HostingModeSchema.optional().default("dedicated"),
});
export type CreateHostAllocationInput = z.infer<typeof CreateHostAllocationInputSchema>;

// Service Templates
export const ServiceTemplateDtoSchema = z.object({
  id: EntityIdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().nullable().optional(),
  category: z.string().min(1),
  defaultImage: z.string().min(1),
  defaultPort: z.number().int().positive().nullable().optional(),
  environmentSchema: z.record(z.string(), z.unknown()),
  defaultConfiguration: z.record(z.string(), z.unknown()),
  approvedForDedicated: z.boolean(),
  approvedForShared: z.boolean(),
  minCpuMilli: z.number().int().positive(),
  minMemoryBytes: z.string().regex(/^\d+$/),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ServiceTemplateDto = z.infer<typeof ServiceTemplateDtoSchema>;

export const CreateServiceTemplateInputSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().optional(),
  category: z.string().min(1),
  defaultImage: z.string().min(1),
  defaultPort: z.number().int().positive().optional(),
  environmentSchema: z.record(z.string(), z.unknown()).optional().default({}),
  defaultConfiguration: z.record(z.string(), z.unknown()).optional().default({}),
  approvedForDedicated: z.boolean().optional().default(true),
  approvedForShared: z.boolean().optional().default(false),
  minCpuMilli: z.number().int().positive().optional().default(100),
  minMemoryBytes: z.string().regex(/^\d+$/).optional().default("134217728"),
});
export type CreateServiceTemplateInput = z.infer<typeof CreateServiceTemplateInputSchema>;

// Organizations, Members, Quotas
export const OrganizationSummaryDtoSchema = z.object({
  id: EntityIdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  status: OrganizationStatusSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type OrganizationSummaryDto = z.infer<typeof OrganizationSummaryDtoSchema>;

export const ResourceQuotaDtoSchema = z.object({
  id: EntityIdSchema,
  organizationId: EntityIdSchema,
  hostAllocationId: EntityIdSchema.nullable().optional(),
  maxSites: z.number().int().nonnegative(),
  maxServices: z.number().int().nonnegative(),
  maxCpuMilli: z.number().int().nonnegative(),
  maxMemoryBytes: z.string().regex(/^\d+$/),
  maxStorageBytes: z.string().regex(/^\d+$/),
  usedSites: z.number().int().nonnegative(),
  usedServices: z.number().int().nonnegative(),
  usedCpuMilli: z.number().int().nonnegative(),
  usedMemoryBytes: z.string().regex(/^\d+$/),
  usedStorageBytes: z.string().regex(/^\d+$/),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ResourceQuotaDto = z.infer<typeof ResourceQuotaDtoSchema>;

export const OrganizationDetailDtoSchema = OrganizationSummaryDtoSchema.extend({
  capabilities: OrganizationCapabilitiesDtoSchema,
  quotas: ResourceQuotaDtoSchema.nullable().optional(),
  siteCount: z.number().int().nonnegative(),
  serviceCount: z.number().int().nonnegative(),
  // null: no per-customer site limit
  maxSites: z.number().int().nonnegative().nullable(),
});
export type OrganizationDetailDto = z.infer<typeof OrganizationDetailDtoSchema>;

// Per-customer site limit; a refused create or reassign is QUOTA_EXCEEDED with details [{ field: "sites", reason }]
export const SITE_LIMIT_REACHED_REASON = "site_limit_reached" as const;
// A web address removed from a site is still served by the site's published routes: adding it anywhere is a
// DOMAIN_CONFLICT with details [{ field, reason }] until a route file without it is published
export const DOMAIN_HELD_REASON = "domain_held" as const;
export const MAX_SITES_CEILING = 10_000;
export const UpdateOrganizationSiteLimitInputSchema = z
  .object({ maxSites: z.number().int().min(0).max(MAX_SITES_CEILING).nullable() })
  .strict();
export type UpdateOrganizationSiteLimitInput = z.infer<typeof UpdateOrganizationSiteLimitInputSchema>;
export const OrganizationSiteLimitDtoSchema = z.object({
  organizationId: EntityIdSchema,
  maxSites: z.number().int().nonnegative().nullable(),
  usedSites: z.number().int().nonnegative(),
});
export type OrganizationSiteLimitDto = z.infer<typeof OrganizationSiteLimitDtoSchema>;

/** Upper bound accepted by the admin limit route. */
export const MAX_APP_STACKS_CEILING = 1_000;
export const UpdateOrganizationAppStackLimitInputSchema = z
  .object({ maxAppStacks: z.number().int().min(0).max(MAX_APP_STACKS_CEILING).nullable() })
  .strict();
export type UpdateOrganizationAppStackLimitInput = z.infer<typeof UpdateOrganizationAppStackLimitInputSchema>;
export const OrganizationAppStackLimitDtoSchema = z.object({
  organizationId: EntityIdSchema,
  maxAppStacks: z.number().int().nonnegative().nullable(),
  usedAppStacks: z.number().int().nonnegative(),
});
export type OrganizationAppStackLimitDto = z.infer<typeof OrganizationAppStackLimitDtoSchema>;

/** Upper bounds accepted by the admin route that sets the processor and memory maxima of a customer (issue #171). */
export const MAX_CPU_MILLI_CEILING = 1_024_000; // 1 024 cores
export const MAX_MEMORY_BYTES_CEILING = 4_398_046_511_104; // 4 TiB
/** Both numbers are written together: the quota row is one record, and a half-set pair would be a guess. */
export const UpdateOrganizationResourceLimitsInputSchema = z
  .object({
    maxCpuMilli: z.number().int().min(1).max(MAX_CPU_MILLI_CEILING),
    maxMemoryBytes: z.number().int().min(1).max(MAX_MEMORY_BYTES_CEILING),
  })
  .strict();
export type UpdateOrganizationResourceLimitsInput = z.infer<typeof UpdateOrganizationResourceLimitsInputSchema>;
export const OrganizationResourceLimitsDtoSchema = z.object({
  organizationId: EntityIdSchema,
  maxCpuMilli: z.number().int().nonnegative(),
  maxMemoryBytes: z.number().int().nonnegative(),
  usedCpuMilli: z.number().int().nonnegative(),
  usedMemoryBytes: z.number().int().nonnegative(),
});
export type OrganizationResourceLimitsDto = z.infer<typeof OrganizationResourceLimitsDtoSchema>;

export const MemberDtoSchema = z.object({
  id: EntityIdSchema,
  organizationId: EntityIdSchema,
  userId: EntityIdSchema,
  email: z.string().email(),
  name: z.string().min(1),
  role: z.enum(["customer_owner", "customer_collaborator"]),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type MemberDto = z.infer<typeof MemberDtoSchema>;

export const CreateInvitationInputSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
  role: z.enum(["customer_owner", "customer_collaborator"]),
});
export type CreateInvitationInput = z.infer<typeof CreateInvitationInputSchema>;

export const QUOTA_RESERVATION_STATUSES = ["pending", "committed", "released"] as const;
export const QuotaReservationStatusSchema = z.enum(QUOTA_RESERVATION_STATUSES);
export type QuotaReservationStatus = z.infer<typeof QuotaReservationStatusSchema>;

export const QuotaReservationDtoSchema = z.object({
  id: EntityIdSchema,
  organizationId: EntityIdSchema,
  resourceQuotaId: EntityIdSchema,
  sites: z.number().int().nonnegative(),
  services: z.number().int().nonnegative(),
  cpuMilli: z.number().int().nonnegative(),
  memoryBytes: z.string().regex(/^\d+$/),
  storageBytes: z.string().regex(/^\d+$/),
  status: QuotaReservationStatusSchema,
  idempotencyKey: z.string().min(1),
  expiresAt: IsoDateTimeSchema,
  createdAt: IsoDateTimeSchema,
});
export type QuotaReservationDto = z.infer<typeof QuotaReservationDtoSchema>;

export const CreateQuotaReservationInputSchema = z.object({
  sites: z.number().int().nonnegative().optional().default(0),
  services: z.number().int().nonnegative().optional().default(0),
  cpuMilli: z.number().int().nonnegative().optional().default(0),
  memoryBytes: z.string().regex(/^\d+$/).optional().default("0"),
  storageBytes: z.string().regex(/^\d+$/).optional().default("0"),
  // The Idempotency-Key header's rule (SAFE_IDEMPOTENCY_KEY_PATTERN in apps/api/src/common/control-plane.error.ts): 1 to
  // 255 printable ASCII characters, no space and no control character.
  idempotencyKey: z.string().regex(/^[\x21-\x7E]{1,255}$/),
});
export type CreateQuotaReservationInput = z.infer<typeof CreateQuotaReservationInputSchema>;

// Sites, Services, Revisions, Domains
export const DOMAIN_STATUSES = ["pending", "active", "failed"] as const;
export const DomainStatusSchema = z.enum(DOMAIN_STATUSES);
export type DomainStatus = z.infer<typeof DomainStatusSchema>;

export const DomainDtoSchema = z.object({
  id: EntityIdSchema,
  siteId: EntityIdSchema,
  organizationId: EntityIdSchema,
  hostname: z.string().min(1),
  isPrimary: z.boolean(),
  status: DomainStatusSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type DomainDto = z.infer<typeof DomainDtoSchema>;

export const StackRevisionDtoSchema = z.object({
  id: EntityIdSchema,
  serviceInstanceId: EntityIdSchema,
  organizationId: EntityIdSchema,
  revisionNumber: z.number().int().positive(),
  specHash: z.string().length(64),
  declarativeConfig: z.record(z.string(), z.unknown()),
  secretRefs: z.record(z.string(), z.string()),
  resourceLimits: z
    .object({
      cpuMilli: z.number().int().positive(),
      memoryBytes: z.string().regex(/^\d+$/),
    })
    .nullable(),
  authorId: EntityIdSchema.nullable(),
  createdAt: IsoDateTimeSchema,
});
export type StackRevisionDto = z.infer<typeof StackRevisionDtoSchema>;

export const SERVICE_DESIRED_STATUSES = ["running", "stopped"] as const;
export const ServiceDesiredStatusSchema = z.enum(SERVICE_DESIRED_STATUSES);
export type ServiceDesiredStatus = z.infer<typeof ServiceDesiredStatusSchema>;

export const ServiceInstanceDtoSchema = z.object({
  id: EntityIdSchema,
  siteId: EntityIdSchema,
  organizationId: EntityIdSchema,
  serviceTemplateId: EntityIdSchema,
  name: z.string().min(1),
  desiredStatus: ServiceDesiredStatusSchema,
  currentRevisionId: EntityIdSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ServiceInstanceDto = z.infer<typeof ServiceInstanceDtoSchema>;

export const SITE_STATUSES = ["ready", "deploying", "degraded", "stopped", "maintenance"] as const;
export const SiteStatusSchema = z.enum(SITE_STATUSES);
export type SiteStatus = z.infer<typeof SiteStatusSchema>;

export const DRIFT_STATUSES = ["in_sync", "drifted", "unknown"] as const;
export const DriftStatusSchema = z.enum(DRIFT_STATUSES);
export type DriftStatus = z.infer<typeof DriftStatusSchema>;

export const DriftSummarySchema = z.object({
  totalServices: z.number().int().nonnegative(),
  inSyncCount: z.number().int().nonnegative(),
  driftedCount: z.number().int().nonnegative(),
  unknownCount: z.number().int().nonnegative(),
  overallDriftStatus: DriftStatusSchema,
});
export type DriftSummary = z.infer<typeof DriftSummarySchema>;

export const SiteSummaryDtoSchema = z.object({
  id: EntityIdSchema,
  organizationId: EntityIdSchema,
  hostAllocationId: EntityIdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  status: SiteStatusSchema,
  // null marks a pre-Step-2 row that is not a managed WordPress site
  phpVersion: z.enum(SUPPORTED_PHP_VERSIONS).nullable(),
  // null: not a managed site (made through the generic service routes)
  siteType: SiteTypeKeySchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type SiteSummaryDto = z.infer<typeof SiteSummaryDtoSchema>;

// The PHP versions a change of this one site accepts: the options of the site's own template version, or every supported
// version for a site without one. Optional: only an answer for one site carries it (a list would read one template
// version per row), and an older API leaves it out, so a client falls back to SUPPORTED_PHP_VERSIONS.
const SitePhpVersionsSchema = z.array(z.enum(SUPPORTED_PHP_VERSIONS)).optional();

export const ManagedSiteDtoSchema = SiteSummaryDtoSchema.extend({
  primaryDomain: z.string().nullable(),
  phpVersions: SitePhpVersionsSchema,
});
export type ManagedSiteDto = z.infer<typeof ManagedSiteDtoSchema>;

export const AdminSiteDtoSchema = SiteSummaryDtoSchema.extend({
  primaryDomain: z.string().nullable(),
  // null when the site is held by PLATFORM_OPS_ORG_ID
  owner: z.object({ organizationId: EntityIdSchema, name: z.string() }).nullable(),
  // null: not a managed site (made through the generic service routes)
  template: AdminSiteTemplateRefDtoSchema.nullable(),
  // Whether Try again would be accepted for this site now, with no delete asked: its latest owner change failed and
  // is at least as new as its setup (the owner change is then finished, if its requested owner can still be chosen);
  // otherwise, its stored status is degraded and its last provision failed. The list shown status can say degraded for a site
  // that only stopped running, which has nothing to retry. Absent from an older API: a degraded site is then offered
  // Try again, as before (#341, #346).
  retryable: z.boolean().optional(),
  // Admin-only infrastructure placement metadata; never exposed on tenant-facing site DTOs.
  hostId: EntityIdSchema.optional(),
  hostHostname: z.string().min(1).optional(),
  nodePoolId: EntityIdSchema.nullable().optional(),
  faultDomainName: z.string().min(1).nullable().optional(),
  haTier: HaTierSchema.optional(),
  warmFailoverIntervalMinutes: WarmFailoverIntervalMinutesSchema.nullable().optional(),
  lastWarmSyncAt: IsoDateTimeSchema.nullable().optional(),
});
export type AdminSiteDto = z.infer<typeof AdminSiteDtoSchema>;

export const AdminSitesListDtoSchema = z.object({
  sites: z.array(AdminSiteDtoSchema),
  customers: z.array(
    z.object({
      organizationId: EntityIdSchema,
      name: z.string(),
      ownerEmail: z.string(),
      maxSites: z.number().int().nonnegative().nullable(),
      siteCount: z.number().int().nonnegative(),
      // null: no limit on multi-service applications
      maxAppStacks: z.number().int().nonnegative().nullable(),
      appStackCount: z.number().int().nonnegative(),
      // The customer's processor and memory maxima and what is in use; null when the customer has no quota row
      maxCpuMilli: z.number().int().nonnegative().nullable(),
      maxMemoryBytes: z.number().int().nonnegative().nullable(),
      usedCpuMilli: z.number().int().nonnegative().nullable(),
      usedMemoryBytes: z.number().int().nonnegative().nullable(),
    }),
  ),
  certificateAlerts: z.array(CertificateAlertDtoSchema),
});
export type AdminSitesListDto = z.infer<typeof AdminSitesListDtoSchema>;

export const SiteDetailDtoSchema = SiteSummaryDtoSchema.extend({
  phpVersions: SitePhpVersionsSchema,
  services: z.array(ServiceInstanceDtoSchema),
  domains: z.array(DomainDtoSchema),
  driftSummary: DriftSummarySchema,
});
export type SiteDetailDto = z.infer<typeof SiteDetailDtoSchema>;

export const CreateSiteInputSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  hostAllocationId: EntityIdSchema,
  // normalised and checked as the typed route's domain is
  initialDomain: SiteDomainSchema.optional(),
});
export type CreateSiteInput = z.infer<typeof CreateSiteInputSchema>;

export const CreateServiceInstanceInputSchema = z.object({
  serviceTemplateId: EntityIdSchema,
  name: z.string().min(1),
  desiredStatus: ServiceDesiredStatusSchema.optional().default("running"),
  configuration: z.record(z.string(), z.unknown()),
  secretRefs: z.record(z.string(), z.string()).optional(),
  resourceLimits: z
    .object({
      cpuMilli: z.number().int().positive(),
      memoryBytes: z.string().regex(/^\d+$/),
    })
    .optional(),
});
export type CreateServiceInstanceInput = z.infer<typeof CreateServiceInstanceInputSchema>;

export const CreateStackRevisionInputSchema = z.object({
  declarativeConfig: z.record(z.string(), z.unknown()),
  secretRefs: z.record(z.string(), z.string()).optional(),
  resourceLimits: z
    .object({
      cpuMilli: z.number().int().positive(),
      memoryBytes: z.string().regex(/^\d+$/),
    })
    .optional(),
  reason: z.string().min(1).optional(),
});
export type CreateStackRevisionInput = z.infer<typeof CreateStackRevisionInputSchema>;

export const ServiceLifecycleInputSchema = z.object({
  action: z.enum(["deploy", "restart", "stop"]),
  reason: z.string().min(1).optional(),
});
export type ServiceLifecycleInput = z.infer<typeof ServiceLifecycleInputSchema>;

// Audit
export const AUDIT_ACTOR_TYPES = ["user", "system", "service_account"] as const;
export const AuditActorTypeSchema = z.enum(AUDIT_ACTOR_TYPES);
export type AuditActorType = z.infer<typeof AuditActorTypeSchema>;

export const AuditEventDtoSchema = z.object({
  id: EntityIdSchema,
  actorId: EntityIdSchema.nullable(),
  actorType: AuditActorTypeSchema,
  organizationId: EntityIdSchema.nullable(),
  action: z.string().min(1),
  targetType: z.string().min(1),
  targetId: EntityIdSchema.nullable(),
  ipAddress: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
  details: z.record(z.string(), z.unknown()),
  timestamp: IsoDateTimeSchema,
});
export type AuditEventDto = z.infer<typeof AuditEventDtoSchema>;

// Phase 2 — Encrypted Secrets Metadata (Write-Only) & Host Daemon / Telemetry DTOs
export const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const SecretKeySchema = z.string().regex(SECRET_KEY_PATTERN);
export type SecretKey = z.infer<typeof SecretKeySchema>;

export const EncryptedSecretMetadataDtoSchema = z.object({
  id: EntityIdSchema,
  organizationId: EntityIdSchema,
  siteId: EntityIdSchema.nullable(),
  secretKey: SecretKeySchema,
  keyVersion: z.string().min(1),
  version: z.number().int().positive(),
  createdByUserId: EntityIdSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type EncryptedSecretMetadataDto = z.infer<typeof EncryptedSecretMetadataDtoSchema>;

export const UpsertEncryptedSecretInputSchema = z.object({
  secretKey: SecretKeySchema,
  value: z.string().min(1).max(16384),
  siteId: z.string().min(1).max(128).nullable().optional(),
});
export type UpsertEncryptedSecretInput = z.infer<typeof UpsertEncryptedSecretInputSchema>;

export const HOST_DAEMON_COMPONENTS = ["docker_executor", "host_agent"] as const;
export const HostDaemonComponentSchema = z.enum(HOST_DAEMON_COMPONENTS);
export type HostDaemonComponent = z.infer<typeof HostDaemonComponentSchema>;

export const HOST_DAEMON_STATUSES = ["online", "degraded", "offline"] as const;
export const HostDaemonStatusSchema = z.enum(HOST_DAEMON_STATUSES);
export type HostDaemonStatus = z.infer<typeof HostDaemonStatusSchema>;

export const HostDaemonHeartbeatDtoSchema = z.object({
  hostId: EntityIdSchema,
  component: HostDaemonComponentSchema,
  status: HostDaemonStatusSchema,
  version: z.string().min(1),
  lastSeenAt: IsoDateTimeSchema,
  telemetrySnapshot: z.record(z.string(), z.unknown()),
});
export type HostDaemonHeartbeatDto = z.infer<typeof HostDaemonHeartbeatDtoSchema>;

export const HostTelemetryDtoSchema = z.object({
  hostId: EntityIdSchema,
  cpuUsagePercent: z.number().min(0).max(100),
  memoryUsedBytes: z.string().regex(/^\d+$/),
  memoryTotalBytes: z.string().regex(/^\d+$/),
  storageUsedBytes: z.string().regex(/^\d+$/),
  storageTotalBytes: z.string().regex(/^\d+$/),
  uptimeSeconds: z.number().nonnegative(),
  kernelVersion: z.string().min(1),
  dockerEngineReachable: z.boolean(),
  collectedAt: IsoDateTimeSchema,
});
export type HostTelemetryDto = z.infer<typeof HostTelemetryDtoSchema>;


// Login
export const LoginInputSchema = z.object({
  // 254: the longest address RFC 5321 allows; it also bounds the in-memory count of unknown addresses.
  email: z.string().trim().toLowerCase().max(254).email(),
  password: z.string().min(1).max(1024),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
});
export type LoginInput = z.infer<typeof LoginInputSchema>;

export const LoginResultDtoSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    panelOrganizationId: EntityIdSchema.optional(),
    accessToken: z.string().min(1),
    expiresAt: IsoDateTimeSchema,
    mustChangePassword: z.boolean(),
  }),
  z.object({ status: z.literal("totp_required") }),
]);
export type LoginResultDto = z.infer<typeof LoginResultDtoSchema>;

export const StartImpersonationSchema = z.object({
  userId: EntityIdSchema.regex(/^[\w.-]+$/),
  organizationId: EntityIdSchema.regex(/^[\w.-]+$/),
  reason: z.enum(["support", "setup", "diagnosis", "maintenance", "other"]),
  note: z.string().trim().max(300).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u).optional(),
  code: z.string().regex(/^\d{6}$/),
}).strict();
export type StartImpersonation = z.infer<typeof StartImpersonationSchema>;

const ImpersonationOrganizationSchema = z.object({
  organizationId: EntityIdSchema,
  organizationName: z.string().min(1),
});
export const ImpersonationDtoSchema = ImpersonationOrganizationSchema.extend({
  id: z.string().regex(/^imp_[a-f0-9]{32}$/),
  userId: EntityIdSchema,
  name: z.string().min(1),
  email: z.string().email(),
  expiresAt: IsoDateTimeSchema,
});
export type ImpersonationDto = z.infer<typeof ImpersonationDtoSchema>;

export const AdminUserDtoSchema = z.object({
  id: EntityIdSchema,
  email: z.string().email(),
  name: z.string().min(1),
  locale: z.enum(["it", "en"]),
  role: z.enum(["server_admin", "customer"]),
  status: z.enum(["active", "disabled"]),
  totpEnabled: z.boolean(),
  mustChangePassword: z.boolean(),
  lockedUntil: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  memberships: z.array(ImpersonationOrganizationSchema).optional(),
  organizations: z.array(ImpersonationOrganizationSchema.extend({ active: z.boolean() })).optional(),
  // The customer the person belongs to now; null for a server administrator and for a person whose customer was removed.
  // Optional on the wire: an answer of an older release does not carry it.
  organizationId: EntityIdSchema.nullable().optional(),
});
export type AdminUserDto = z.infer<typeof AdminUserDtoSchema>;

export const CreateCustomerAccountInputSchema = z.object({
  organizationName: z.string().trim().min(1).max(120),
  ownerEmail: z.string().trim().toLowerCase().email(),
  ownerName: z.string().trim().min(1).max(120),
});
export type CreateCustomerAccountInput = z.infer<typeof CreateCustomerAccountInputSchema>;

/** The administrator types the customer's name to remove it, as the name of a site is typed to delete it. */
export const DeleteCustomerInputSchema = z.object({ confirmName: z.string() });
export type DeleteCustomerInput = z.infer<typeof DeleteCustomerInputSchema>;

/** The reasons for which the removal of a customer is refused: what the customer still has, in the order they are listed. */
export const CUSTOMER_REMOVAL_BLOCKERS = ["has_sites", "has_applications", "has_certificates", "operation_open"] as const;
export type CustomerRemovalBlocker = (typeof CUSTOMER_REMOVAL_BLOCKERS)[number];

export const CreateAdministratorInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(1).max(200),
});
export type CreateAdministratorInput = z.infer<typeof CreateAdministratorInputSchema>;

const DISPLAY_NAME = /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+$/u;
export const UpdateUserProfileInputSchema = z.object({
  name: CreateAdministratorInputSchema.shape.name.regex(DISPLAY_NAME),
  locale: AdminUserDtoSchema.shape.locale.optional(),
}).strict();
export const UpdateAdminUserProfileInputSchema = UpdateUserProfileInputSchema.extend({
  locale: AdminUserDtoSchema.shape.locale,
});
export const RenameOrganizationInputSchema = z.object({
  name: CreateCustomerAccountInputSchema.shape.organizationName.regex(DISPLAY_NAME),
}).strict();

export const CreateAdministratorResultDtoSchema = z.object({
  userId: EntityIdSchema,
  email: z.string().email(),
  temporaryPassword: z.string().min(12),
  totpSecretBase32: z.string().min(16),
  otpauthUri: z.string().startsWith("otpauth://"),
});
export type CreateAdministratorResultDto = z.infer<typeof CreateAdministratorResultDtoSchema>;

export const PasswordResetRequestInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
});
export type PasswordResetRequestInput = z.infer<typeof PasswordResetRequestInputSchema>;

export const PasswordResetConfirmInputSchema = z.object({
  token: z.string().min(1).max(128),
  newPassword: z.string().max(1024),
});
export type PasswordResetConfirmInput = z.infer<typeof PasswordResetConfirmInputSchema>;
