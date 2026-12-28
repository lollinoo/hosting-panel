import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  HostFirewallSetsIpcSchema,
  HostFirewallStateWireSchema,
  HostJobIpcRequestSchema,
  HostJournalLineWireSchema,
  IPC_HOST_JOBS,
  PanelContainerStatusWireSchema,
  RestartInputSchema,
  ApiErrorEnvelopeSchema,
  CreateSiteSftpUserRequestSchema,
  DEFAULT_PLATFORM_CAPABILITIES,
  ERROR_CODES,
  ERROR_CODE_HTTP_STATUS,
  ErrorCodeSchema,
  EncryptedSecretMetadataDtoSchema,
  GrantEffectSchema,
  HostAllocationDtoSchema,
  HostDaemonHeartbeatDtoSchema,
  HostDtoSchema,
  HostTelemetryDtoSchema,
  OPERATION_KINDS,
  OPERATION_STATUSES,
  OperationDtoSchema,
  PANEL_MAIL_KINDS,
  PanelMailIpcRequestSchema,
  OrganizationCapabilitiesDtoSchema,
  PERMISSION_KEYS,
  PRESET_ROLE_NAMES,
  PRESET_ROLE_PERMISSIONS,
  PermissionKeySchema,
  PlatformCapabilitiesDtoSchema,
  RUNTIME_BACKENDS,
  SITE_FILE_BATCH_MAX,
  SITE_FILE_CHUNK_BYTES,
  SITE_FILE_ERROR_REASONS,
  SITE_FILE_REASON_CODES,
  SITE_FILES_RESULT_SCHEMAS,
  SITE_SFTP_MAX_USERS,
  ServiceTemplateDtoSchema,
  SftpUserNameSchema,
  SiteDetailDtoSchema,
  SiteFileArchiveRequestSchema,
  SiteFileChunkBase64Schema,
  SiteFileDeleteRequestSchema,
  SiteFileEntrySchema,
  SiteFileExtractRequestSchema,
  SiteFileItemPathSchema,
  SiteFileListDtoSchema,
  SiteFileListQuerySchema,
  SiteFileMoveRequestSchema,
  SiteFilePathSchema,
  SiteFileReadQuerySchema,
  SiteFileUploadIdSchema,
  SiteFileWriteResultDtoSchema,
  SiteFilesIpcRequestSchema,
  SiteSftpDtoSchema,
  SiteSftpPasswordResetDtoSchema,
  SiteSftpUserCreatedDtoSchema,
  SiteSftpUserDtoSchema,
  UpsertEncryptedSecretInputSchema,
  APP_FEATURES_OFF,
  appFeaturesFor,
  canTransitionOperation,
  createErrorEnvelope,
  createPlatformCapabilities,
  findForbiddenPublicDtoKeys,
  findPlaintextSecretKeys,
  findUnsafeDockerInputFields,
  isDefaultRetryableErrorCode,
  isBackupAvailable,
  isEncryptedBackupExportAvailable,
  isLocalBackupTargetsAvailable,
  isManualTlsAvailable,
  isWordpressToolsAvailable,
  isWordpressSite,
  BACKUP_KINDS,
  HEAVY_BACKUP_OPERATION_KINDS,
  WORDPRESS_OPERATION_KINDS,
  SiteWordpressUpdateRequestSchema,
  SiteWordpressStateDtoSchema,
  SiteWordpressLastUpdateDtoSchema,
  SiteWordpressPasswordResetDtoSchema,
  isMutatingPermission,
  isPhpMyAdminAvailable,
  isSftpAvailable,
  isTerminalOperationStatus,
  redactSensitiveString,
  redactSensitiveValue,
  ALERT_KINDS,
  ALERT_SEVERITY,
  APP_WRITABLE_CRITICAL_BYTES,
  APP_WRITABLE_WARN_BYTES,
  AdminAlertDtoSchema,
  HOST_DISK_PATHS,
  HostDiskWireSchema,
  PANEL_COMPONENTS,
  PANEL_CONTAINERS,
  PanelContainerLogsIpcRequestSchema,
  SITE_DATABASE_PREFIX_PATTERN,
  SITE_DATABASE_NAME_PATTERN,
  SITE_DATABASE_CUSTOM_NAME_PATTERN,
  siteDatabasePrefix,
  resolveWordpressRuntime,
  CreateManagedSiteInputSchema,
  AdminCreateSiteInputSchema,
  SiteSummaryDtoSchema,
  ManagedSiteDtoSchema,
  AdminSiteDtoSchema,
  LoginInputSchema,
  AddSiteDomainInputSchema,
  SiteDomainDtoSchema,
  SiteDomainsDtoSchema,
  FORBIDDEN_PUBLIC_DTO_KEYS,
  BackupKeyOverrideSchema,
  BackupRepoKeyScopeSchema,
  BackupsIpcRequestSchema,
  AdminRestoreBackupInputSchema,
  TestBackupTargetInputSchema,
  CreateAppStackInputSchema,
  AdminCreateAppStackInputSchema,
  AppStackSummaryDtoSchema,
  AppStackDetailDtoSchema,
  AdminAppStacksDtoSchema,
  AdminAppStackDtoSchema,
} from "../src/index.js";

const SAMPLE_TIMESTAMP = "2026-11-07T10:00:00.000Z";

describe("@hosting-panel/contracts — Permissions & RBAC Presets", () => {
  it("defines exactly 46 canonical HCP-SPEC-002 permission keys", () => {
    expect(PERMISSION_KEYS).toHaveLength(46);
    expect(new Set(PERMISSION_KEYS).size).toBe(46);
    expect(PERMISSION_KEYS[PERMISSION_KEYS.indexOf("site.backups.manage") + 1]).toBe(
      "site.certificates.manage",
    );

    for (const key of PERMISSION_KEYS) {
      expect(PermissionKeySchema.parse(key)).toBe(key);
    }

    expect(PermissionKeySchema.safeParse("arbitrary.permission").success).toBe(false);
  });

  it("defines 4 explicit roles in PRESET_ROLE_NAMES", () => {
    expect(PRESET_ROLE_NAMES).toEqual([
      "infrastructure_admin",
      "hosting_admin",
      "customer_owner",
      "customer_collaborator",
    ]);
  });

  it("enforces infrastructure_admin has platform host/allocation access but NO customer site/service permissions", () => {
    const infraPerms = PRESET_ROLE_PERMISSIONS.infrastructure_admin;
    expect(infraPerms).toContain("host.read");
    expect(infraPerms).toContain("host.maintenance.execute");
    expect(infraPerms).toContain("host.security.manage");
    expect(infraPerms).toContain("host.docker.engine.manage");
    expect(infraPerms).toContain("allocation.create");
    expect(infraPerms).toContain("template.read");
    expect(infraPerms).toContain("quota.read");
    expect(infraPerms).toContain("operation.read");
    expect(infraPerms).toContain("audit.read");

    // Strictly NO customer site/service permissions
    expect(infraPerms.some((p) => p.startsWith("site."))).toBe(false);
    expect(infraPerms.some((p) => p.startsWith("service."))).toBe(false);
    expect(infraPerms.some((p) => p.startsWith("organization."))).toBe(false);
  });

  it("enforces hosting_admin has hosting domain permissions but is strictly excluded from host maintenance and security (AC-F1-03)", () => {
    const hostingPerms = PRESET_ROLE_PERMISSIONS.hosting_admin;
    expect(hostingPerms).toContain("host.read");
    expect(hostingPerms).toContain("host.metrics.read");
    expect(hostingPerms).toContain("host.docker.read");
    expect(hostingPerms).toContain("allocation.create");
    expect(hostingPerms).toContain("template.manage");
    expect(hostingPerms).toContain("site.create");
    expect(hostingPerms).toContain("site.files.read");
    expect(hostingPerms).toContain("site.files.write");
    expect(hostingPerms).toContain("site.sftp.manage");
    expect(hostingPerms).toContain("site.databases.manage");
    expect(hostingPerms).toContain("site.backups.manage");
    expect(hostingPerms).toContain("site.certificates.manage");
    expect(hostingPerms).toContain("service.deploy");
    expect(hostingPerms).toContain("quota.manage");

    // Strictly EXCLUDED per AC-F1-03
    expect(hostingPerms).not.toContain("host.maintenance.read");
    expect(hostingPerms).not.toContain("host.maintenance.execute");
    expect(hostingPerms).not.toContain("host.security.read");
    expect(hostingPerms).not.toContain("host.security.manage");
    expect(hostingPerms).not.toContain("host.docker.engine.manage");
  });

  it("enforces customer_owner and customer_collaborator boundary", () => {
    const ownerPerms = PRESET_ROLE_PERMISSIONS.customer_owner;
    expect(ownerPerms).toContain("organization.read");
    expect(ownerPerms).toContain("organization.members.manage");
    expect(ownerPerms).toContain("site.create");
    expect(ownerPerms).toContain("site.files.read");
    expect(ownerPerms).toContain("site.files.write");
    expect(ownerPerms).toContain("site.sftp.manage");
    expect(ownerPerms).toContain("site.databases.manage");
    expect(ownerPerms).toContain("site.backups.manage");
    expect(ownerPerms).toContain("site.certificates.manage");
    expect(ownerPerms).toContain("service.create");
    expect(ownerPerms).not.toContain("host.maintenance.execute");
    expect(ownerPerms).not.toContain("template.manage");

    const collabPerms = PRESET_ROLE_PERMISSIONS.customer_collaborator;
    expect(collabPerms).toEqual([
      "organization.read",
      "template.read",
      "quota.read",
      "operation.read",
    ]);
    expect(collabPerms).not.toContain("site.certificates.manage");
    expect(PRESET_ROLE_PERMISSIONS.infrastructure_admin).not.toContain("site.certificates.manage");
  });

  it("correctly identifies mutating vs read-only permissions", () => {
    expect(isMutatingPermission("host.read")).toBe(false);
    expect(isMutatingPermission("site.read")).toBe(false);
    expect(isMutatingPermission("site.files.read")).toBe(false);
    expect(isMutatingPermission("service.read")).toBe(false);
    expect(isMutatingPermission("site.create")).toBe(true);
    expect(isMutatingPermission("site.files.write")).toBe(true);
    expect(isMutatingPermission("site.sftp.manage")).toBe(true);
    expect(isMutatingPermission("site.databases.manage")).toBe(true);
    expect(isMutatingPermission("site.backups.manage")).toBe(true);
    expect(isMutatingPermission("site.certificates.manage")).toBe(true);
    expect(isMutatingPermission("service.deploy")).toBe(true);
    expect(isMutatingPermission("host.maintenance.execute")).toBe(true);
    expect(isMutatingPermission("app.read")).toBe(false);
    expect(isMutatingPermission("app.control")).toBe(true);
  });

  it("validates GrantEffect schema", () => {
    expect(GrantEffectSchema.parse("allow")).toBe("allow");
    expect(GrantEffectSchema.parse("deny")).toBe("deny");
    expect(GrantEffectSchema.safeParse("unknown").success).toBe(false);
  });
});

