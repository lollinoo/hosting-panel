import { describe, expect, it } from "vitest";
import {
  DeployServiceIpcRequestSchema,
  ExecutorHealthResponseSchema,
  FENCING_LEASE_STATUSES,
  FencingLeaseListIpcResultSchema,
  FencingLeaseRecordIpcDtoSchema,
  FencingLeaseRegisterIpcRequestSchema,
  FencingLeaseReleaseIpcResultSchema,
  FencingLeaseRenewIpcRequestSchema,
  FencingLeaseRenewIpcResultSchema,
  ObservedServiceStateWireSchema,
  Phase1DisabledDockerExecutor,
  SELF_FENCING_REASONS,
  ServiceInstanceActionIpcRequestSchema,
  createApprovedServiceSpec,
  type BackupsRequest,
  type DockerExecutorPort,
  type SiteDatabasesRequest,
} from "../src/index.js";

describe("@hosting-panel/executor-contracts — ApprovedServiceSpec Factory (AC-F1-04 & AC-F2-03)", () => {
  it("creates compliant immutable ApprovedServiceSpec with Phase 2 extensions", () => {
    const spec = createApprovedServiceSpec({
      serviceInstanceId: "svc-1",
      siteId: "site-1",
      organizationId: "org-1",
      image: "wordpress:6.4-php8.3",
      containerName: "wp-app-01",
      env: { WP_DEBUG: "false" },
      portBindings: [{ containerPort: 80, hostPort: 8080 }],
      resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
      revisionNumber: 2,
      specHash: "a".repeat(64),
      domains: ["negozio.acme.it"],
      exposeHttp: true,
      internalPort: 80,
      pidsLimit: 256,
      volumeMounts: [
        { volumeSuffix: "wp_content", containerPath: "/var/www/html", readOnly: false },
      ],
      resolvedSecrets: {
        WORDPRESS_DB_PASSWORD: "decrypted-ephemeral-secret",
      },
    });

    expect(spec.__brand).toBe("ApprovedServiceSpec");
    expect(spec.image).toBe("wordpress:6.4-php8.3");
    expect(spec.revisionNumber).toBe(2);
    expect(spec.pidsLimit).toBe(256);
    expect(spec.volumeMounts).toEqual([
      { volumeSuffix: "wp_content", containerPath: "/var/www/html", readOnly: false },
    ]);
    expect(spec.resolvedSecrets).toEqual({
      WORDPRESS_DB_PASSWORD: "decrypted-ephemeral-secret",
    });
    expect(Object.isFrozen(spec)).toBe(true);
    expect(Object.isFrozen(spec.volumeMounts!)).toBe(true);
    expect(Object.isFrozen(spec.resolvedSecrets!)).toBe(true);
  });

  it("strictly throws if unsafe Docker fields are present (AC-F1-04)", () => {
    expect(() =>
      createApprovedServiceSpec({
        serviceInstanceId: "svc-1",
        siteId: "site-1",
        organizationId: "org-1",
        image: "wordpress:6.4",
        containerName: "wp-app",
        rawConfig: {
          privileged: true,
        },
      }),
    ).toThrow(/unsafe Docker attributes detected/);

    expect(() =>
      createApprovedServiceSpec({
        serviceInstanceId: "svc-1",
        siteId: "site-1",
        organizationId: "org-1",
        image: "wordpress:6.4",
        containerName: "wp-app",
        rawConfig: {
          binds: ["/var/run/docker.sock:/var/run/docker.sock"],
        },
      }),
    ).toThrow(/unsafe Docker attributes detected/);
  });

  it("strictly throws if plaintext secrets are present in rawConfig or env even when resolvedSecrets is supported (F1-012)", () => {
    expect(() =>
      createApprovedServiceSpec({
        serviceInstanceId: "svc-1",
        siteId: "site-1",
        organizationId: "org-1",
        image: "mariadb:11",
        containerName: "db-app",
        rawConfig: {
          password: "my-plain-password",
        },
      }),
    ).toThrow(/plaintext secrets detected/);

    expect(() =>
      createApprovedServiceSpec({
        serviceInstanceId: "svc-1",
        siteId: "site-1",
        organizationId: "org-1",
        image: "mariadb:11",
        containerName: "db-app",
        env: {
          password: "my-plain-password",
        },
      }),
    ).toThrow(/plaintext secrets detected/);
  });

  it("rejects forbidden container mount paths, path traversal, invalid volumeSuffix, and out-of-range pidsLimit with HOST_POLICY_DENIED (AC-F2-03)", () => {
    const forbiddenPaths = [
      "/",
      "///",
      "/etc",
      "/etc/passwd",
      "/var/run",
      "/var/run/docker.sock",
      "/proc",
      "/proc/1/environ",
      "/sys",
      "/root",
      "/root/.ssh",
      "/boot",
      "/dev",
      "/dev/mem",
      "/var/www/../etc/shadow",
      "relative/path",
    ];

    for (const containerPath of forbiddenPaths) {
      expect(() =>
        createApprovedServiceSpec({
          serviceInstanceId: "svc-1",
          siteId: "site-1",
          organizationId: "org-1",
          image: "nginx:1.27-alpine",
          containerName: "web-01",
          volumeMounts: [{ volumeSuffix: "data", containerPath }],
        }),
      ).toThrowError(
        expect.objectContaining({
          code: "HOST_POLICY_DENIED",
        }),
      );
    }

    // Invalid volumeSuffix
    expect(() =>
      createApprovedServiceSpec({
        serviceInstanceId: "svc-1",
        siteId: "site-1",
        organizationId: "org-1",
        image: "nginx:1.27-alpine",
        containerName: "web-01",
        volumeMounts: [{ volumeSuffix: "../escape", containerPath: "/data" }],
      }),
    ).toThrowError(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));

    // Out-of-range pidsLimit
    for (const badPids of [0, 15, 4097, -1]) {
      expect(() =>
        createApprovedServiceSpec({
          serviceInstanceId: "svc-1",
          siteId: "site-1",
          organizationId: "org-1",
          image: "nginx:1.27-alpine",
          containerName: "web-01",
          pidsLimit: badPids,
        }),
      ).toThrowError(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));
    }

    // Invalid resolvedSecrets env key
    expect(() =>
      createApprovedServiceSpec({
        serviceInstanceId: "svc-1",
        siteId: "site-1",
        organizationId: "org-1",
        image: "nginx:1.27-alpine",
        containerName: "web-01",
        resolvedSecrets: { "../BAD_KEY": "secret" },
      }),
    ).toThrowError(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));
  });

  it("validates IPC Zod schemas for Docker Executor", () => {
    const parsedDeploy = DeployServiceIpcRequestSchema.parse({
      operationId: "op_01",
      spec: {
        serviceInstanceId: "svc_01",
        siteId: "site_01",
        organizationId: "org_01",
        image: "wordpress:6.4-php8.3",
        containerName: "hp_svc_01",
        pidsLimit: 256,
        volumeMounts: [{ volumeSuffix: "wp_data", containerPath: "/var/www/html" }],
        resolvedSecrets: { WORDPRESS_DB_PASSWORD: "secret" },
      },
    });
    expect(parsedDeploy.spec.pidsLimit).toBe(256);

    // Unsafe mount rejected at Zod wire boundary too
    expect(
      DeployServiceIpcRequestSchema.safeParse({
        spec: {
          serviceInstanceId: "svc_01",
          siteId: "site_01",
          organizationId: "org_01",
          image: "wordpress:6.4",
          containerName: "hp_svc_01",
          volumeMounts: [{ volumeSuffix: "sock", containerPath: "/var/run/docker.sock" }],
        },
      }).success,
    ).toBe(false);

    expect(
      ServiceInstanceActionIpcRequestSchema.parse({
        operationId: "op_02",
        serviceInstanceId: "svc_01",
        action: "restart",
      }).action,
    ).toBe("restart");

    expect(
      ObservedServiceStateWireSchema.parse({
        serviceInstanceId: "svc_01",
        observedStatus: "running",
        observedRevisionHash: "b".repeat(64),
        outOfBandModified: false,
        observedAt: "2026-11-07T12:00:00.000Z",
        restartCount: 0,
      }).restartCount,
    ).toBe(0);

    expect(
      ExecutorHealthResponseSchema.parse({
        component: "docker_executor",
        status: "online",
        version: "0.2.0",
        runtimeBackend: "local-simulator",
        dockerEngineReachable: true,
        checkedAt: "2026-11-07T12:00:00.000Z",
      }).status,
    ).toBe("online");
  });
});

