import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ClusterDtoSchema,
  CompleteNodeEnrollmentRequestSchema,
  CompleteNodeEnrollmentResponseSchema,
  ControlPlaneBootstrapInfoDtoSchema,
  ControlPlaneLeaseDtoSchema,
  CreateClusterRequestSchema,
  CreateFaultDomainRequestSchema,
  CreateNodeEnrollmentRequestSchema,
  ERROR_CODES,
  ERROR_CODE_HTTP_STATUS,
  FaultDomainDtoSchema,
  HostDtoSchema,
  HostSummaryDtoSchema,
  NODE_ENROLLMENT_STATUSES,
  NODE_ROLES,
  NODE_TRANSPORT_MODES,
  NODE_TUNNEL_COMPONENTS,
  NodeEnrollmentCreatedDtoSchema,
  NodeEnrollmentDtoSchema,
  NodeEnrollmentStatusSchema,
  NodeProvisioningJobDtoSchema,
  NodeRoleSchema,
  NodeSshConnectionInputSchema,
  NodeSshPreflightRequestSchema,
  NodeSshPreflightResultDtoSchema,
  NodeTransportModeSchema,
  NodeTunnelComponentSchema,
  NodeTunnelFrameSchema,
  NodeTunnelHeartbeatFrameSchema,
  NodeTunnelRpcRequestFrameSchema,
  NodeTunnelRpcResponseFrameSchema,
  StartNodeSshProvisioningRequestSchema,
  findForbiddenPublicDtoKeys,
} from "../src/index.js";

const SAMPLE_TS = "2026-12-17T12:00:00.000Z";
const SAMPLE_WG_PUBKEY = Buffer.alloc(32, 7).toString("base64");
const { publicKey: SAMPLE_ED25519_PUBLIC_PEM, privateKey: SAMPLE_ED25519_PRIVATE_PEM } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