describe("@hosting-panel/contracts — Errors & HTTP Status Mapping", () => {
  it("defines all canonical HCP-SPEC-002 & HCP-SPEC-003 error codes with zero legacy artifacts", () => {
    expect(ERROR_CODES).toEqual([
      "UNAUTHENTICATED",
      "PERMISSION_DENIED",
      "HOST_POLICY_DENIED",
      "ORGANIZATION_SUSPENDED",
      "NOT_FOUND",
      "VALIDATION_ERROR",
      "IDEMPOTENCY_CONFLICT",
      "RESOURCE_LOCKED",
      "QUOTA_EXCEEDED",
      "DEDICATED_HOST_OCCUPIED",
      "SHARED_MODE_GATED",
      "DOMAIN_CONFLICT",
      "ALREADY_EXISTS",
      "LAST_OWNER_PROTECTED",
      "NOT_SUPPORTED",
      "OPERATION_INTERRUPTED",
      "OPERATION_AMBIGUOUS",
      "DOCKER_ENGINE_UNAVAILABLE",
      "HOST_AGENT_UNAVAILABLE",
      "MAIL_RELAY_UNAVAILABLE",
      "INTERNAL_ERROR",
      "INVALID_CREDENTIALS",
      "ACCOUNT_LOCKED",
      "TOTP_INVALID",
      "ACCOUNT_SETUP_INCOMPLETE",
      "LAST_ADMINISTRATOR_PROTECTED",
      "PASSWORD_RESET_INVALID",
      "PANEL_CONTAINER_ABSENT",
      "FIREWALL_BASE_RULES_NOT_CURRENT",
      "HOST_JOB_FAILED",
      "RATE_LIMITED",
      "PASSWORD_CHANGE_REQUIRED",
      "CERTIFICATE_INVALID",
      "CERTIFICATE_KEY_MISMATCH",
      "CERTIFICATE_CHAIN_INVALID",
      "CERTIFICATE_NOT_YET_VALID",
      "CERTIFICATE_EXPIRED",
      "CERTIFICATE_HOSTNAME_MISMATCH",
      "CERTIFICATE_IN_USE",
      "CERTIFICATE_APPLY_FAILED",
      "CERTIFICATE_SNI_MISMATCH",
      "CERTIFICATE_UPLOAD_TOO_LARGE",
      "CERTIFICATE_FORMAT_UNSUPPORTED",
      "BACKUP_TARGET_IN_USE",
      "NODE_ENROLLMENT_INVALID",
      "NODE_ENROLLMENT_EXPIRED",
      "NODE_TUNNEL_OFFLINE",
      "HOST_UPSTREAM_PORTS_EXHAUSTED",
      "STALE_FENCING_EPOCH",
    ]);

    for (const code of ERROR_CODES) {
      expect(typeof ERROR_CODE_HTTP_STATUS[code]).toBe("number");
      expect(ERROR_CODE_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
      expect(ERROR_CODE_HTTP_STATUS[code]).toBeLessThan(600);
    }
    expect(ERROR_CODE_HTTP_STATUS.OPERATION_INTERRUPTED).toBe(409);
    expect(ERROR_CODE_HTTP_STATUS.ACCOUNT_LOCKED).toBe(423);
    expect(ERROR_CODE_HTTP_STATUS.LAST_ADMINISTRATOR_PROTECTED).toBe(409);
    expect(ERROR_CODE_HTTP_STATUS.PASSWORD_RESET_INVALID).toBe(400);
    expect(ERROR_CODE_HTTP_STATUS.PANEL_CONTAINER_ABSENT).toBe(409);
    expect(ERROR_CODE_HTTP_STATUS.FIREWALL_BASE_RULES_NOT_CURRENT).toBe(409);
    expect(ERROR_CODE_HTTP_STATUS.HOST_JOB_FAILED).toBe(502);
    expect(ERROR_CODE_HTTP_STATUS.RATE_LIMITED).toBe(429);
    expect(ERROR_CODE_HTTP_STATUS.PASSWORD_CHANGE_REQUIRED).toBe(403);
    expect(ERROR_CODES).not.toContain("UPDATE_CHECK_FAILED");
  });

  it("maps the manual TLS and backup target codes to their HTTP status and never retries them", () => {
    const manualTlsAndBackupCodes = ERROR_CODES.slice(-17, -5);
    expect(
      Object.fromEntries(manualTlsAndBackupCodes.map((code) => [code, ERROR_CODE_HTTP_STATUS[code]])),
    ).toEqual({
      CERTIFICATE_INVALID: 422,
      CERTIFICATE_KEY_MISMATCH: 422,
      CERTIFICATE_CHAIN_INVALID: 422,
      CERTIFICATE_NOT_YET_VALID: 422,
      CERTIFICATE_EXPIRED: 422,
      CERTIFICATE_HOSTNAME_MISMATCH: 422,
      CERTIFICATE_IN_USE: 409,
      CERTIFICATE_APPLY_FAILED: 502,
      CERTIFICATE_SNI_MISMATCH: 409,
      CERTIFICATE_UPLOAD_TOO_LARGE: 413,
      CERTIFICATE_FORMAT_UNSUPPORTED: 422,
      BACKUP_TARGET_IN_USE: 409,
    });
    for (const code of manualTlsAndBackupCodes) {
      expect(isDefaultRetryableErrorCode(code)).toBe(false);
      expect(ErrorCodeSchema.parse(code)).toBe(code);
    }
  });

  it("maps multi-node enrollment and tunnel error codes", () => {
    expect(ERROR_CODE_HTTP_STATUS.NODE_ENROLLMENT_INVALID).toBe(401);
    expect(ERROR_CODE_HTTP_STATUS.NODE_ENROLLMENT_EXPIRED).toBe(410);
    expect(ERROR_CODE_HTTP_STATUS.NODE_TUNNEL_OFFLINE).toBe(503);
    expect(isDefaultRetryableErrorCode("NODE_ENROLLMENT_INVALID")).toBe(false);
    expect(isDefaultRetryableErrorCode("NODE_ENROLLMENT_EXPIRED")).toBe(false);
    expect(isDefaultRetryableErrorCode("NODE_TUNNEL_OFFLINE")).toBe(false);
    expect(ERROR_CODE_HTTP_STATUS.STALE_FENCING_EPOCH).toBe(409);
    expect(isDefaultRetryableErrorCode("STALE_FENCING_EPOCH")).toBe(false);
  });

  it("maps status codes accurately", () => {
    expect(ERROR_CODE_HTTP_STATUS.UNAUTHENTICATED).toBe(401);
    expect(ERROR_CODE_HTTP_STATUS.PERMISSION_DENIED).toBe(403);
    expect(ERROR_CODE_HTTP_STATUS.HOST_POLICY_DENIED).toBe(403);
    expect(ERROR_CODE_HTTP_STATUS.ORGANIZATION_SUSPENDED).toBe(403);
    expect(ERROR_CODE_HTTP_STATUS.NOT_FOUND).toBe(404);
    expect(ERROR_CODE_HTTP_STATUS.VALIDATION_ERROR).toBe(400);
    expect(ERROR_CODE_HTTP_STATUS.DEDICATED_HOST_OCCUPIED).toBe(409);
    expect(ERROR_CODE_HTTP_STATUS.SHARED_MODE_GATED).toBe(409);
    expect(ERROR_CODE_HTTP_STATUS.ALREADY_EXISTS).toBe(409);
    expect(ERROR_CODE_HTTP_STATUS.NOT_SUPPORTED).toBe(422);
    expect(ERROR_CODE_HTTP_STATUS.OPERATION_AMBIGUOUS).toBe(502);
    expect(ERROR_CODE_HTTP_STATUS.DOCKER_ENGINE_UNAVAILABLE).toBe(503);
    expect(ERROR_CODE_HTTP_STATUS.HOST_AGENT_UNAVAILABLE).toBe(503);
  });

  it("checks default retryable error codes", () => {
    expect(isDefaultRetryableErrorCode("RESOURCE_LOCKED")).toBe(true);
    expect(isDefaultRetryableErrorCode("DOCKER_ENGINE_UNAVAILABLE")).toBe(true);
    expect(isDefaultRetryableErrorCode("HOST_AGENT_UNAVAILABLE")).toBe(true);
    expect(isDefaultRetryableErrorCode("VALIDATION_ERROR")).toBe(false);
    expect(isDefaultRetryableErrorCode("NOT_FOUND")).toBe(false);
    expect(isDefaultRetryableErrorCode("ALREADY_EXISTS")).toBe(false);
    expect(isDefaultRetryableErrorCode("RATE_LIMITED")).toBe(false);
  });

  it("creates structured ApiErrorEnvelope", () => {
    const env = createErrorEnvelope({
      code: "NOT_FOUND",
      message: "Resource not found",
      requestId: "req-123",
      details: [{ field: "siteId", message: "Site does not exist" }],
    });
    expect(ApiErrorEnvelopeSchema.parse(env)).toEqual(env);
    expect(env.error.code).toBe("NOT_FOUND");
    expect(env.error.retryable).toBe(false);
  });
});

describe("@hosting-panel/contracts — Operations & State Transitions", () => {
  it("defines canonical operations lifecycle", () => {
    expect(OPERATION_STATUSES).toEqual([
      "queued",
      "processing",
      "accepted",
      "reconciling",
      "succeeded",
      "failed",
      "unknown",
      "cancelled",
    ]);

    expect(isTerminalOperationStatus("succeeded")).toBe(true);
    expect(isTerminalOperationStatus("failed")).toBe(true);
    expect(isTerminalOperationStatus("cancelled")).toBe(true);
    expect(isTerminalOperationStatus("processing")).toBe(false);
    expect(isTerminalOperationStatus("unknown")).toBe(false);
  });

  it("enforces valid transitions", () => {
    expect(canTransitionOperation("queued", "processing")).toBe(true);
    expect(canTransitionOperation("queued", "cancelled")).toBe(true);
    expect(canTransitionOperation("queued", "succeeded")).toBe(false);

    expect(canTransitionOperation("processing", "accepted")).toBe(true);
    expect(canTransitionOperation("processing", "reconciling")).toBe(true);
    expect(canTransitionOperation("processing", "unknown")).toBe(true);

    expect(canTransitionOperation("accepted", "reconciling")).toBe(true);
    expect(canTransitionOperation("reconciling", "succeeded")).toBe(true);
    expect(canTransitionOperation("reconciling", "failed")).toBe(true);
    expect(canTransitionOperation("reconciling", "unknown")).toBe(true);

    expect(canTransitionOperation("unknown", "reconciling")).toBe(true);
    expect(canTransitionOperation("unknown", "failed")).toBe(true);

    expect(canTransitionOperation("succeeded", "reconciling")).toBe(false);
  });

  it("parses valid OperationDto", () => {
    const op = {
      id: "op-1",
      organizationId: "org-1",
      kind: "service.deploy" as const,
      status: "reconciling" as const,
      resourceType: "service" as const,
      resourceId: "svc-1",
      requestedByUserId: "usr-1",
      errorCode: null,
      errorMessage: null,
      submittedAt: SAMPLE_TIMESTAMP,
      startedAt: SAMPLE_TIMESTAMP,
      completedAt: null,
      updatedAt: SAMPLE_TIMESTAMP,
      steps: [
        {
          id: "step-1",
          key: "validate",
          label: "Validation",
          status: "succeeded" as const,
          message: null,
          startedAt: SAMPLE_TIMESTAMP,
          completedAt: SAMPLE_TIMESTAMP,
        },
      ],
    };
    expect(OperationDtoSchema.parse(op)).toEqual(op);
  });
});

describe("@hosting-panel/contracts — Security Guards & Redaction", () => {
  it("detects forbidden public DTO keys including internal docker refs, ciphertext fields, and resolved secrets", () => {
    const payload = {
      name: "WordPress",
      dockerContainerId: "cnt-123456",
      internalDockerRef: "dock-ref",
      ciphertext: "abc",
      ciphertextBase64: "YWJj",
      ivBase64: "MTIzNDU2Nzg5MDEy",
      authTagBase64: "MTIzNDU2Nzg5MDEyMzQ1Ng==",
      secretValue: "raw-val",
      resolvedSecrets: { DB_PASS: "top-secret" },
      snake: {
        ciphertext_base64: "YWJj",
        iv_base64: "MTIz",
        auth_tag_base64: "NDU2",
        secret_value: "raw",
        resolved_secrets: { A: "B" },
      },
      config: {
        password: "secret-value",
        bindMount: "/var/lib/data",
      },
      list: [{ apiKey: "key-123" }],
    };

    const violations = findForbiddenPublicDtoKeys(payload);
    expect(violations).toContain("dockerContainerId");
    expect(violations).toContain("internalDockerRef");
    expect(violations).toContain("ciphertext");
    expect(violations).toContain("ciphertextBase64");
    expect(violations).toContain("ivBase64");
    expect(violations).toContain("authTagBase64");
    expect(violations).toContain("secretValue");
    expect(violations).toContain("resolvedSecrets");
    expect(violations).toContain("snake.ciphertext_base64");
    expect(violations).toContain("snake.iv_base64");
    expect(violations).toContain("snake.auth_tag_base64");
    expect(violations).toContain("snake.secret_value");
    expect(violations).toContain("snake.resolved_secrets");
    expect(violations).toContain("config.password");
    expect(violations).toContain("config.bindMount");
    expect(violations).toContain("list[0].apiKey");
  });

  it("detects unsafe Docker input fields (AC-F1-04)", () => {
    const unsafeInputs = [
      { privileged: true },
      { hostPath: "/etc/shadow" },
      { binds: ["/var/run/docker.sock:/var/run/docker.sock"] },
      { dockerSocket: "/var/run/docker.sock" },
      { networkMode: "host" },
      { pidMode: "host" },
      { ipcMode: "host" },
      { capAdd: ["SYS_ADMIN"] },
      { devices: ["/dev/sda"] },
      { dockerEndpoint: "unix:///var/run/docker.sock" },
      { dockerFlags: ["--privileged"] },
      { command: "run", arg: "/var/run/docker.sock" },
    ];

    for (const input of unsafeInputs) {
      const violations = findUnsafeDockerInputFields(input);
      expect(violations.length).toBeGreaterThan(0);
    }

    const safeInput = {
      image: "wordpress:6-php8.3",
      port: 80,
      env: { WP_DEBUG: "false" },
    };
    expect(findUnsafeDockerInputFields(safeInput)).toHaveLength(0);
  });

  it("detects plaintext secret keys in declarative configuration (F1-012)", () => {
    const configWithSecrets = {
      databaseHost: "mariadb",
      password: "plain-password",
      apiKey: "12345",
      token: "xyz",
      nested: {
        connectionString: "postgres://user:pass@host:5432/db",
      },
    };

    const violations = findPlaintextSecretKeys(configWithSecrets);
    expect(violations).toContain("password");
    expect(violations).toContain("apiKey");
    expect(violations).toContain("token");
    expect(violations).toContain("nested.connectionString");

    const safeConfig = {
      databaseHost: "mariadb",
      port: 3306,
      tablePrefix: "wp_",
    };
    expect(findPlaintextSecretKeys(safeConfig)).toHaveLength(0);
  });

  it("redacts sensitive values cleanly", () => {
    const sensitive = {
      id: "site-1",
      name: "Acme",
      password: "secretPassword",
      apiKey: "xyz987",
      nested: {
        token: "tok123",
      },
    };

    const redacted = redactSensitiveValue(sensitive);
    expect(redacted.id).toBe("site-1");
    expect(redacted.name).toBe("Acme");
    expect(redacted.password).toBe("[REDACTED]");
    expect(redacted.apiKey).toBe("[REDACTED]");
    expect(redacted.nested.token).toBe("[REDACTED]");

    expect(redactSensitiveString("Bearer super-secret-jwt-token")).toBe("Bearer [REDACTED]");
  });

  it("treats a nested masterKey as a plaintext secret (R113)", () => {
    const payload = { job: { masterKey: "ab".repeat(32), jobId: "op_1" } };
    expect(redactSensitiveValue(payload).job).toEqual({ masterKey: "[REDACTED]", jobId: "op_1" });
    expect(findPlaintextSecretKeys(payload)).toEqual(["job.masterKey"]);
  });
});

describe("@hosting-panel/contracts — Core DTOs & Validation", () => {
  it("validates PlatformCapabilitiesDto with truthful Phase 1 defaults & Phase 2 runtime factory", () => {
    expect(RUNTIME_BACKENDS).toEqual(["linux-systemd", "local-simulator", "disabled"]);
    expect(OPERATION_KINDS).toContain("host.security");
    expect(OPERATION_KINDS).toContain("site.files.archive");
    expect(OPERATION_KINDS).toContain("site.files.extract");
    expect(OPERATION_KINDS).toContain("site.backups.create");
    expect(OPERATION_KINDS).toContain("site.backups.prune");
    expect(OPERATION_KINDS).toContain("site.backups.restore");
    expect(OPERATION_KINDS).toContain("site.backups.download");
    expect(OPERATION_KINDS).toContain("panel.backups.create");
    expect(OPERATION_KINDS).toContain("panel.container.restart");
    expect(OPERATION_KINDS).toContain("site.wordpress.inspect");
    expect(OPERATION_KINDS).toContain("site.wordpress.update");
    expect(OPERATION_KINDS).toContain("host.job");
    expect(OPERATION_KINDS).toContain("host.drain");
    expect(OPERATION_KINDS).toContain("panel.container.apply");
    expect(OPERATION_KINDS).toContain("site.tls.apply");
    expect(OPERATION_KINDS).toContain("site.move");
    expect(OPERATION_KINDS.indexOf("host.drain")).toBe(OPERATION_KINDS.indexOf("host.job") + 1);
    expect(OPERATION_KINDS.indexOf("site.move")).toBe(OPERATION_KINDS.indexOf("site.tls.apply") + 1);
    expect(OPERATION_KINDS.indexOf("site.move")).toBeLessThan(OPERATION_KINDS.indexOf("stack.deploy"));
    expect(new Set(OPERATION_KINDS).size).toBe(OPERATION_KINDS.length);

    expect(PlatformCapabilitiesDtoSchema.parse(DEFAULT_PLATFORM_CAPABILITIES)).toEqual(
      DEFAULT_PLATFORM_CAPABILITIES,
    );
    expect(DEFAULT_PLATFORM_CAPABILITIES.phase).toBe("phase-1");
    expect(DEFAULT_PLATFORM_CAPABILITIES.runtimeBackend).toBe("disabled");
    expect(DEFAULT_PLATFORM_CAPABILITIES.hostingMode).toBe("dedicated");
    expect(DEFAULT_PLATFORM_CAPABILITIES.sharedHostingEnabled).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.dockerExecutorRuntimeAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.hostAgentRuntimeAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.manualTlsCertificatesAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.localBackupTargetsAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.encryptedBackupExportAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.applicationTemplatesAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.applicationStacksAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.stackPublicPortsAvailable).toBe(false);
    expect(DEFAULT_PLATFORM_CAPABILITIES.gitBuildsAvailable).toBe(false);

    // Legacy payloads omitting runtimeBackend default cleanly to "disabled"
    const legacyParsed = PlatformCapabilitiesDtoSchema.parse({
      phase: "phase-1",
      hostingMode: "dedicated",
      sharedHostingEnabled: false,
      dockerExecutorRuntimeAvailable: false,
      hostAgentRuntimeAvailable: false,
      acmeTlsRuntimeAvailable: false,
      sftpAvailable: false,
      phpMyAdminAvailable: false,
      productionBackupRuntimeAvailable: false,
      wordpressToolsAvailable: false,
    });
    expect(legacyParsed.runtimeBackend).toBe("disabled");
    // Payloads of a release without the HCP-SPEC-004 flags fail closed
    expect(legacyParsed.manualTlsCertificatesAvailable).toBe(false);
    expect(legacyParsed.localBackupTargetsAvailable).toBe(false);
    expect(legacyParsed.encryptedBackupExportAvailable).toBe(false);
    expect(legacyParsed.applicationTemplatesAvailable).toBe(false);
    expect(legacyParsed.applicationStacksAvailable).toBe(false);
    expect(legacyParsed.stackPublicPortsAvailable).toBe(false);
    expect(legacyParsed.gitBuildsAvailable).toBe(false);

    const disabledCaps = createPlatformCapabilities({
      runtimeBackend: "disabled",
      dockerExecutorRuntimeAvailable: true,
    });
    expect(disabledCaps).toEqual(DEFAULT_PLATFORM_CAPABILITIES);
    expect(Object.isFrozen(disabledCaps)).toBe(true);

    const p2Caps = createPlatformCapabilities({
      runtimeBackend: "linux-systemd",
      dockerExecutorRuntimeAvailable: true,
      hostAgentRuntimeAvailable: true,
    });
    expect(isSftpAvailable("linux-systemd")).toBe(true);
    expect(isPhpMyAdminAvailable("linux-systemd")).toBe(true);
    expect(isBackupAvailable("linux-systemd")).toBe(true);
    expect(isWordpressToolsAvailable("linux-systemd")).toBe(true);
    for (const runtimeBackend of ["local-simulator", "disabled"] as const) {
      expect(createPlatformCapabilities({ runtimeBackend }).acmeTlsRuntimeAvailable).toBe(false);
      expect(createPlatformCapabilities({ runtimeBackend }).sftpAvailable).toBe(false);
      expect(isSftpAvailable(runtimeBackend)).toBe(false);
      expect(createPlatformCapabilities({ runtimeBackend }).phpMyAdminAvailable).toBe(false);
      expect(isPhpMyAdminAvailable(runtimeBackend)).toBe(false);
      expect(createPlatformCapabilities({ runtimeBackend }).productionBackupRuntimeAvailable).toBe(
        false,
      );
      expect(isBackupAvailable(runtimeBackend)).toBe(false);
      expect(createPlatformCapabilities({ runtimeBackend }).wordpressToolsAvailable).toBe(false);
      expect(isWordpressToolsAvailable(runtimeBackend)).toBe(false);
    }
    // Manual TLS and the local backup destination ship on linux-systemd only; encrypted export is on for no backend yet
    expect(isManualTlsAvailable("linux-systemd")).toBe(true);
    expect(createPlatformCapabilities({ runtimeBackend: "linux-systemd" }).manualTlsCertificatesAvailable).toBe(true);
    for (const runtimeBackend of ["local-simulator", "disabled"] as const) {
      expect(isManualTlsAvailable(runtimeBackend)).toBe(false);
      expect(createPlatformCapabilities({ runtimeBackend }).manualTlsCertificatesAvailable).toBe(false);
    }
    expect(isLocalBackupTargetsAvailable("linux-systemd")).toBe(true);
    expect(createPlatformCapabilities({ runtimeBackend: "linux-systemd" }).localBackupTargetsAvailable).toBe(true);
    for (const runtimeBackend of RUNTIME_BACKENDS) {
      expect(isLocalBackupTargetsAvailable(runtimeBackend)).toBe(runtimeBackend === "linux-systemd");
      expect(isEncryptedBackupExportAvailable(runtimeBackend)).toBe(false);
    }
    expect(p2Caps).toEqual({
      phase: "phase-2",
      runtimeBackend: "linux-systemd",
      hostingMode: "dedicated",
      sharedHostingEnabled: false,
      dockerExecutorRuntimeAvailable: true,
      hostAgentRuntimeAvailable: true,
      acmeTlsRuntimeAvailable: true,
      sftpAvailable: true,
      phpMyAdminAvailable: true,
      productionBackupRuntimeAvailable: true,
      wordpressToolsAvailable: true,
      manualTlsCertificatesAvailable: true,
      localBackupTargetsAvailable: true,
      encryptedBackupExportAvailable: false,
      applicationTemplatesAvailable: true,
      applicationStacksAvailable: true,
      stackPublicPortsAvailable: false,
      gitBuildsAvailable: false,
    });
    expect(Object.isFrozen(p2Caps)).toBe(true);
    // The template catalog and the stacks ship on linux-systemd only; public ports and Git builds on no backend
    for (const runtimeBackend of RUNTIME_BACKENDS) {
      const on = runtimeBackend === "linux-systemd";
      const features = appFeaturesFor(runtimeBackend);
      expect(features, runtimeBackend).toEqual({
        ...APP_FEATURES_OFF,
        applicationTemplatesAvailable: on,
        applicationStacksAvailable: on,
      });
      expect(Object.isFrozen(features)).toBe(true);
      expect(createPlatformCapabilities({ runtimeBackend })).toMatchObject(features);
    }
    // A set that is passed stands in place of the backend's own (the seam of the API's tests)
    expect(
      createPlatformCapabilities({ runtimeBackend: "linux-systemd", appFeatures: APP_FEATURES_OFF }),
    ).toMatchObject(APP_FEATURES_OFF);
    expect(
      createPlatformCapabilities({
        runtimeBackend: "local-simulator",
        appFeatures: { ...APP_FEATURES_OFF, applicationStacksAvailable: true },
      }),
    ).toMatchObject({ applicationTemplatesAvailable: false, applicationStacksAvailable: true });
    expect(
      OrganizationCapabilitiesDtoSchema.parse({
        hostingMode: "dedicated",
        sharedHostingEnabled: false,
        dockerExecutorRuntimeAvailable: true,
        hostAgentRuntimeAvailable: true,
        acmeTlsRuntimeAvailable: true,
        sftpAvailable: true,
        phpMyAdminAvailable: true,
        productionBackupRuntimeAvailable: true,
        wordpressToolsAvailable: true,
      }).productionBackupRuntimeAvailable,
    ).toBe(true);
    expect(
      OrganizationCapabilitiesDtoSchema.parse({
        hostingMode: "dedicated",
        sharedHostingEnabled: false,
        dockerExecutorRuntimeAvailable: true,
        hostAgentRuntimeAvailable: true,
        acmeTlsRuntimeAvailable: true,
        sftpAvailable: true,
        phpMyAdminAvailable: true,
        productionBackupRuntimeAvailable: true,
        wordpressToolsAvailable: true,
      }),
    ).toMatchObject({
      manualTlsCertificatesAvailable: false,
      localBackupTargetsAvailable: false,
      encryptedBackupExportAvailable: false,
      applicationTemplatesAvailable: false,
      applicationStacksAvailable: false,
      stackPublicPortsAvailable: false,
      gitBuildsAvailable: false,
    });

    // Shared hosting remains strictly gated false (AC-F2-10)
    expect(
      PlatformCapabilitiesDtoSchema.safeParse({
        ...p2Caps,
        sharedHostingEnabled: true,
      }).success,
    ).toBe(false);
  });

  it("validates Phase 2 EncryptedSecretMetadataDto, UpsertEncryptedSecretInput, HostDaemonHeartbeatDto & HostTelemetryDto", () => {
    const secretMeta = EncryptedSecretMetadataDtoSchema.parse({
      id: "sec_01",
      organizationId: "org_acme",
      siteId: "site_shop",
      secretKey: "WORDPRESS_DB_PASSWORD",
      keyVersion: "v1",
      version: 2,
      createdByUserId: "usr_elena",
      createdAt: SAMPLE_TIMESTAMP,
      updatedAt: SAMPLE_TIMESTAMP,
    });
    expect(findForbiddenPublicDtoKeys(secretMeta)).toHaveLength(0);

    expect(
      UpsertEncryptedSecretInputSchema.parse({
        secretKey: "WORDPRESS_DB_PASSWORD",
        value: "s3cr3t-pass!",
        siteId: null,
      }),
    ).toBeTruthy();

    expect(
      UpsertEncryptedSecretInputSchema.safeParse({
        secretKey: "123_INVALID_START",
        value: "abc",
      }).success,
    ).toBe(false);

    expect(
      HostDaemonHeartbeatDtoSchema.parse({
        hostId: "hst_ded_01",
        component: "docker_executor",
        status: "online",
        version: "0.2.0",
        lastSeenAt: SAMPLE_TIMESTAMP,
        telemetrySnapshot: { activeContainers: 3 },
      }),
    ).toBeTruthy();

    expect(
      HostTelemetryDtoSchema.parse({
        hostId: "hst_ded_01",
        cpuUsagePercent: 18.5,
        memoryUsedBytes: "4294967296",
        memoryTotalBytes: "17179869184",
        storageUsedBytes: "21474836480",
        storageTotalBytes: "107374182400",
        uptimeSeconds: 86400,
        kernelVersion: "6.8.0-45-generic",
        dockerEngineReachable: true,
        collectedAt: SAMPLE_TIMESTAMP,
      }),
    ).toBeTruthy();
  });

  it("validates HostDto & Allocation DTOs", () => {
    const host = {
      id: "hst_ded_01",
      name: "Acme Dedicated VPS",
      hostname: "hst-acme.internal",
      ipv4Address: "192.168.1.100",
      ipv6Address: null,
      status: "ready" as const,
      hostingMode: "dedicated" as const,
      totalCpuMilli: 8000,
      totalMemoryBytes: "17179869184",
      totalStorageBytes: "107374182400",
      securityReviewed: true,
      sharedApproved: false,
      metadata: {},
      createdAt: SAMPLE_TIMESTAMP,
      updatedAt: SAMPLE_TIMESTAMP,
    };
    expect(HostDtoSchema.parse(host)).toEqual(host);

    const alloc = {
      id: "alloc_01",
      hostId: "hst_ded_01",
      organizationId: "org_acme",
      status: "active" as const,
      hostingMode: "dedicated" as const,
      dedicatedScope: true,
      createdAt: SAMPLE_TIMESTAMP,
      updatedAt: SAMPLE_TIMESTAMP,
    };
    expect(HostAllocationDtoSchema.parse(alloc)).toEqual(alloc);
  });

  it("validates ServiceTemplateDto & SiteDetailDto", () => {
    const tpl = {
      id: "tpl_wp",
      name: "WordPress",
      slug: "wordpress",
      description: "WordPress 6.4 + PHP 8.3",
      category: "cms",
      defaultImage: "wordpress:6.4-php8.3",
      defaultPort: 80,
      environmentSchema: {},
      defaultConfiguration: {},
      approvedForDedicated: true,
      approvedForShared: false,
      minCpuMilli: 500,
      minMemoryBytes: "536870912",
      createdAt: SAMPLE_TIMESTAMP,
      updatedAt: SAMPLE_TIMESTAMP,
    };
    expect(ServiceTemplateDtoSchema.parse(tpl)).toEqual(tpl);

    const siteDetail = {
      id: "site_shop",
      organizationId: "org_acme",
      hostAllocationId: "alloc_01",
      name: "Shop",
      slug: "shop",
      status: "ready" as const,
      createdAt: SAMPLE_TIMESTAMP,
      updatedAt: SAMPLE_TIMESTAMP,
      services: [
        {
          id: "svc_wp",
          siteId: "site_shop",
          organizationId: "org_acme",
          serviceTemplateId: "tpl_wp",
          name: "WordPress",
          desiredStatus: "running" as const,
          currentRevisionId: "rev_01",
          createdAt: SAMPLE_TIMESTAMP,
          updatedAt: SAMPLE_TIMESTAMP,
        },
      ],
      domains: [
        {
          id: "dom_01",
          siteId: "site_shop",
          organizationId: "org_acme",
          hostname: "negozio.acme.it",
          isPrimary: true,
          status: "active" as const,
          createdAt: SAMPLE_TIMESTAMP,
          updatedAt: SAMPLE_TIMESTAMP,
        },
      ],
      phpVersion: null,
      siteType: null,
      driftSummary: {
        totalServices: 1,
        inSyncCount: 1,
        driftedCount: 0,
        unknownCount: 0,
        overallDriftStatus: "in_sync" as const,
      },
    };
    expect(SiteDetailDtoSchema.parse(siteDetail)).toEqual(siteDetail);
  });
});