describe("@hosting-panel/executor-contracts — observed state `changing` (#331)", () => {
  const answer = {
    serviceInstanceId: "svc_01",
    observedStatus: "running",
    observedRevisionHash: "b".repeat(64),
    observedAt: "2026-11-07T12:00:00.000Z",
    restartCount: 0,
  };

  it("carries whether a call of the executor is changing the service", () => {
    expect(ObservedServiceStateWireSchema.parse({ ...answer, changing: true }).changing).toBe(true);
    expect(ObservedServiceStateWireSchema.parse({ ...answer, changing: false }).changing).toBe(false);
  });

  it("still parses the answer of an older executor, which does not send it", () => {
    expect(ObservedServiceStateWireSchema.parse(answer).changing).toBeUndefined();
  });

  it("refuses a value that is not a boolean", () => {
    expect(ObservedServiceStateWireSchema.safeParse({ ...answer, changing: "yes" }).success).toBe(false);
  });

  it("carries the answer for a service with no container whose deploy still runs: missing, no revision hash, changing", () => {
    const parsed = ObservedServiceStateWireSchema.safeParse({
      serviceInstanceId: "svc_01",
      observedStatus: "missing",
      observedRevisionHash: null,
      outOfBandModified: false,
      observedAt: "2026-11-07T12:00:00.000Z",
      restartCount: 0,
      changing: true,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ observedStatus: "missing", observedRevisionHash: null, changing: true });
  });
});