describe("@hosting-panel/contracts — Multi-Node & Outbound Enrollment Contracts", () => {
  it("exports canonical node enums and schemas", () => {
    expect(NODE_ROLES).toEqual(["control-plane", "edge", "worker", "data"]);
    expect(NODE_TRANSPORT_MODES).toEqual(["local-uds", "remote-outbound"]);
    expect(NODE_ENROLLMENT_STATUSES).toEqual(["pending", "enrolled", "revoked", "expired"]);
    expect(NODE_TUNNEL_COMPONENTS).toEqual(["docker-executor", "host-agent"]);

    for (const role of NODE_ROLES) expect(NodeRoleSchema.parse(role)).toBe(role);
    for (const mode of NODE_TRANSPORT_MODES) expect(NodeTransportModeSchema.parse(mode)).toBe(mode);
    for (const status of NODE_ENROLLMENT_STATUSES) expect(NodeEnrollmentStatusSchema.parse(status)).toBe(status);
    for (const comp of NODE_TUNNEL_COMPONENTS) expect(NodeTunnelComponentSchema.parse(comp)).toBe(comp);
  });

  it("validates cluster and fault domain DTOs and creation requests", () => {
    const cluster = {
      id: "cluster_default",
      name: "Default Cluster",
      slug: "default",
      wireguardCidr: "10.200.0.0/16",
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(ClusterDtoSchema.parse(cluster)).toEqual(cluster);

    expect(CreateClusterRequestSchema.parse({ name: "EU West", slug: "eu-west" })).toEqual({
      name: "EU West",
      slug: "eu-west",
    });
    expect(
      CreateClusterRequestSchema.parse({ name: "EU West", slug: "eu-west", wireguardCidr: "10.201.0.0/24" }),
    ).toEqual({
      name: "EU West",
      slug: "eu-west",
      wireguardCidr: "10.201.0.0/24",
    });

    for (const badCidr of ["invalid", "10.200.0.0", "10.200.0.1/24", "10.200.0.0/32", "10.200.0.0/33", "999.0.0.0/16", "10.0.0.0/7"]) {
      expect(
        CreateClusterRequestSchema.safeParse({ name: "Bad", slug: "bad", wireguardCidr: badCidr }).success,
        badCidr,
      ).toBe(false);
    }

    const fd = {
      id: "fd_default",
      clusterId: "cluster_default",
      name: "Local Fault Domain",
      slug: "local",
      providerLabel: "self-hosted",
      createdAt: SAMPLE_TS,
    };
    expect(FaultDomainDtoSchema.parse(fd)).toEqual(fd);

    const createFd = {
      clusterId: "cluster_default",
      name: "Hetzner FSN1",
      slug: "hetzner-fsn1",
      providerLabel: "hetzner",
    };
    expect(CreateFaultDomainRequestSchema.parse(createFd)).toEqual(createFd);
  });

  it("validates enrollment creation, safe DTO without tokenHash/token, and completion payloads", () => {
    const req = CreateNodeEnrollmentRequestSchema.parse({
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      label: "Worker EU-1",
      intendedRoles: ["worker", "data"],
    });
    expect(req.ttlMinutes).toBe(60);

    expect(
      CreateNodeEnrollmentRequestSchema.safeParse({
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "Empty roles",
        intendedRoles: [],
      }).success,
    ).toBe(false);

    expect(
      CreateNodeEnrollmentRequestSchema.safeParse({
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "Duplicate roles",
        intendedRoles: ["worker", "worker"],
      }).success,
    ).toBe(false);

    expect(
      CreateNodeEnrollmentRequestSchema.safeParse({
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "Bad ttl low",
        intendedRoles: ["worker"],
        ttlMinutes: 4,
      }).success,
    ).toBe(false);

    expect(
      CreateNodeEnrollmentRequestSchema.safeParse({
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "Bad ttl high",
        intendedRoles: ["worker"],
        ttlMinutes: 1441,
      }).success,
    ).toBe(false);

    const enrollment = {
      id: "enr_01",
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      label: "Worker EU-1",
      intendedRoles: ["worker", "data"] as const,
      status: "pending" as const,
      expiresAt: SAMPLE_TS,
      consumedHostId: null,
      createdAt: SAMPLE_TS,
      consumedAt: null,
    };
    expect(NodeEnrollmentDtoSchema.parse(enrollment)).toEqual(enrollment);
    expect(findForbiddenPublicDtoKeys(enrollment)).toEqual([]);

    // Strict schema rejects any accidental tokenHash or token field
    expect(NodeEnrollmentDtoSchema.safeParse({ ...enrollment, tokenHash: "deadbeef" }).success).toBe(false);
    expect(NodeEnrollmentDtoSchema.safeParse({ ...enrollment, token: "secret-token-value-1234567890123456" }).success).toBe(false);

    const created = {
      enrollment,
      enrollmentToken: "enr_secret_token_with_plenty_of_entropy_12345",
    };
    expect(NodeEnrollmentCreatedDtoSchema.parse(created)).toEqual(created);
    expect(
      NodeEnrollmentCreatedDtoSchema.safeParse({
        enrollment,
        enrollmentToken: "too-short",
      }).success,
    ).toBe(false);

    const completeReq = {
      token: "enr_secret_token_with_plenty_of_entropy_12345",
      hostname: "worker-eu-01.internal",
      ipv4Address: "203.0.113.42",
      wireguardPublicKey: SAMPLE_WG_PUBKEY,
      ipcEd25519PublicKey: SAMPLE_ED25519_PUBLIC_PEM,
      totalCpuMilli: 8000,
      totalMemoryBytes: "17179869184",
      totalStorageBytes: "107374182400",
    };
    expect(CompleteNodeEnrollmentRequestSchema.parse(completeReq)).toEqual(completeReq);

    expect(
      CompleteNodeEnrollmentRequestSchema.safeParse({
        ...completeReq,
        wireguardPublicKey: "short",
      }).success,
    ).toBe(false);

    expect(
      CompleteNodeEnrollmentRequestSchema.safeParse({
        ...completeReq,
        ipcEd25519PublicKey: SAMPLE_ED25519_PRIVATE_PEM,
      }).success,
    ).toBe(false);

    const completeRes = {
      nodeId: "hst_remote_01",
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      nodeRoles: ["worker"] as const,
      wireguardIp: "10.200.0.2",
      wireguardCidr: "10.200.0.0/16",
      controlPlaneWireguardPublicKey: null,
      controlPlaneEd25519PublicKey: SAMPLE_ED25519_PUBLIC_PEM,
      controlPlaneKeyId: "cp-ed25519-v1",
    };
    expect(CompleteNodeEnrollmentResponseSchema.parse(completeRes)).toEqual(completeRes);
  });

  it("validates tunnel frames discriminated union and lease DTO", () => {
    const rpcReq = {
      type: "rpc_request" as const,
      requestId: "req_01",
      component: "docker-executor" as const,
      method: "POST" as const,
      pathWithQuery: "/v1/services/deploy?dryRun=false",
      headers: { "content-type": "application/json" },
      bodyBase64: Buffer.from('{"ok":true}').toString("base64"),
      timeoutMs: 30_000,
    };
    expect(NodeTunnelRpcRequestFrameSchema.parse(rpcReq)).toEqual(rpcReq);
    expect(NodeTunnelFrameSchema.parse(rpcReq)).toEqual(rpcReq);

    const rpcRes = {
      type: "rpc_response" as const,
      requestId: "req_01",
      statusCode: 200,
      headers: { "content-type": "application/json" },
      bodyBase64: "",
    };
    expect(NodeTunnelRpcResponseFrameSchema.parse(rpcRes)).toEqual(rpcRes);
    expect(NodeTunnelFrameSchema.parse(rpcRes)).toEqual(rpcRes);

    const ping = { type: "ping" as const, ts: 1700000000000 };
    const pong = { type: "pong" as const, ts: 1700000000050 };
    expect(NodeTunnelHeartbeatFrameSchema.parse(ping)).toEqual(ping);
    expect(NodeTunnelFrameSchema.parse(ping)).toEqual(ping);
    expect(NodeTunnelFrameSchema.parse(pong)).toEqual(pong);

    expect(
      NodeTunnelFrameSchema.safeParse({
        ...rpcReq,
        pathWithQuery: "no-leading-slash",
      }).success,
    ).toBe(false);

    expect(
      NodeTunnelFrameSchema.safeParse({
        type: "unknown",
        ts: 123,
      }).success,
    ).toBe(false);

    const lease = {
      leaseKey: "reconciler:leader",
      holderId: "api-pod-1",
      fencingToken: 4,
      acquiredAt: SAMPLE_TS,
      expiresAt: SAMPLE_TS,
    };
    expect(ControlPlaneLeaseDtoSchema.parse(lease)).toEqual(lease);
  });

  it("keeps HostDtoSchema / HostSummaryDtoSchema backward compatible while supporting multi-node fields", () => {
    const legacyHost = {
      id: "hst_ded_01",
      name: "Local Control Plane",
      hostname: "cp.internal",
      ipv4Address: "192.168.1.10",
      ipv6Address: null,
      status: "ready" as const,
      hostingMode: "dedicated" as const,
      totalCpuMilli: 8000,
      totalMemoryBytes: "17179869184",
      totalStorageBytes: "107374182400",
      securityReviewed: true,
      sharedApproved: false,
      metadata: {},
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };

    expect(HostDtoSchema.parse(legacyHost)).toEqual(legacyHost);
    expect(HostSummaryDtoSchema.parse(legacyHost)).toEqual(legacyHost);

    const multiNodeHost = {
      ...legacyHost,
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      faultDomainName: "Local Fault Domain",
      nodeRoles: ["control-plane", "edge", "worker", "data"] as const,
      transportMode: "remote-outbound" as const,
      wireguardIp: "10.200.0.2",
      enrollmentStatus: "enrolled" as const,
      fencingEpoch: 3,
      tunnelConnected: true,
    };
    expect(HostDtoSchema.parse(multiNodeHost)).toEqual(multiNodeHost);
    expect(HostSummaryDtoSchema.parse(multiNodeHost)).toEqual(multiNodeHost);
  });

  it("includes multi-node enrollment and tunnel error codes", () => {
    expect(ERROR_CODES).toContain("NODE_ENROLLMENT_INVALID");
    expect(ERROR_CODES).toContain("NODE_ENROLLMENT_EXPIRED");
    expect(ERROR_CODES).toContain("NODE_TUNNEL_OFFLINE");
    expect(ERROR_CODE_HTTP_STATUS.NODE_ENROLLMENT_INVALID).toBe(401);
    expect(ERROR_CODE_HTTP_STATUS.NODE_ENROLLMENT_EXPIRED).toBe(410);
    expect(ERROR_CODE_HTTP_STATUS.NODE_TUNNEL_OFFLINE).toBe(503);
  });

  it("validates SSH provisioning requests and guarantees zero SSH secret keys in public DTOs", () => {
    const validFingerprint = "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU";

    expect(
      NodeSshConnectionInputSchema.safeParse({
        host: "203.0.113.50",
        port: 2222,
        username: "ubuntu",
        authMode: "password",
      }).success,
    ).toBe(false);

    expect(
      NodeSshConnectionInputSchema.safeParse({
        host: "203.0.113.50",
        port: 22,
        username: "root",
        authMode: "private-key",
        sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA...\n-----END OPENSSH PRIVATE KEY-----",
      }).success,
    ).toBe(true);

    const preflightReq = NodeSshPreflightRequestSchema.parse({
      ssh: {
        host: "worker-01.example.it",
        authMode: "password",
        sshPassword: "ephemeral-password-123",
      },
    });
    expect(preflightReq.ssh.port).toBe(22);
    expect(preflightReq.ssh.username).toBe("root");

    const preflightDto = NodeSshPreflightResultDtoSchema.parse({
      host: "worker-01.example.it",
      port: 22,
      username: "root",
      hostKeyAlgorithm: "ssh-ed25519",
      hostKeyFingerprintSha256: validFingerprint,
      osId: "ubuntu",
      osVersion: "24.04",
      osCodename: "noble",
      osSupported: true,
      architecture: "x86_64",
      kernelRelease: "6.8.0-49-generic",
      hostname: "worker-01.example.it",
      detectedIpv4: "203.0.113.50",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "85899345920",
      dockerInstalled: false,
      dockerApiVersion: null,
      wireguardInstalled: false,
      detectedSshPorts: [22],
      sudoAvailable: true,
      warnings: [],
    });
    expect(findForbiddenPublicDtoKeys(preflightDto)).toEqual([]);

    const startReq = StartNodeSshProvisioningRequestSchema.parse({
      clusterId: "cluster_default",
      faultDomainId: "fd_servereasy",
      label: "Worker ServerEasy 01",
      intendedRoles: ["worker"],
      ssh: {
        host: "203.0.113.50",
        authMode: "password",
        sshPassword: "ephemeral-password-123",
      },
      confirmedHostKeyFingerprintSha256: validFingerprint,
    });
    expect(startReq.skipFirewall).toBe(false);
    expect(startReq.ttlMinutes).toBe(60);

    const jobDto = NodeProvisioningJobDtoSchema.parse({
      jobId: "nprov_01",
      enrollmentId: "nenr_01",
      clusterId: "cluster_default",
      faultDomainId: "fd_servereasy",
      label: "Worker ServerEasy 01",
      intendedRoles: ["worker"],
      nodePoolId: null,
      targetHost: "203.0.113.50",
      targetPort: 22,
      hostKeyFingerprintSha256: validFingerprint,
      status: "running",
      currentStep: "packages_docker",
      steps: [
        {
          key: "preflight",
          status: "succeeded",
          message: "Ubuntu 24.04 x86_64 verified",
          startedAt: SAMPLE_TS,
          finishedAt: SAMPLE_TS,
        },
      ],
      logs: ["[STEP 1/7] Verified Ubuntu 24.04"],
      enrolledHostId: null,
      wireguardIp: null,
      wireguardStatus: "unknown",
      tunnelStatus: {
        executorConnected: false,
        hostAgentConnected: false,
        heartbeatReceived: false,
      },
      errorCode: null,
      errorMessage: null,
      startedAt: SAMPLE_TS,
      finishedAt: null,
    });
    expect(findForbiddenPublicDtoKeys(jobDto)).toEqual([]);
    expect(
      findForbiddenPublicDtoKeys({
        sshPassword: "x",
        sshPrivateKey: "y",
        sshPassphrase: "z",
        sudoPassword: "w",
      }),
    ).toEqual(["sshPassword", "sshPrivateKey", "sshPassphrase", "sudoPassword"]);

    const bootstrapInfo = ControlPlaneBootstrapInfoDtoSchema.parse({
      controlPlaneUrl: "https://panel.example.it",
      releaseVersion: "0.23.0",
      tlsPinRequired: true,
      tlsCaFingerprintSha256: "a".repeat(64),
      tlsCaCertPem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
      bootstrapScriptPath: "/v1/nodes/bootstrap-script",
      wireguardUdpPort: 51820,
    });
    expect(findForbiddenPublicDtoKeys(bootstrapInfo)).toEqual([]);
  });
});