describe("@hosting-panel/contracts — Site Files Schemas & Reasons", () => {
  it("validates SiteFilePathSchema normalization and invalid segment refusals", () => {
    expect(SiteFilePathSchema.parse("")).toBe("");
    expect(SiteFilePathSchema.parse("a/b")).toBe("a/b");
    expect(SiteFilePathSchema.parse("a/b/")).toBe("a/b");
    expect(SiteFilePathSchema.parse("a//b/")).toBe("a/b");
    expect(SiteFilePathSchema.parse("a".repeat(255))).toBe("a".repeat(255));
    expect(SiteFilePathSchema.parse(".htaccess")).toBe(".htaccess");

    const invalidPaths = [
      "/a/b",
      "/",
      ".",
      "a/./b",
      "..",
      "a/../b",
      `a/${String.fromCharCode(0)}b`,
      "a/\nb",
      `a/${String.fromCharCode(0x7f)}b`,
      "a".repeat(256),
      "é".repeat(128),
      ".htpanel-x",
      "wp-content/.htpanel-upload-0123456789abcdef.part",
    ];
    for (const candidate of invalidPaths) {
      const res = SiteFilePathSchema.safeParse(candidate);
      expect(res.success, `expected '${candidate}' to fail`).toBe(false);
      if (!res.success) {
        expect(res.error.issues[0]?.message).toBe("invalid_path");
      }
    }

    expect(SiteFileItemPathSchema.safeParse("").success).toBe(false);
    expect(SiteFileListQuerySchema.parse({})).toEqual({ path: "" });
    expect(SiteFileReadQuerySchema.parse({ path: "index.php" })).toEqual({
      path: "index.php",
      offset: 0,
      length: SITE_FILE_CHUNK_BYTES,
    });
  });

  it("enforces base64 chunk bounds and upload id format", () => {
    expect(SiteFileChunkBase64Schema.parse("")).toBe("");
    const exactLimit = Buffer.alloc(SITE_FILE_CHUNK_BYTES).toString("base64");
    expect(SiteFileChunkBase64Schema.safeParse(exactLimit).success).toBe(true);

    const overLimit = Buffer.alloc(SITE_FILE_CHUNK_BYTES + 1).toString("base64");
    const overRes = SiteFileChunkBase64Schema.safeParse(overLimit);
    expect(overRes.success).toBe(false);
    expect(overRes.success ? undefined : overRes.error.issues[0]?.message).toBe("too_large");

    expect(SiteFileChunkBase64Schema.safeParse("abc").success).toBe(false);
    expect(SiteFileChunkBase64Schema.safeParse("A=AA").success).toBe(false);

    expect(SiteFileUploadIdSchema.safeParse("upload_0123456789").success).toBe(true);
    expect(SiteFileUploadIdSchema.safeParse("a".repeat(64)).success).toBe(true);
    expect(SiteFileUploadIdSchema.safeParse("short_123456789").success).toBe(false);
    expect(SiteFileUploadIdSchema.safeParse("a".repeat(65)).success).toBe(false);
    expect(SiteFileUploadIdSchema.safeParse("bad/id_1234567890").success).toBe(false);
  });

  it("maps every SITE_FILE_ERROR_REASONS token to an ErrorCode in SITE_FILE_REASON_CODES", () => {
    expect(new Set(SITE_FILE_ERROR_REASONS).size).toBe(SITE_FILE_ERROR_REASONS.length);
    expect(Object.keys(SITE_FILE_REASON_CODES).sort()).toEqual([...SITE_FILE_ERROR_REASONS].sort());

    const errorCodeSet = new Set<string>(ERROR_CODES);
    for (const reason of SITE_FILE_ERROR_REASONS) {
      expect(errorCodeSet.has(SITE_FILE_REASON_CODES[reason])).toBe(true);
    }
    expect(SITE_FILE_REASON_CODES.exists).toBe("ALREADY_EXISTS");
    expect(SITE_FILE_REASON_CODES.zip_unavailable).toBe("NOT_SUPPORTED");
    expect(SITE_FILE_REASON_CODES.not_ready).toBe("RESOURCE_LOCKED");
    expect(SITE_FILE_REASON_CODES.protected).toBe("PERMISSION_DENIED");
  });

  it("enforces batch bounds, move constraints, DTO security, and IPC schemas", () => {
    const validBatch = Array.from({ length: SITE_FILE_BATCH_MAX }, (_, i) => `file-${String(i)}.txt`);
    expect(SiteFileDeleteRequestSchema.safeParse({ paths: validBatch }).success).toBe(true);
    expect(
      SiteFileDeleteRequestSchema.safeParse({ paths: [...validBatch, "extra.txt"] }).success,
    ).toBe(false);

    expect(SiteFileMoveRequestSchema.safeParse({ from: "dir", to: "dir" }).success).toBe(false);
    expect(SiteFileMoveRequestSchema.safeParse({ from: "dir", to: "dir/sub" }).success).toBe(false);
    expect(SiteFileMoveRequestSchema.safeParse({ from: "dir", to: "dir2" }).success).toBe(true);

    expect(SiteFileArchiveRequestSchema.safeParse({ paths: ["a"], to: "out.txt" }).success).toBe(
      false,
    );
    expect(SiteFileArchiveRequestSchema.safeParse({ paths: ["a"], to: "out.zip" }).success).toBe(
      true,
    );
    expect(SiteFileExtractRequestSchema.safeParse({ path: "out.zip", to: "" }).success).toBe(true);

    const listDto = {
      entries: [
        {
          name: "index.php",
          kind: "file" as const,
          size: 42,
          modifiedAt: SAMPLE_TIMESTAMP,
          writable: true,
        },
      ],
      truncated: false,
    };
    expect(SiteFileListDtoSchema.parse(listDto)).toEqual(listDto);
    expect(findForbiddenPublicDtoKeys(listDto)).toEqual([]);
    expect(
      findForbiddenPublicDtoKeys({ dataBase64: "YQ==", size: 1, eof: true }),
    ).toEqual([]);
    expect(SiteFileWriteResultDtoSchema.parse({ received: 10 })).toEqual({ received: 10 });

    expect(
      SiteFilesIpcRequestSchema.parse({
        serviceInstanceId: "svc_1",
        op: "list",
        path: "",
      }),
    ).toEqual({ serviceInstanceId: "svc_1", op: "list", path: "" });

    expect(SiteFileEntrySchema.safeParse({ ...listDto.entries[0], name: "" }).success).toBe(false);
    expect(
      SITE_FILES_RESULT_SCHEMAS.stat.parse({
        entry: { ...listDto.entries[0], name: "", kind: "dir", size: 0 },
      }),
    ).toEqual({
      entry: {
        name: "",
        kind: "dir",
        size: 0,
        modifiedAt: SAMPLE_TIMESTAMP,
        writable: true,
      },
    });
  });
});