describe("@hosting-panel/executor-contracts — Phase1DisabledDockerExecutor", () => {
  it("enforces Phase 1 disabled runtime (NOT_SUPPORTED)", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    expect(executor.isRuntimeAvailable).toBe(false);

    const spec = createApprovedServiceSpec({
      serviceInstanceId: "svc-1",
      siteId: "site-1",
      organizationId: "org-1",
      image: "wordpress:6.4",
      containerName: "wp-app",
    });

    await expect(executor.deployService(spec)).rejects.toThrow(/disabled in Phase 1/);
    await expect(executor.restartService("svc-1")).rejects.toThrow(/disabled in Phase 1/);
    await expect(executor.stopService("svc-1")).rejects.toThrow(/disabled in Phase 1/);
    await expect(executor.deleteService("svc-1")).rejects.toThrow(/disabled in Phase 1/);

    const observed = await executor.getObservedState("svc-1");
    expect(observed).toBeNull();
  });
});

describe("Phase1DisabledDockerExecutor site capabilities", () => {
  it("phase1 executor refuses site jobs, purge and logs with NOT_SUPPORTED", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    const job = { jobId: "job_1", kind: "db.drop" as const, siteId: "s", organizationId: "o", params: {} };
    await expect(executor.runSiteJob(job)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(executor.purgeSite("s")).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(executor.getServiceLogs("svc", 10)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
  });

  it("phase1 executor refuses the panel container calls with NOT_SUPPORTED", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    await expect(executor.getPanelContainers()).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(executor.getPanelContainerLogs({ component: "sftp", tail: 10 })).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
    });
  });

  it("phase1 executor refuses the terminal and panel restart calls with NOT_SUPPORTED", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    const sessionId = `term_${"0".repeat(32)}`;
    const calls = [
      executor.openTerminal({ sessionId, siteId: "s", serviceInstanceId: "svc", promptName: "shop" }),
      executor.writeTerminal({ sessionId, input: "id\n" }),
      executor.readTerminal({ sessionId, cursor: 0 }),
      executor.closeTerminal({ sessionId }),
      executor.listTerminals(),
      executor.restartPanelContainer({ component: "sftp" }),
      executor.applyPanelContainerPin("phpmyadmin"),
    ];
    for (const call of calls) await expect(call).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
  });

  it("phase1 executor refuses routes and certificates with NOT_SUPPORTED", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    await expect(
      executor.applySiteRoutes({
        siteId: "s",
        serviceInstanceId: "svc",
        containerName: "c",
        internalPort: 80,
        hosts: [],
      }),
    ).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(
      executor.getCertificateStatus({ failuresSince: "2026-11-09T00:00:00Z" }),
    ).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
  });
});

describe("Phase1DisabledDockerExecutor mail", () => {
  it("phase1 executor refuses mail calls with NOT_SUPPORTED", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    await expect(executor.applyMailRelay(null)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(executor.getMailRelayStatus({ since: "2026-11-09T00:00:00Z" })).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
    });
    await expect(executor.sendTestMail({ to: "a@b.it", from: "c@d.it" })).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
    });
    await expect(
      executor.sendPanelMail({
        kind: "password_reset",
        to: "customer@example.test",
        from: "panel@example.test",
        locale: "en",
        link: "https://panel.example.test/reset-password#sentinel",
      }),
    ).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
  });
});

describe("Phase1DisabledDockerExecutor DNS provider", () => {
  it("applyDnsProvider is refused with NOT_SUPPORTED on the disabled executor", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    await expect(executor.applyDnsProvider(null)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
  });
});