describe("@hosting-panel/contracts — Site SFTP Schemas & DTO Security", () => {
  it("normalizes and validates SftpUserNameSchema and CreateSiteSftpUserRequestSchema", () => {
    expect(SITE_SFTP_MAX_USERS).toBe(10);
    expect(SftpUserNameSchema.parse(" Dev1 ")).toBe("dev1");
    expect(CreateSiteSftpUserRequestSchema.parse({ name: " Dev1 " })).toEqual({ name: "dev1" });

    for (const bad of ["", "   ", "a_b", "a-b", "a".repeat(17), "dev.1"]) {
      const res = SftpUserNameSchema.safeParse(bad);
      expect(res.success, `expected '${bad}' to fail`).toBe(false);
      if (!res.success) {
        expect(res.error.issues[0]?.message).toBe("invalid_name");
      }
    }
  });

  it("validates every new SFTP DTO and rejects forbidden public DTO keys", () => {
    const userDto = SiteSftpUserDtoSchema.parse({
      id: "sftp_usr_01",
      username: "s01234567_dev1",
      createdAt: SAMPLE_TIMESTAMP,
      passwordChangedAt: SAMPLE_TIMESTAMP,
    });
    const sftpDto = SiteSftpDtoSchema.parse({
      available: true,
      host: "203.0.113.10",
      port: 2222,
      hostKeyFingerprint: "SHA256:abcdef0123456789abcdef0123456789abcdef01234",
      users: [userDto],
    });
    const createdDto = SiteSftpUserCreatedDtoSchema.parse({
      user: userDto,
      temporaryPassword: "a".repeat(24),
    });
    const resetDto = SiteSftpPasswordResetDtoSchema.parse({
      temporaryPassword: "b".repeat(24),
    });

    for (const dto of [userDto, sftpDto, createdDto, resetDto]) {
      expect(findForbiddenPublicDtoKeys(dto)).toEqual([]);
    }
    expect(findForbiddenPublicDtoKeys({ passwordHash: "$6$salt$hash" })).toEqual(["passwordHash"]);
  });
});

describe("@hosting-panel/contracts — WordPress tools DTOs", () => {
  const plugin = { name: "akismet", title: "Akismet", status: "active", version: "5.0", updateVersion: null };
  const state = {
    coreVersion: "6.8",
    coreUpdate: null,
    updatesKnown: true,
    plugins: [plugin],
    themes: [],
    administrators: [{ id: 1, login: "admin" }],
    checkedAt: "2026-11-15T10:00:00.000Z",
    problem: null,
  };
  const item = { type: "plugin", name: "akismet", oldVersion: "5.0", newVersion: "5.1", status: "updated" };
  const lastUpdate = {
    operationId: "op_1",
    target: { scope: "all" },
    status: "succeeded",
    finishedAt: "2026-11-15T10:00:00.000Z",
    problem: null,
    backup: "taken",
    items: [item],
  };

  it("isWordpressSite reads the site type", () => {
    expect(isWordpressSite({ siteType: "wordpress" })).toBe(true);
    expect(isWordpressSite({ siteType: null })).toBe(false);
    expect(isWordpressSite({ siteType: "x" })).toBe(false);
  });

  it("kinds and backup lists grow", () => {
    expect(WORDPRESS_OPERATION_KINDS).toEqual(["site.wordpress.inspect", "site.wordpress.update"]);
    expect(BACKUP_KINDS).toContain("pre_update");
    expect(HEAVY_BACKUP_OPERATION_KINDS).toContain("site.wordpress.update");
  });

  it("the update request is closed", () => {
    const ok = (v: unknown) => SiteWordpressUpdateRequestSchema.safeParse(v).success;
    expect(ok({ scope: "all" })).toBe(true);
    expect(ok({ scope: "core" })).toBe(true);
    expect(ok({ scope: "plugin", name: "akismet" })).toBe(true);
    expect(ok({ scope: "theme", name: "twentytwentyfive" })).toBe(true);
    expect(ok({ scope: "all", name: "akismet" })).toBe(false);
    expect(ok({ scope: "core", extra: 1 })).toBe(false);
    expect(ok({ scope: "plugin" })).toBe(false);
    expect(ok({ scope: "plugin", name: "-rf" })).toBe(false);
    expect(ok({ scope: "theme", name: "a b" })).toBe(false);
    expect(ok({ scope: "plugin", name: "../x" })).toBe(false);
  });

  it("the DTOs are bounded", () => {
    expect(SiteWordpressStateDtoSchema.safeParse(state).success).toBe(true);
    expect(SiteWordpressStateDtoSchema.safeParse({ ...state, coreVersion: null, problem: "config_broken" }).success).toBe(true);
    expect(SiteWordpressStateDtoSchema.safeParse({ ...state, plugins: Array(501).fill(plugin) }).success).toBe(false);
    expect(SiteWordpressStateDtoSchema.safeParse({ ...state, problem: "site_stopped" }).success).toBe(false);
    expect(SiteWordpressStateDtoSchema.safeParse({ ...state, extra: 1 }).success).toBe(false);
    expect(SiteWordpressLastUpdateDtoSchema.safeParse(lastUpdate).success).toBe(true);
    expect(SiteWordpressLastUpdateDtoSchema.safeParse({ ...lastUpdate, items: Array(702).fill(item) }).success).toBe(false);
  });

  it("the reset answer holds only the temporary password", () => {
    const pw = "A".repeat(24);
    expect(SiteWordpressPasswordResetDtoSchema.safeParse({ temporaryPassword: pw }).success).toBe(true);
    expect(SiteWordpressPasswordResetDtoSchema.safeParse({ temporaryPassword: pw, password: pw }).success).toBe(false);
    expect(SiteWordpressPasswordResetDtoSchema.safeParse({ temporaryPassword: "short" }).success).toBe(false);
  });
});

describe("@hosting-panel/contracts — Panel mail IPC", () => {
  const valid = {
    kind: "password_reset",
    to: "customer@example.test",
    from: "panel@example.test",
    locale: "it",
    link: `https://panel.example.test/reset-password#${"A1b2-_".repeat(7)}x`,
  };

  it("accepts a reset link of 43 url-safe characters", () => {
    expect(PANEL_MAIL_KINDS).toEqual(["password_reset", "notification", "email_confirmation", "email_approval", "email_changed", "account_notice"]);
    expect(PanelMailIpcRequestSchema.parse(valid)).toEqual(valid);
  });

  it("limits account notices to the matching signed-in page without private details", () => {
    const mail = { ...valid, kind: "account_notice", notice: "account", link: "https://panel.example.test/account" };
    expect(PanelMailIpcRequestSchema.parse(mail)).toEqual(mail);
    for (const patch of [
      { notice: "review" }, { notice: "unknown" }, { reason: "private" }, { value: "private" },
      { link: mail.link + "?email=user@example.test" }, { link: valid.link }, { link: "https://!" },
    ]) expect(PanelMailIpcRequestSchema.safeParse({ ...mail, ...patch }).success).toBe(false);
  });

  it.each(["email_confirmation", "email_approval", "email_changed"])("accepts only closed %s messages with an HTTPS link", (kind) => {
    const mail = { ...valid, kind, link: "https://panel.example.test/account" };
    expect(PanelMailIpcRequestSchema.parse(mail)).toEqual(mail);
    for (const patch of [{ link: null }, { link: "http://panel.example.test" }, { subject: "Injected" }, { to: "bad" }, { locale: "fr" }]) {
      expect(PanelMailIpcRequestSchema.safeParse({ ...mail, ...patch }).success).toBe(false);
    }
  });

  it.each([
    ["an http link", { link: "http://panel.example.test/reset-password#abc" }],
    ["a link with a space", { link: "https://panel.example.test/reset password#abc" }],
    ["a link with a line break", { link: "https://panel.example.test/reset-password#abc\nBcc: x@example.test" }],
    ["an unknown kind", { kind: "welcome" }],
    ["an unknown locale", { locale: "de" }],
    ["an extra key", { subject: "Hello" }],
  ])("refuses %s", (_name, patch) => {
    expect(PanelMailIpcRequestSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  });
});

describe("@hosting-panel/contracts — Admin health and alerts", () => {
  it("pins the alert kinds, panel components and panel containers in order", () => {
    expect(ALERT_KINDS).toEqual([
      "disk_high", "certificate_expiring", "certificate_not_issued", "panel_certificate_expiring",
      "manual_certificate_expiring", "backup_failed", "panel_backup_failed", "backup_storage_test_failed", "backup_target_space_low",
      "backup_site_without_target", "panel_backup_without_target", "backup_partial", "component_down",
      "site_container_down", "restore_undo_incomplete", "restore_stuck", "operation_unknown", "operation_stuck", "app_backup_failed",
      "app_writable_layer_large", "app_stack_down", "app_certificate_expiring", "app_certificate_not_issued",
      "node_failover_triggered",
      "branding_domain_unavailable",
    ]);
    expect(PANEL_COMPONENTS).toEqual([
      "api", "web", "database", "executor", "host_agent", "docker_engine",
      "ingress_proxy", "shared_database", "phpmyadmin", "sftp", "mail_relay",
    ]);
    expect(PANEL_CONTAINERS).toEqual(["ingress_proxy", "shared_database", "phpmyadmin", "sftp", "mail_relay"]);
  });

  it("gives every alert kind a severity", () => {
    expect(Object.keys(ALERT_SEVERITY).sort()).toEqual([...ALERT_KINDS].sort());
  });

  it("accepts the alert of a panel copy without a usable destination with no details and nothing else", () => {
    const alert = { kind: "panel_backup_without_target", severity: "warning", subject: "panel", since: null, details: {} };
    expect(ALERT_SEVERITY.panel_backup_without_target).toBe("warning");
    expect(AdminAlertDtoSchema.safeParse(alert).success).toBe(true);
    expect(AdminAlertDtoSchema.safeParse({ ...alert, details: { targetId: "bkt_x" } }).success).toBe(false);
  });

  it("accepts the alert of an application's nightly backup for each of its four reasons and for no other", () => {
    const alert = {
      kind: "app_backup_failed",
      severity: "warning",
      subject: "stk_1",
      since: SAMPLE_TIMESTAMP,
      details: { stackId: "stk_1", stackName: "Storage", organizationName: "Acme", at: SAMPLE_TIMESTAMP, reason: "failed" },
    };
    for (const reason of ["failed", "partial", "no_space", "no_destination"]) {
      expect(AdminAlertDtoSchema.safeParse({ ...alert, details: { ...alert.details, reason } }).success, reason).toBe(true);
    }
    expect(AdminAlertDtoSchema.safeParse({ ...alert, details: { ...alert.details, reason: "half" } }).success).toBe(false);
  });

  it("accepts a manual certificate alert per tier with either severity and nothing else", () => {
    const manual = {
      kind: "manual_certificate_expiring",
      severity: "warning",
      subject: "ctv_1",
      since: null,
      details: { siteId: null, siteName: null, certificateId: "cti_1", certificateName: "hotel", notAfter: SAMPLE_TIMESTAMP, tier: "warning" },
    };
    expect(ALERT_SEVERITY.manual_certificate_expiring).toBe("warning");
    for (const [tier, severity] of [["warning", "warning"], ["critical", "critical"], ["expired", "critical"]] as const) {
      expect(AdminAlertDtoSchema.safeParse({ ...manual, severity, details: { ...manual.details, tier } }).success).toBe(true);
    }
    expect(AdminAlertDtoSchema.safeParse({ ...manual, details: { ...manual.details, tier: "notice" } }).success).toBe(false);
    expect(AdminAlertDtoSchema.safeParse({ ...manual, details: { ...manual.details, leafPem: "x" } }).success).toBe(false);
  });

  it("accepts the alert of a large writable layer per tier, with its fixed details and nothing else", () => {
    const large = {
      kind: "app_writable_layer_large",
      severity: "warning",
      subject: "stk_1:web",
      since: null,
      details: { stackId: "stk_1", stackName: "Shop", componentKey: "web", writableBytes: APP_WRITABLE_WARN_BYTES + 1, observedAt: SAMPLE_TIMESTAMP },
    };
    // The thresholds are code constants, in whole bytes: 2 GiB warns, 8 GiB is critical.
    expect(APP_WRITABLE_WARN_BYTES).toBe(2 * 1024 ** 3);
    expect(APP_WRITABLE_CRITICAL_BYTES).toBe(8 * 1024 ** 3);
    expect(ALERT_SEVERITY.app_writable_layer_large).toBe("warning");
    for (const severity of ["warning", "critical"]) {
      expect(AdminAlertDtoSchema.safeParse({ ...large, severity }).success, severity).toBe(true);
    }
    for (const writableBytes of [-1, 1.5, "10", null]) {
      expect(AdminAlertDtoSchema.safeParse({ ...large, details: { ...large.details, writableBytes } }).success, String(writableBytes)).toBe(false);
    }
    expect(AdminAlertDtoSchema.safeParse({ ...large, details: { ...large.details, containerId: "abc" } }).success).toBe(false);
    expect(AdminAlertDtoSchema.safeParse({ ...large, details: { stackId: "stk_1" } }).success).toBe(false);
  });

  const diskAlert = {
    kind: "disk_high",
    severity: "critical",
    subject: "panel_data",
    since: null,
    details: { paths: ["panel_data"], usedPercent: 91 },
  };

  it("accepts a disk alert and refuses an unknown kind or an extra detail key", () => {
    expect(AdminAlertDtoSchema.safeParse(diskAlert).success).toBe(true);
    expect(AdminAlertDtoSchema.safeParse({ ...diskAlert, kind: "disk_full" }).success).toBe(false);
    expect(
      AdminAlertDtoSchema.safeParse({ ...diskAlert, details: { ...diskAlert.details, path: "/var/lib/docker" } }).success,
    ).toBe(false);
  });

  it("bounds the panel log request", () => {
    expect(PanelContainerLogsIpcRequestSchema.safeParse({ component: "sftp", tail: 1 }).success).toBe(true);
    expect(PanelContainerLogsIpcRequestSchema.safeParse({ component: "sftp", tail: 500 }).success).toBe(true);
    expect(PanelContainerLogsIpcRequestSchema.safeParse({ component: "sftp", tail: 0 }).success).toBe(false);
    expect(PanelContainerLogsIpcRequestSchema.safeParse({ component: "sftp", tail: 501 }).success).toBe(false);
    expect(PanelContainerLogsIpcRequestSchema.safeParse({ component: "hp_sftp", tail: 10 }).success).toBe(false);
  });

  it("names a disk only by the closed list, never by a path", () => {
    expect(HOST_DISK_PATHS).toEqual(["panel_data", "docker_data", "database_data", "root"]);
    const disk = { paths: ["panel_data", "root"], usedBytes: "10", totalBytes: "100" };
    expect(HostDiskWireSchema.safeParse(disk).success).toBe(true);
    expect(HostDiskWireSchema.safeParse({ ...disk, paths: ["/var/lib/docker"] }).success).toBe(false);
  });
});

describe("@hosting-panel/contracts — M5d host agent wire", () => {
  const v4 = (n: number) => Array.from({ length: n }, (_, i) => `192.0.${2 + (i >> 8)}.${i & 255}`);

  it("bounds the firewall lists", () => {
    const sets = { openedPorts: [8080, 8443, 9100, 10050, 6556, 5666], blockedV4: v4(500), blockedV6: ["2001:db8::/32"] };
    expect(HostFirewallSetsIpcSchema.safeParse(sets).success).toBe(true);
    expect(HostFirewallSetsIpcSchema.safeParse({ ...sets, openedPorts: [...sets.openedPorts, 8081] }).success).toBe(false);
    expect(HostFirewallSetsIpcSchema.safeParse({ ...sets, blockedV4: v4(501) }).success).toBe(false);
    expect(HostFirewallSetsIpcSchema.safeParse({ ...sets, blockedV6: Array.from({ length: 501 }, (_, i) => `2001:db8::${(i + 1).toString(16)}`) }).success).toBe(false);
    expect(HostFirewallSetsIpcSchema.safeParse({ ...sets, extra: 1 }).success).toBe(false);
  });

  it("carries the four base rule states the agent reads, unmanaged among them (R202 1.3)", () => {
    const state = { openedPorts: [], blockedV4: [], blockedV6: [], readAt: "2026-11-17T06:00:00.000Z" };
    for (const baseRules of ["absent", "outdated", "current", "unmanaged"]) expect(HostFirewallStateWireSchema.safeParse({ ...state, baseRules }).success, baseRules).toBe(true);
    expect(HostFirewallStateWireSchema.safeParse({ ...state, baseRules: "disabled" }).success).toBe(false);
  });

  it("takes one of the seven jobs and nothing else", () => {
    expect(IPC_HOST_JOBS).toHaveLength(7);
    for (const job of IPC_HOST_JOBS) expect(HostJobIpcRequestSchema.safeParse({ job }).success).toBe(true);
    expect(HostJobIpcRequestSchema.safeParse({ job: "reboot" }).success).toBe(false);
    expect(HostJobIpcRequestSchema.safeParse({ job: "os_refresh", extra: 1 }).success).toBe(false);
  });

  it("refuses a journal line over 4096 characters", () => {
    const at = "2026-11-17T10:00:00.000Z";
    expect(HostJournalLineWireSchema.safeParse({ at, message: "x".repeat(4096) }).success).toBe(true);
    expect(HostJournalLineWireSchema.safeParse({ at, message: "x".repeat(4097) }).success).toBe(false);
  });

  it("parses a panel container with and without imageCurrent", () => {
    const row = { component: "sftp", state: "running", expected: true, startedAt: null, restartCount: 0 };
    expect(PanelContainerStatusWireSchema.safeParse(row).success).toBe(true);
    expect(PanelContainerStatusWireSchema.safeParse({ ...row, imageCurrent: false }).success).toBe(true);
    expect(PanelContainerStatusWireSchema.safeParse({ ...row, imageCurrent: null }).success).toBe(true);
  });
});

describe("RestartInputSchema (R201 1.3)", () => {
  it("refuses a reason holding U+0000 anywhere; a line break stays accepted", () => {
    for (const reason of ["\u0000disk full", "disk\u0000full", "disk full\u0000"]) {
      expect(RestartInputSchema.safeParse({ reason }).success).toBe(false);
    }
    expect(RestartInputSchema.parse({ reason: "disk full\nsee ticket" })).toEqual({ reason: "disk full\nsee ticket" });
  });
});

describe("@hosting-panel/contracts — values read from the site-type definition", () => {
  const hex = "0123456789ab";

  it("the database patterns accept and refuse the same strings as before", () => {
    expect(SITE_DATABASE_PREFIX_PATTERN.source).toBe("^(?:wp)_[0-9a-f]{12}$");
    expect(SITE_DATABASE_PREFIX_PATTERN.test(`wp_${hex}`)).toBe(true);
    expect(SITE_DATABASE_PREFIX_PATTERN.test(`xx_${hex}`)).toBe(false);
    expect(SITE_DATABASE_PREFIX_PATTERN.test(`wp_${hex}_shop`)).toBe(false);
    expect(SITE_DATABASE_NAME_PATTERN.test(`wp_${hex}`)).toBe(true);
    expect(SITE_DATABASE_NAME_PATTERN.test(`wp_${hex}_shop_1`)).toBe(true);
    expect(SITE_DATABASE_NAME_PATTERN.test(`xx_${hex}_shop`)).toBe(false);
    expect(SITE_DATABASE_NAME_PATTERN.test(`wp_${hex}_Shop`)).toBe(false);
    expect(SITE_DATABASE_CUSTOM_NAME_PATTERN.test(`wp_${hex}_shop`)).toBe(true);
    expect(SITE_DATABASE_CUSTOM_NAME_PATTERN.test(`wp_${hex}`)).toBe(false);
    expect(SITE_DATABASE_CUSTOM_NAME_PATTERN.test(`xx_${hex}_shop`)).toBe(false);
  });

  it("siteDatabasePrefix gives the same string as before", () => {
    expect(siteDatabasePrefix("site_1")).toBe(`wp_${createHash("sha256").update("site_1").digest("hex").slice(0, 12)}`);
  });

  it("the heavy kinds keep their seven values in order", () => {
    expect(HEAVY_BACKUP_OPERATION_KINDS).toEqual([
      "site.backups.create",
      "site.backups.restore",
      "site.backups.download",
      "site.wordpress.update",
      "site.wordpress.import",
      "site.move",
      "site.failover_restore",
    ]);
  });

  it("the WordPress runtime keeps its path and volume suffix", () => {
    expect(resolveWordpressRuntime("8.4")).toEqual({
      image: "wordpress:7.1.4-php8.4-apache",
      internalPort: 80,
      contentPath: "/var/www/html",
      volumeSuffix: "html",
      resourceLimits: { cpuMilli: 1000, memoryBytes: "536870912" },
    });
  });
});

describe("@hosting-panel/contracts — the site DTOs carry the site type", () => {
  const site = {
    id: "site_1",
    organizationId: "org_1",
    hostAllocationId: "alloc_1",
    name: "Shop",
    slug: "shop",
    status: "ready",
    phpVersion: "8.4",
    siteType: "wordpress",
    createdAt: SAMPLE_TIMESTAMP,
    updatedAt: SAMPLE_TIMESTAMP,
  };

  it("siteType is a known key or null, and required", () => {
    expect(SiteSummaryDtoSchema.parse(site).siteType).toBe("wordpress");
    expect(SiteSummaryDtoSchema.parse({ ...site, phpVersion: null, siteType: null }).siteType).toBeNull();
    expect(SiteSummaryDtoSchema.safeParse({ ...site, siteType: "x" }).success).toBe(false);
    const { siteType: _omitted, ...withoutType } = site;
    expect(SiteSummaryDtoSchema.safeParse(withoutType).success).toBe(false);
    expect(ManagedSiteDtoSchema.parse({ ...site, primaryDomain: null }).siteType).toBe("wordpress");
    expect(AdminSiteDtoSchema.parse({ ...site, primaryDomain: null, owner: null, template: null }).siteType).toBe("wordpress");
  });

  it("phpVersions (issue #274) is optional on the answer for one site and holds supported versions only", () => {
    const managed = { ...site, primaryDomain: null };
    expect(ManagedSiteDtoSchema.parse(managed)).not.toHaveProperty("phpVersions");
    expect(ManagedSiteDtoSchema.parse({ ...managed, phpVersions: ["8.4", "8.5"] }).phpVersions).toEqual(["8.4", "8.5"]);
    expect(ManagedSiteDtoSchema.safeParse({ ...managed, phpVersions: ["8.2"] }).success).toBe(false);
    const detail = { ...site, services: [], domains: [], driftSummary: { totalServices: 0, inSyncCount: 0, driftedCount: 0, unknownCount: 0, overallDriftStatus: "in_sync" } };
    expect(SiteDetailDtoSchema.parse(detail)).not.toHaveProperty("phpVersions");
    expect(SiteDetailDtoSchema.parse({ ...detail, phpVersions: ["8.5"] }).phpVersions).toEqual(["8.5"]);
    // The list row and the summary have no such field: a list does not read one template version per row.
    expect(Object.keys(SiteSummaryDtoSchema.shape)).not.toContain("phpVersions");
  });

  it("carries optional infrastructure placement metadata on AdminSiteDto only, never on tenant-facing site DTOs", () => {
    const legacyManaged = { ...site, primaryDomain: "shop.example.test" };
    const legacyAdmin = { ...legacyManaged, owner: null, template: null };
    const legacyDetail = {
      ...site,
      services: [],
      domains: [],
      driftSummary: { totalServices: 0, inSyncCount: 0, driftedCount: 0, unknownCount: 0, overallDriftStatus: "in_sync" },
    };

    const placementKeys = ["hostId", "hostHostname", "nodePoolId", "faultDomainName"] as const;
    const placement = {
      hostId: "host_worker_1",
      hostHostname: "worker-01.example.test",
      nodePoolId: "pool_eu_1",
      faultDomainName: "eu-central-1a",
    };
    const nullablePlacement = {
      hostId: "host_worker_1",
      hostHostname: "worker-01.example.test",
      nodePoolId: null,
      faultDomainName: null,
    };

    // Legacy AdminSiteDto payloads without placement fields remain valid and omit those keys.
    const parsedLegacyAdmin = AdminSiteDtoSchema.parse(legacyAdmin);
    for (const key of placementKeys) {
      expect(parsedLegacyAdmin).not.toHaveProperty(key);
    }

    // AdminSiteDto accepts populated and nullable placement metadata.
    const withPlacement = AdminSiteDtoSchema.parse({ ...legacyAdmin, ...placement });
    expect(withPlacement.hostId).toBe(placement.hostId);
    expect(withPlacement.hostHostname).toBe(placement.hostHostname);
    expect(withPlacement.nodePoolId).toBe(placement.nodePoolId);
    expect(withPlacement.faultDomainName).toBe(placement.faultDomainName);
    expect(findForbiddenPublicDtoKeys(withPlacement)).toEqual([]);

    const withNulls = AdminSiteDtoSchema.parse({ ...legacyAdmin, ...nullablePlacement });
    expect(withNulls.nodePoolId).toBeNull();
    expect(withNulls.faultDomainName).toBeNull();

    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, hostId: "" }).success).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, hostId: null }).success).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, hostId: "h".repeat(129) }).success).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, hostHostname: "" }).success).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, hostHostname: null }).success).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, nodePoolId: "" }).success).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, nodePoolId: "p".repeat(129) }).success).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, faultDomainName: "" }).success).toBe(false);

    // Tenant-facing site DTOs must not expose infrastructure host placement fields.
    for (const [schema, payload] of [
      [SiteSummaryDtoSchema, site],
      [ManagedSiteDtoSchema, legacyManaged],
      [SiteDetailDtoSchema, legacyDetail],
    ] as const) {
      for (const key of placementKeys) {
        expect(Object.keys(schema.shape)).not.toContain(key);
      }
      const parsed = schema.parse({ ...payload, ...placement });
      for (const key of placementKeys) {
        expect(parsed).not.toHaveProperty(key);
      }
      expect(schema.strict().safeParse({ ...payload, ...placement }).success).toBe(false);
    }
  });
});