describe("Phase1DisabledDockerExecutor siteDatabases", () => {
  it("returns {} for dropAll and refuses every other operation with NOT_SUPPORTED", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    const siteId = "site_1";
    const db = "wp_0123456789ab_shop";
    const user = "wp_0123456789ab_app";
    const passwordHash = "*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19";

    await expect(executor.siteDatabases({ siteId, op: "dropAll" })).resolves.toEqual({});

    const refusedOps: SiteDatabasesRequest[] = [
      { siteId, op: "list" },
      { siteId, op: "createDatabase", database: db },
      { siteId, op: "deleteDatabase", database: db },
      { siteId, op: "createUser", user, passwordHash },
      { siteId, op: "setUserPassword", user, passwordHash },
      { siteId, op: "deleteUser", user },
      { siteId, op: "grant", user, database: db },
      { siteId, op: "revoke", user, database: db },
      { siteId, op: "phpMyAdminSignOn", passwordHash },
    ];

    for (const req of refusedOps) {
      await expect(executor.siteDatabases(req)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    }
  });

  it("refuses backups calls across all four actions", async () => {
    const executor = new Phase1DisabledDockerExecutor();
    const jobId = `op_${"a".repeat(32)}`;
    const snapshotId = "b".repeat(64);
    const target = {
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "panel-backups",
      prefix: "sites",
      accessKeyId: "AKIAEXAMPLE123",
      secretAccessKey: "super-secret-value-123",
    };
    const requests: BackupsRequest[] = [
      { action: "test", target },
      { action: "start", siteId: "site_1", serviceInstanceId: "svc_1", jobId, target },
      { action: "status", jobId },
      {
        action: "forget",
        siteId: "site_1",
        jobId: `${jobId}-forget`,
        snapshotIds: [snapshotId],
        target,
      },
    ];

    for (const req of requests) {
      await expect(executor.backups(req)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    }
  });
});

describe("fencing lease IPC schemas and optional DockerExecutorPort methods", () => {
  it("validates register, renew, record, release, and list schemas with self-fencing bounds", async () => {
    expect(FENCING_LEASE_STATUSES).toEqual(["active", "fencing", "fenced"]);
    expect(SELF_FENCING_REASONS).toEqual(["lease_expired", "superseded_epoch"]);

    const registerReq = FencingLeaseRegisterIpcRequestSchema.parse({
      workloadId: "site_1",
      replicaId: "rep_1",
      containerNames: ["hp_site_1_web"],
      fencingEpoch: 2,
      leaseTtlMs: 30_000,
    });
    expect(registerReq.fencingEpoch).toBe(2);

    // Reject out-of-bounds TTL, epoch, container names, and control chars
    expect(
      FencingLeaseRegisterIpcRequestSchema.safeParse({ ...registerReq, leaseTtlMs: 999 }).success,
    ).toBe(false);
    expect(
      FencingLeaseRegisterIpcRequestSchema.safeParse({ ...registerReq, leaseTtlMs: 300_001 }).success,
    ).toBe(false);
    expect(
      FencingLeaseRegisterIpcRequestSchema.safeParse({ ...registerReq, fencingEpoch: 0 }).success,
    ).toBe(false);
    expect(
      FencingLeaseRegisterIpcRequestSchema.safeParse({ ...registerReq, containerNames: [] }).success,
    ).toBe(false);
    expect(
      FencingLeaseRegisterIpcRequestSchema.safeParse({
        ...registerReq,
        containerNames: Array.from({ length: 33 }, (_, i) => `c_${String(i)}`),
      }).success,
    ).toBe(false);
    expect(
      FencingLeaseRegisterIpcRequestSchema.safeParse({
        ...registerReq,
        workloadId: "bad\nid",
      }).success,
    ).toBe(false);

    const renewReq = FencingLeaseRenewIpcRequestSchema.parse({
      workloadId: "site_1",
      fencingEpoch: 2,
      leaseTtlMs: 15_000,
    });
    const record = FencingLeaseRecordIpcDtoSchema.parse({
      workloadId: registerReq.workloadId,
      replicaId: registerReq.replicaId,
      containerNames: registerReq.containerNames,
      fencingEpoch: registerReq.fencingEpoch,
      leaseExpiresAtMs: 1_700_000_030_000,
      status: "active",
    });
    const renewed = FencingLeaseRenewIpcResultSchema.parse({
      fenced: false,
      leaseExpiresAtMs: 1_700_000_045_000,
    });
    const fenced = FencingLeaseRenewIpcResultSchema.parse({
      fenced: true,
      reason: "superseded_epoch",
    });
    expect(renewed.fenced).toBe(false);
    expect(fenced.fenced).toBe(true);
    expect(FencingLeaseReleaseIpcResultSchema.parse({ released: true })).toEqual({
      released: true,
    });
    expect(FencingLeaseListIpcResultSchema.parse({ leases: [record] })).toEqual({
      leases: [record],
    });

    const mockPort: Partial<DockerExecutorPort> = {
      registerFencingLease: async () => record,
      renewFencingLease: async () => renewed,
      releaseFencingLease: async () => ({ released: true }),
      listFencingLeases: async () => ({ leases: [record] }),
    };
    await expect(mockPort.registerFencingLease?.(registerReq)).resolves.toEqual(record);
    await expect(mockPort.renewFencingLease?.(renewReq)).resolves.toEqual(renewed);
    await expect(mockPort.releaseFencingLease?.("site_1")).resolves.toEqual({ released: true });
    await expect(mockPort.listFencingLeases?.()).resolves.toEqual({ leases: [record] });
  });
});