describe("@hosting-panel/contracts — multi-node site creation placement inputs", () => {
  const baseCreateInput = {
    name: "Shop",
    domain: "shop.example.test",
    title: "Shop",
    adminUser: "owner",
    adminEmail: "owner@shop.example.test",
    adminPassword: "correct-horse-battery",
  };

  it("accepts neither, hostId only, or nodePoolId only on CreateManagedSiteInputSchema and AdminCreateSiteInputSchema", () => {
    const customerDefault = CreateManagedSiteInputSchema.parse(baseCreateInput);
    expect(customerDefault.hostId).toBeUndefined();
    expect(customerDefault.nodePoolId).toBeUndefined();

    const customerHost = CreateManagedSiteInputSchema.parse({ ...baseCreateInput, hostId: "host_worker_1" });
    expect(customerHost.hostId).toBe("host_worker_1");
    expect(customerHost.nodePoolId).toBeUndefined();

    const customerPool = CreateManagedSiteInputSchema.parse({ ...baseCreateInput, nodePoolId: "pool_eu_1" });
    expect(customerPool.hostId).toBeUndefined();
    expect(customerPool.nodePoolId).toBe("pool_eu_1");

    const adminDefault = AdminCreateSiteInputSchema.parse({ ...baseCreateInput, ownerOrganizationId: null });
    expect(adminDefault.hostId).toBeUndefined();
    expect(adminDefault.nodePoolId).toBeUndefined();

    const adminHost = AdminCreateSiteInputSchema.parse({
      ...baseCreateInput,
      ownerOrganizationId: "org_1",
      hostId: "host_worker_1",
    });
    expect(adminHost.hostId).toBe("host_worker_1");
    expect(adminHost.nodePoolId).toBeUndefined();

    const adminPool = AdminCreateSiteInputSchema.parse({
      ...baseCreateInput,
      ownerOrganizationId: null,
      nodePoolId: "pool_eu_1",
    });
    expect(adminPool.hostId).toBeUndefined();
    expect(adminPool.nodePoolId).toBe("pool_eu_1");
  });

  it("rejects specifying both hostId and nodePoolId with placement_conflict reason on both schemas", () => {
    for (const result of [
      CreateManagedSiteInputSchema.safeParse({
        ...baseCreateInput,
        hostId: "host_worker_1",
        nodePoolId: "pool_eu_1",
      }),
      AdminCreateSiteInputSchema.safeParse({
        ...baseCreateInput,
        ownerOrganizationId: "org_1",
        hostId: "host_worker_1",
        nodePoolId: "pool_eu_1",
      }),
    ]) {
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues).toHaveLength(1);
      const issue = result.error.issues[0];
      expect(issue?.code).toBe("custom");
      expect(issue?.path).toEqual(["hostId"]);
      expect(issue?.message).toBe("Choose either a specific server or a node pool, not both.");
      expect((issue as { readonly params?: { readonly reason?: unknown } }).params?.reason).toBe(
        "placement_conflict",
      );
    }

    for (const bad of ["", "x".repeat(129), null]) {
      expect(CreateManagedSiteInputSchema.safeParse({ ...baseCreateInput, hostId: bad }).success).toBe(false);
      expect(CreateManagedSiteInputSchema.safeParse({ ...baseCreateInput, nodePoolId: bad }).success).toBe(false);
    }
  });

  it("preserves .shape field access on CreateManagedSiteInputSchema and AdminCreateSiteInputSchema after superRefine", () => {
    expect(CreateManagedSiteInputSchema.shape.name.safeParse("My Site").success).toBe(true);
    expect(CreateManagedSiteInputSchema.shape.name.safeParse("   ").success).toBe(false);
    expect(CreateManagedSiteInputSchema.shape.title.safeParse("My Site").success).toBe(true);
    expect(CreateManagedSiteInputSchema.shape.adminUser.safeParse("owner").success).toBe(true);
    expect(CreateManagedSiteInputSchema.shape.adminEmail.safeParse("owner@example.test").success).toBe(true);
    expect(CreateManagedSiteInputSchema.shape.adminPassword.safeParse("correct-horse-battery").success).toBe(true);
    expect(CreateManagedSiteInputSchema.shape.hostId.safeParse("host_worker_1").success).toBe(true);
    expect(CreateManagedSiteInputSchema.shape.nodePoolId.safeParse("pool_eu_1").success).toBe(true);
    expect(AdminCreateSiteInputSchema.shape.name.safeParse("My Site").success).toBe(true);
    expect(AdminCreateSiteInputSchema.shape.ownerOrganizationId.safeParse(null).success).toBe(true);
  });
});

describe("@hosting-panel/contracts — the sign-in input", () => {
  it("the email has at most 254 characters after trimming (RFC 5321)", () => {
    const at254 = `${"a".repeat(245)}@hotel.it`;
    expect(at254).toHaveLength(254);
    expect(LoginInputSchema.parse({ email: `  ${at254.toUpperCase()} `, password: "x" }).email).toBe(at254);
    expect(LoginInputSchema.safeParse({ email: `a${at254}`, password: "x" }).success).toBe(false);
  });
});


describe("@hosting-panel/contracts — HCP-SPEC-004 root wiring", () => {
  it("exports the TLS and backup target modules from the package root", async () => {
    const root = (await import("../src/index.js")) as Record<string, unknown>;
    for (const name of [
      "certificateExpiryTier",
      "checkPemShape",
      "sanCoversHostname",
      "PEM_SHAPE_REASONS",
      "TLS_CERTIFICATE_ID_PATTERN",
      "TLS_VERSION_ID_PATTERN",
      "SiteDomainTlsDtoSchema",
      "BACKUP_TARGET_KINDS",
      "CreateBackupTargetInputSchema",
      "BackupTargetChoiceDtoSchema",
      "BackupPolicyDtoSchema",
      "SiteBackupCopyDtoSchema",
    ]) {
      expect(root[name], name).toBeDefined();
    }
  });

  const baseDomain = {
    id: "dom_1",
    hostname: "hotel.it",
    isPrimary: true,
    routed: true,
    challenge: "http-01" as const,
    dns: {
      status: "ok" as const,
      checkedAt: null,
      nextCheckAt: SAMPLE_TIMESTAMP,
      observedA: [],
      observedAaaa: [],
    },
    certificate: { status: "none" as const, problem: null, expiresAt: null, retryAt: null, trusted: false },
  };
  const acmeTls = { mode: "acme", certificateId: null, versionId: null, state: null, problem: null };

  it("requires the tls block on SiteDomainDto", () => {
    expect(SiteDomainDtoSchema.safeParse(baseDomain).success).toBe(false);
    expect(SiteDomainDtoSchema.parse({ ...baseDomain, tls: acmeTls }).tls).toEqual(acmeTls);
    const manual = {
      mode: "manual",
      certificateId: `cti_${"a".repeat(32)}`,
      versionId: `ctv_${"b".repeat(32)}`,
      state: "applying",
      problem: null,
    };
    expect(SiteDomainDtoSchema.parse({ ...baseDomain, tls: manual }).tls).toEqual(manual);
    for (const state of ["active", "failed", null]) {
      expect(SiteDomainDtoSchema.safeParse({ ...baseDomain, tls: { ...manual, state } }).success).toBe(true);
    }
    expect(SiteDomainDtoSchema.safeParse({ ...baseDomain, tls: { ...manual, mode: "pfx" } }).success).toBe(false);
    expect(SiteDomainDtoSchema.safeParse({ ...baseDomain, tls: { ...manual, state: "pending" } }).success).toBe(false);
    expect(SiteDomainDtoSchema.safeParse({ ...baseDomain, tls: { mode: "acme" } }).success).toBe(false);
    expect(
      SiteDomainsDtoSchema.safeParse({
        serverIpv4: "203.0.113.7",
        routesPending: false,
        domains: [baseDomain],
        mail: { configured: false, fromAddress: null },
      }).success,
    ).toBe(false);
  });

  it("accepts an optional tlsVersionId on the domain create input and keeps the old payloads valid", () => {
    expect(AddSiteDomainInputSchema.parse({ hostname: "hotel.it" })).toEqual({
      hostname: "hotel.it",
      includeWww: false,
    });
    const versionId = `ctv_${"0123456789abcdef".repeat(2)}`;
    expect(AddSiteDomainInputSchema.parse({ hostname: "hotel.it", includeWww: true, tlsVersionId: versionId })).toEqual({
      hostname: "hotel.it",
      includeWww: true,
      tlsVersionId: versionId,
    });
    for (const bad of ["", "ctv_xyz", `cti_${"a".repeat(32)}`, `ctv_${"A".repeat(32)}`, `ctv_${"a".repeat(33)}`]) {
      expect(AddSiteDomainInputSchema.safeParse({ hostname: "hotel.it", tlsVersionId: bad }).success, bad).toBe(false);
    }
    expect(AddSiteDomainInputSchema.safeParse({ hostname: "hotel.it", tlsVersionId: null }).success).toBe(false);
  });
});

describe("@hosting-panel/contracts — M1-B remote app stacks, per-tenant backup keys, and cross-host restore (#577)", () => {
  const S3_TARGET = {
    endpoint: "https://s3.example.test",
    region: "eu-central-1",
    bucket: "backups-bucket",
    prefix: "prod",
    accessKeyId: "AKIAEXAMPLE123456",
    secretAccessKey: "super-secret-s3-key-123456",
  };
  const LOCAL_TARGET = {
    kind: "local" as const,
    targetId: `bkt_${"a".repeat(32)}`,
  };
  const OP_ID = `op_${"0".repeat(32)}`;
  const SNAP_ID = "a".repeat(64);
  const KEY_OVERRIDE = "tenant-restic-key-0123456789abcdef";
  const KEY_SCOPE = { organizationId: "org_acme", keyVersion: 1 };

  it("exports BackupKeyOverrideSchema, BackupRepoKeyScopeSchema, and TestBackupTargetInputSchema from package root", async () => {
    const root = (await import("../src/index.js")) as Record<string, unknown>;
    for (const name of ["BackupKeyOverrideSchema", "BackupRepoKeyScopeSchema", "TestBackupTargetInputSchema"]) {
      expect(root[name], name).toBeDefined();
    }
  });

  it("blocks backupKeyOverride and backup_key_override in forbidden DTO keys, plaintext secrets, and redaction", () => {
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("backupKeyOverride");
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("backup_key_override");

    const payload = {
      backupKeyOverride: KEY_OVERRIDE,
      nested: {
        backup_key_override: KEY_OVERRIDE,
        BACKUPKEYOVERRIDE: KEY_OVERRIDE,
        safeField: "ok",
      },
    };

    expect(findForbiddenPublicDtoKeys(payload)).toEqual([
      "backupKeyOverride",
      "nested.backup_key_override",
      "nested.BACKUPKEYOVERRIDE",
    ]);
    expect(findPlaintextSecretKeys(payload)).toEqual([
      "backupKeyOverride",
      "nested.backup_key_override",
      "nested.BACKUPKEYOVERRIDE",
    ]);
    expect(findPlaintextSecretKeys({ backupKeyOverride: "", backup_key_override: null })).toEqual([]);

    const redacted = redactSensitiveValue(payload);
    expect(redacted).toEqual({
      backupKeyOverride: "[REDACTED]",
      nested: {
        backup_key_override: "[REDACTED]",
        BACKUPKEYOVERRIDE: "[REDACTED]",
        safeField: "ok",
      },
    });
    expect(JSON.stringify(redacted)).not.toContain(KEY_OVERRIDE);
  });

  it("validates BackupKeyOverrideSchema without echoing key bytes in Zod errors", () => {
    expect(BackupKeyOverrideSchema.parse(`  ${"k".repeat(16)}  `)).toBe("k".repeat(16));
    expect(BackupKeyOverrideSchema.parse("x".repeat(4096))).toBe("x".repeat(4096));

    const secretMarker = "SENSITIVE_KEY_123";
    const invalidInputs = [
      "too-short-15chr",
      "   short   ",
      "z".repeat(4097),
      `${secretMarker}\u0000tail`,
      `${secretMarker}\u001ftail`,
      `${secretMarker}\ntail`,
      `${secretMarker}\rtail`,
      `${secretMarker}\ttail`,
      `${secretMarker}\u007ftail`,
    ];
    for (const bad of invalidInputs) {
      const res = BackupKeyOverrideSchema.safeParse(bad);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.issues[0]?.message).toBe("Invalid backup key override");
        expect(JSON.stringify(res.error.issues)).not.toContain(secretMarker);
      }
    }
  });

  it("validates BackupRepoKeyScopeSchema strictly", () => {
    expect(BackupRepoKeyScopeSchema.parse({ organizationId: "org_acme-1", keyVersion: 1 })).toEqual({
      organizationId: "org_acme-1",
      keyVersion: 1,
    });
    expect(BackupRepoKeyScopeSchema.parse({ organizationId: "a".repeat(64), keyVersion: 1_000_000 })).toEqual({
      organizationId: "a".repeat(64),
      keyVersion: 1_000_000,
    });

    for (const bad of [
      { organizationId: "", keyVersion: 1 },
      { organizationId: "-leading-dash", keyVersion: 1 },
      { organizationId: "../escape", keyVersion: 1 },
      { organizationId: "a".repeat(65), keyVersion: 1 },
      { organizationId: "org_acme", keyVersion: 0 },
      { organizationId: "org_acme", keyVersion: -1 },
      { organizationId: "org_acme", keyVersion: 1.5 },
      { organizationId: "org_acme", keyVersion: 1_000_001 },
      { organizationId: "org_acme", keyVersion: 1, extra: true },
    ]) {
      expect(BackupRepoKeyScopeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("supports probeOnly and backupKeyOverride on backup IPC test action while rejecting repoKeyScope and local probeOnly", () => {
    expect(BackupsIpcRequestSchema.safeParse({ action: "test", target: S3_TARGET }).success).toBe(true);
    expect(BackupsIpcRequestSchema.safeParse({ action: "test", target: LOCAL_TARGET }).success).toBe(true);
    expect(BackupsIpcRequestSchema.safeParse({ action: "test", target: S3_TARGET, probeOnly: true }).success).toBe(true);
    expect(
      BackupsIpcRequestSchema.safeParse({
        action: "test",
        target: S3_TARGET,
        probeOnly: true,
        backupKeyOverride: KEY_OVERRIDE,
      }).success,
    ).toBe(true);
    expect(
      BackupsIpcRequestSchema.safeParse({
        action: "test",
        target: S3_TARGET,
        backupKeyOverride: KEY_OVERRIDE,
      }).success,
    ).toBe(true);
    expect(BackupsIpcRequestSchema.safeParse({ action: "test", target: S3_TARGET, probeOnly: false }).success).toBe(
      false,
    );
    expect(
      BackupsIpcRequestSchema.safeParse({
        action: "test",
        target: S3_TARGET,
        backupKeyOverride: KEY_OVERRIDE,
        repoKeyScope: KEY_SCOPE,
      }).success,
    ).toBe(false);

    for (const localProbeReq of [
      { action: "test", target: LOCAL_TARGET, probeOnly: true },
      { action: "test", target: LOCAL_TARGET, probeOnly: true, backupKeyOverride: KEY_OVERRIDE },
    ]) {
      const parsed = BackupsIpcRequestSchema.safeParse(localProbeReq);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toContainEqual(
          expect.objectContaining({
            code: "custom",
            path: ["probeOnly"],
            message: "Probe-only backup tests are only supported for S3 targets",
          }),
        );
      }
    }
  });

  it("supports backupKeyOverride and repoKeyScope on repo-backed backup IPC actions and enforces repoKeyScope requires backupKeyOverride", () => {
    const repoBackedBaseRequests: Record<string, Record<string, unknown>> = {
      start: {
        action: "start",
        jobId: OP_ID,
        siteId: "site_1",
        serviceInstanceId: "svc_1",
        target: S3_TARGET,
      },
      forget: {
        action: "forget",
        jobId: OP_ID,
        siteId: "site_1",
        target: S3_TARGET,
        snapshotIds: [SNAP_ID],
      },
      restore: {
        action: "restore",
        jobId: OP_ID,
        siteId: "site_1",
        serviceInstanceId: "svc_1",
        target: S3_TARGET,
        snapshotId: SNAP_ID,
      },
      archive: {
        action: "archive",
        jobId: OP_ID,
        siteId: "site_1",
        target: S3_TARGET,
        snapshotId: SNAP_ID,
      },
      stackStart: {
        action: "stackStart",
        jobId: OP_ID,
        stackId: "ast_demo_1",
        organizationId: "org_acme",
        volumeKeys: ["data"],
        target: S3_TARGET,
      },
      stackRestore: {
        action: "stackRestore",
        jobId: `${OP_ID}-apply`,
        stackId: "ast_demo_1",
        organizationId: "org_acme",
        volumeKeys: ["data"],
        target: S3_TARGET,
        snapshotId: SNAP_ID,
      },
      stackArchive: {
        action: "stackArchive",
        jobId: OP_ID,
        stackId: "ast_demo_1",
        target: S3_TARGET,
        snapshotId: SNAP_ID,
      },
      stackForget: {
        action: "stackForget",
        jobId: OP_ID,
        stackId: "ast_demo_1",
        target: S3_TARGET,
        snapshotIds: [SNAP_ID],
      },
    };

    for (const [action, base] of Object.entries(repoBackedBaseRequests)) {
      expect(BackupsIpcRequestSchema.safeParse(base).success, `${action} bare`).toBe(true);
      expect(
        BackupsIpcRequestSchema.safeParse({ ...base, backupKeyOverride: KEY_OVERRIDE }).success,
        `${action} key only`,
      ).toBe(true);
      expect(
        BackupsIpcRequestSchema.safeParse({
          ...base,
          backupKeyOverride: KEY_OVERRIDE,
          repoKeyScope: KEY_SCOPE,
        }).success,
        `${action} key + scope`,
      ).toBe(true);

      const missingKey = BackupsIpcRequestSchema.safeParse({ ...base, repoKeyScope: KEY_SCOPE });
      expect(missingKey.success, `${action} scope without key`).toBe(false);
      if (!missingKey.success) {
        expect(missingKey.error.issues.some((issue) => issue.path.join(".") === "backupKeyOverride")).toBe(true);
      }
    }

    // stackRestore.fallback must also accept backupKeyOverride/repoKeyScope and require fallback.backupKeyOverride when fallback.repoKeyScope is set.
    const stackRestoreBase = repoBackedBaseRequests.stackRestore!;
    expect(
      BackupsIpcRequestSchema.safeParse({
        ...stackRestoreBase,
        backupKeyOverride: KEY_OVERRIDE,
        repoKeyScope: KEY_SCOPE,
        fallback: {
          snapshotId: SNAP_ID,
          target: LOCAL_TARGET,
          backupKeyOverride: KEY_OVERRIDE,
          repoKeyScope: { organizationId: "org_acme", keyVersion: 2 },
        },
      }).success,
    ).toBe(true);

    expect(
      BackupsIpcRequestSchema.safeParse({
        ...stackRestoreBase,
        fallback: {
          snapshotId: SNAP_ID,
          target: LOCAL_TARGET,
          backupKeyOverride: KEY_OVERRIDE,
        },
      }).success,
    ).toBe(true);

    const fallbackMissingKey = BackupsIpcRequestSchema.safeParse({
      ...stackRestoreBase,
      backupKeyOverride: KEY_OVERRIDE,
      repoKeyScope: KEY_SCOPE,
      fallback: {
        snapshotId: SNAP_ID,
        target: LOCAL_TARGET,
        repoKeyScope: { organizationId: "org_acme", keyVersion: 2 },
      },
    });
    expect(fallbackMissingKey.success).toBe(false);
    if (!fallbackMissingKey.success) {
      expect(
        fallbackMissingKey.error.issues.some((issue) => issue.path.join(".") === "fallback.backupKeyOverride"),
      ).toBe(true);
    }

    // Non-keyed actions must strictly reject backupKeyOverride and repoKeyScope.
    const nonKeyedRequests: Record<string, Record<string, unknown>> = {
      status: { action: "status", jobId: OP_ID },
      settle: { action: "settle", jobId: OP_ID },
      readArchive: { action: "readArchive", jobId: OP_ID, offset: 0, length: 64 },
      discardArchive: { action: "discardArchive", jobId: OP_ID },
      siteState: { action: "siteState", siteId: "site_1", serviceInstanceId: "svc_1" },
      siteIdle: { action: "siteIdle", siteId: "site_1" },
      localInit: { action: "localInit", target: LOCAL_TARGET },
      panelStart: {
        action: "panelStart",
        jobId: OP_ID,
        target: S3_TARGET,
        masterKey: "b".repeat(64),
        retentionDays: 14,
      },
    };

    for (const [action, base] of Object.entries(nonKeyedRequests)) {
      expect(BackupsIpcRequestSchema.safeParse(base).success, `${action} bare`).toBe(true);
      expect(
        BackupsIpcRequestSchema.safeParse({ ...base, backupKeyOverride: KEY_OVERRIDE }).success,
        `${action} rejects backupKeyOverride`,
      ).toBe(false);
      expect(
        BackupsIpcRequestSchema.safeParse({
          ...base,
          backupKeyOverride: KEY_OVERRIDE,
          repoKeyScope: KEY_SCOPE,
        }).success,
        `${action} rejects repoKeyScope`,
      ).toBe(false);
    }
  });

  it("validates AdminRestoreBackupInputSchema.targetHostId and TestBackupTargetInputSchema", () => {
    expect(AdminRestoreBackupInputSchema.parse({ confirmName: "Shop" })).toEqual({ confirmName: "Shop" });
    expect(
      AdminRestoreBackupInputSchema.parse({ confirmName: "Shop", targetHostId: "hst_worker_2" }),
    ).toEqual({ confirmName: "Shop", targetHostId: "hst_worker_2" });
    for (const bad of ["", "h".repeat(129), null]) {
      expect(AdminRestoreBackupInputSchema.safeParse({ confirmName: "Shop", targetHostId: bad }).success).toBe(false);
    }
    expect(AdminRestoreBackupInputSchema.safeParse({ confirmName: "Shop", hostId: "hst_worker_2" }).success).toBe(false);

    expect(TestBackupTargetInputSchema.parse({})).toEqual({});
    expect(TestBackupTargetInputSchema.parse({ hostId: "hst_worker_2" })).toEqual({ hostId: "hst_worker_2" });
    for (const bad of ["", "h".repeat(129), null]) {
      expect(TestBackupTargetInputSchema.safeParse({ hostId: bad }).success).toBe(false);
    }
    expect(TestBackupTargetInputSchema.safeParse({ hostId: "hst_worker_2", extra: true }).success).toBe(false);
  });

  it("validates mutually exclusive hostId/nodePoolId placement and preserves .shape on CreateAppStackInputSchema and AdminCreateAppStackInputSchema", () => {
    const baseStackInput = {
      templateVersionId: "atv_demo_1",
      name: "My notes",
      deploy: true,
    };

    const customerDefault = CreateAppStackInputSchema.parse(baseStackInput);
    expect(customerDefault.hostId).toBeUndefined();
    expect(customerDefault.nodePoolId).toBeUndefined();

    const customerHost = CreateAppStackInputSchema.parse({ ...baseStackInput, hostId: "hst_worker_1" });
    expect(customerHost.hostId).toBe("hst_worker_1");
    expect(customerHost.nodePoolId).toBeUndefined();

    const customerPool = CreateAppStackInputSchema.parse({ ...baseStackInput, nodePoolId: "pool_eu_1" });
    expect(customerPool.hostId).toBeUndefined();
    expect(customerPool.nodePoolId).toBe("pool_eu_1");

    const adminHost = AdminCreateAppStackInputSchema.parse({
      ...baseStackInput,
      ownerOrganizationId: "org_acme",
      hostId: "hst_worker_1",
    });
    expect(adminHost.hostId).toBe("hst_worker_1");
    expect(adminHost.nodePoolId).toBeUndefined();

    const adminPool = AdminCreateAppStackInputSchema.parse({
      ...baseStackInput,
      ownerOrganizationId: "org_acme",
      nodePoolId: "pool_eu_1",
    });
    expect(adminPool.hostId).toBeUndefined();
    expect(adminPool.nodePoolId).toBe("pool_eu_1");

    for (const result of [
      CreateAppStackInputSchema.safeParse({
        ...baseStackInput,
        hostId: "hst_worker_1",
        nodePoolId: "pool_eu_1",
      }),
      AdminCreateAppStackInputSchema.safeParse({
        ...baseStackInput,
        ownerOrganizationId: "org_acme",
        hostId: "hst_worker_1",
        nodePoolId: "pool_eu_1",
      }),
    ]) {
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues).toHaveLength(1);
      const issue = result.error.issues[0];
      expect(issue?.code).toBe("custom");
      expect(issue?.path).toEqual(["hostId"]);
      expect(issue?.message).toBe("Choose either a specific server or a node pool, not both.");
      expect((issue as { readonly params?: { readonly reason?: unknown } }).params?.reason).toBe("placement_conflict");
    }

    for (const bad of ["", "x".repeat(129), null]) {
      expect(CreateAppStackInputSchema.safeParse({ ...baseStackInput, hostId: bad }).success).toBe(false);
      expect(CreateAppStackInputSchema.safeParse({ ...baseStackInput, nodePoolId: bad }).success).toBe(false);
      expect(
        AdminCreateAppStackInputSchema.safeParse({ ...baseStackInput, ownerOrganizationId: "org_acme", hostId: bad })
          .success,
      ).toBe(false);
    }

    // Strictness rejects unknown keys on both schemas.
    expect(CreateAppStackInputSchema.safeParse({ ...baseStackInput, extra: 1 }).success).toBe(false);
    expect(
      AdminCreateAppStackInputSchema.safeParse({ ...baseStackInput, ownerOrganizationId: "org_acme", extra: 1 })
        .success,
    ).toBe(false);

    // .shape field access remains intact after superRefine.
    expect(CreateAppStackInputSchema.shape.name.safeParse("My notes").success).toBe(true);
    expect(CreateAppStackInputSchema.shape.hostId.safeParse("hst_worker_1").success).toBe(true);
    expect(CreateAppStackInputSchema.shape.nodePoolId.safeParse("pool_eu_1").success).toBe(true);
    expect(AdminCreateAppStackInputSchema.shape.ownerOrganizationId.safeParse("org_acme").success).toBe(true);
    expect(AdminCreateAppStackInputSchema.shape.hostId.safeParse("hst_worker_1").success).toBe(true);
    expect(AdminCreateAppStackInputSchema.shape.nodePoolId.safeParse("pool_eu_1").success).toBe(true);
  });

  it("exposes optional infrastructure placement metadata on AdminAppStacksDto and AdminAppStackDto only, never on tenant AppStackSummaryDto or AppStackDetailDto host fields", () => {
    const placement = {
      hostId: "hst_worker_1",
      hostHostname: "worker-01.example.test",
      nodePoolId: "pool_eu_1",
      faultDomainName: "eu-central-1a",
    };
    const nullablePlacement = {
      hostId: "hst_worker_1",
      hostHostname: "worker-01.example.test",
      nodePoolId: null,
      faultDomainName: null,
    };

    const legacyAdminRow = {
      id: "ast_demo",
      name: "My notes",
      organizationName: "Acme",
      templateId: "atpl_demo",
      templateName: "Notes",
      versionNumber: 1,
      status: "running" as const,
      primaryHostname: "notes.example.test",
      olderSettings: false,
    };
    const legacyAdminDetail = {
      ...legacyAdminRow,
      organizationId: "org_acme",
      components: [{ key: "app", health: "healthy" as const, profile: "standard" as const }],
      volumes: [{ key: "data" }],
    };

    // Legacy payloads without placement fields remain valid and omit those keys.
    const parsedLegacyList = AdminAppStacksDtoSchema.parse({ stacks: [legacyAdminRow], truncated: false });
    const parsedLegacyDetail = AdminAppStackDtoSchema.parse(legacyAdminDetail);
    for (const key of ["hostId", "hostHostname", "nodePoolId", "faultDomainName"] as const) {
      expect(parsedLegacyList.stacks[0]).not.toHaveProperty(key);
      expect(parsedLegacyDetail).not.toHaveProperty(key);
    }

    // Admin DTOs accept populated and nullable placement metadata cleanly.
    const listWithPlacement = AdminAppStacksDtoSchema.parse({
      stacks: [{ ...legacyAdminRow, ...placement }, { ...legacyAdminRow, ...nullablePlacement }],
      truncated: false,
    });
    expect(listWithPlacement.stacks[0]).toMatchObject(placement);
    expect(listWithPlacement.stacks[1]).toMatchObject(nullablePlacement);
    expect(findForbiddenPublicDtoKeys(listWithPlacement)).toEqual([]);

    const detailWithPlacement = AdminAppStackDtoSchema.parse({ ...legacyAdminDetail, ...placement });
    expect(detailWithPlacement).toMatchObject(placement);
    expect(findForbiddenPublicDtoKeys(detailWithPlacement)).toEqual([]);

    const detailWithNulls = AdminAppStackDtoSchema.parse({ ...legacyAdminDetail, ...nullablePlacement });
    expect(detailWithNulls.nodePoolId).toBeNull();
    expect(detailWithNulls.faultDomainName).toBeNull();

    // Invalid placement metadata is rejected on both admin schemas.
    for (const badPatch of [
      { hostId: "" },
      { hostId: null },
      { hostId: "h".repeat(129) },
      { hostHostname: "" },
      { hostHostname: null },
      { nodePoolId: "" },
      { nodePoolId: "p".repeat(129) },
      { faultDomainName: "" },
    ]) {
      expect(
        AdminAppStacksDtoSchema.safeParse({ stacks: [{ ...legacyAdminRow, ...badPatch }], truncated: false }).success,
        `list ${JSON.stringify(badPatch)}`,
      ).toBe(false);
      expect(
        AdminAppStackDtoSchema.safeParse({ ...legacyAdminDetail, ...badPatch }).success,
        `detail ${JSON.stringify(badPatch)}`,
      ).toBe(false);
    }

    // Tenant-facing AppStackSummaryDto must stay free of all infrastructure placement fields.
    const summary = {
      id: "ast_demo",
      name: "My notes",
      status: "running" as const,
      templateId: "atpl_demo",
      templateName: "Notes",
      templateVersionNumber: 1,
      installed: { revisionNumber: 1, templateVersionNumber: 1 },
      componentCount: 1,
      unhealthyCount: 0,
      primaryHostname: "notes.example.test",
      updatedAt: SAMPLE_TIMESTAMP,
    };
    for (const key of ["hostId", "hostHostname", "nodePoolId", "faultDomainName"] as const) {
      expect(Object.keys(AppStackSummaryDtoSchema.shape)).not.toContain(key);
    }
    const parsedSummary = AppStackSummaryDtoSchema.parse({ ...summary, ...placement });
    for (const key of ["hostId", "hostHostname", "nodePoolId", "faultDomainName"] as const) {
      expect(parsedSummary).not.toHaveProperty(key);
    }
    expect(AppStackSummaryDtoSchema.strict().safeParse({ ...summary, ...placement }).success).toBe(false);

    // Tenant-facing AppStackDetailDto must never expose host infrastructure fields.
    for (const key of ["hostId", "hostHostname", "faultDomainName"] as const) {
      expect(Object.keys(AppStackDetailDtoSchema.shape)).not.toContain(key);
    }
  });
});
