import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ClusterDtoSchema,
  type ClusterDto,
  CompleteNodeEnrollmentRequestSchema,
  CompleteNodeEnrollmentResponseSchema,
  ControlPlaneBootstrapInfoDtoSchema,
  ControlPlaneLeaseDtoSchema,
  CreateClusterRequestSchema,
  CreateFaultDomainRequestSchema,
  CreateNodeEnrollmentRequestSchema,
  DecommissionWorkerIpcRequestSchema,
  DecommissionWorkerIpcResultSchema,
  DeleteHostRequestSchema,
  DeleteHostResultDtoSchema,
  ERROR_CODES,
  ERROR_CODE_HTTP_STATUS,
  FaultDomainDtoSchema,
  HOST_REMOTE_CLEANUP_STATUSES,
  HostDtoSchema,
  HostRemoteCleanupStatusSchema,
  HostSummaryDtoSchema,
  NODE_ENROLLMENT_STATUSES,
  NODE_NETWORK_EXPOSURES,
  NODE_ROLES,
  NODE_TRANSPORT_MODES,
  NODE_TUNNEL_COMPONENTS,
  NodeEnrollmentCreatedDtoSchema,
  NodeEnrollmentDtoSchema,
  NodeEnrollmentStatusSchema,
  NodeNetworkExposureSchema,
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
  UpdateClusterRequestSchema,
  UpdateFaultDomainRequestSchema,
  UpdateHostTopologyRequestSchema,
  WireguardEndpointSchema,
  WireguardMtuSchema,
  WireguardPeerSpecWireSchema,
  WireguardPortSchema,
  WireguardReconcileIpcRequestSchema,
  WireguardReconcileIpcResultSchema,
  findForbiddenPublicDtoKeys,
  isPrivateOrCgnatIpv4,
  isPublicRoutableIpv4,
  isPublicRoutableIpv6,
  isPublicRoutableWireguardEndpoint,
  parseWireguardEndpoint,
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
    const cluster: ClusterDto = {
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
    expect(CompleteNodeEnrollmentResponseSchema.parse(completeRes)).toEqual({
      ...completeRes,
      wireguardListenPort: 51820,
      wireguardMtu: 1420,
    });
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

  it("classifies private, CGNAT, reserved, malformed, and public routable IPv4 addresses accurately", () => {
    const privateOrReserved = [
      // RFC 1918
      "10.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.0",
      "172.20.10.5",
      "172.31.255.255",
      "192.168.0.0",
      "192.168.1.1",
      "192.168.255.255",
      // CGNAT 100.64.0.0/10
      "100.64.0.0",
      "100.100.50.1",
      "100.127.255.255",
      // Loopback 127.0.0.0/8
      "127.0.0.1",
      "127.255.255.254",
      // Link-local 169.254.0.0/16
      "169.254.0.1",
      "169.254.169.254",
      "169.254.255.255",
      // Unspecified 0.0.0.0/8
      "0.0.0.0",
      "0.255.255.255",
      // Multicast & reserved >= 224.0.0.0
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.0",
      "255.255.255.255",
    ];

    for (const ip of privateOrReserved) {
      expect(isPrivateOrCgnatIpv4(ip), `${ip} should be private/cgnat/reserved`).toBe(true);
      expect(isPublicRoutableIpv4(ip), `${ip} must not be public routable`).toBe(false);
    }

    const malformed = [
      "",
      "not-an-ip",
      "1.2.3",
      "1.2.3.4.5",
      "256.1.1.1",
      "1.256.1.1",
      "01.2.3.4",
      "1.02.3.4",
      "00.0.0.1",
      " 1.1.1.1",
      "1.1.1.1 ",
      "1.1.1.1/32",
      "::1",
      "-1.1.1.1",
    ];

    for (const ip of malformed) {
      expect(isPrivateOrCgnatIpv4(ip), `malformed '${ip}' should return true`).toBe(true);
      expect(isPublicRoutableIpv4(ip), `malformed '${ip}' should return false`).toBe(false);
    }

    const publicRoutable = [
      "1.1.1.1",
      "8.8.8.8",
      "9.255.255.255",
      "11.0.0.1",
      "95.216.10.20",
      "100.63.255.255",
      "100.128.0.0",
      "169.253.255.255",
      "169.255.0.1",
      "172.15.255.255",
      "172.32.0.0",
      "192.167.255.255",
      "192.169.0.1",
      "203.0.113.42",
      "223.255.255.255",
    ];

    for (const ip of publicRoutable) {
      expect(isPrivateOrCgnatIpv4(ip), `${ip} should not be private/cgnat`).toBe(false);
      expect(isPublicRoutableIpv4(ip), `${ip} should be public routable`).toBe(true);
    }
  });

  it("validates NAT exposure profiles, WireGuard primitives, and cluster/fault-domain/host lifecycle schemas", () => {
    expect(NODE_NETWORK_EXPOSURES).toEqual([
      "public-direct",
      "nat-outbound",
      "nat-port-forwarded",
    ]);
    for (const exposure of NODE_NETWORK_EXPOSURES) {
      expect(NodeNetworkExposureSchema.parse(exposure)).toBe(exposure);
    }
    expect(NodeNetworkExposureSchema.safeParse("bridge").success).toBe(false);

    // WireGuard primitives
    expect(WireguardPortSchema.parse(1024)).toBe(1024);
    expect(WireguardPortSchema.parse(51820)).toBe(51820);
    expect(WireguardPortSchema.parse(65535)).toBe(65535);
    expect(WireguardPortSchema.safeParse(1023).success).toBe(false);
    expect(WireguardPortSchema.safeParse(65536).success).toBe(false);
    expect(WireguardPortSchema.safeParse(51820.5).success).toBe(false);

    expect(WireguardMtuSchema.parse(1280)).toBe(1280);
    expect(WireguardMtuSchema.parse(1420)).toBe(1420);
    expect(WireguardMtuSchema.parse(1500)).toBe(1500);
    expect(WireguardMtuSchema.safeParse(1279).success).toBe(false);
    expect(WireguardMtuSchema.safeParse(1501).success).toBe(false);

    expect(WireguardEndpointSchema.parse("  203.0.113.10:51820  ")).toBe("203.0.113.10:51820");
    expect(WireguardEndpointSchema.parse("wg-eu.example.com:51821")).toBe("wg-eu.example.com:51821");
    expect(WireguardEndpointSchema.parse("[2001:db8::1]:51820")).toBe("[2001:db8::1]:51820");
    expect(WireguardEndpointSchema.parse("[2606:4700:4700::1111]:51820")).toBe(
      "[2606:4700:4700::1111]:51820",
    );
    expect(WireguardEndpointSchema.parse("[::ffff:203.0.113.10]:51820")).toBe(
      "[::ffff:203.0.113.10]:51820",
    );
    for (const badEndpoint of [
      "203.0.113.10",
      ":51820",
      "203.0.113.10:0",
      "203.0.113.10:65536",
      "203.0.113.10:99999",
      "bad host:51820",
      "host;id:51820",
      "10.0.0.5:51820",
      "172.16.0.1:51820",
      "192.168.1.1:51820",
      "127.0.0.1:51820",
      "100.64.0.1:51820",
      "169.254.169.254:51820",
      "0.0.0.0:51820",
      "224.0.0.1:51820",
      "[::]:51820",
      "[::1]:51820",
      "[0:0:0:0:0:0:0:1]:51820",
      "[fe80::1]:51820",
      "[fc00::1]:51820",
      "[fd00:ec2::254]:51820",
      "[ff02::1]:51820",
      "[::ffff:127.0.0.1]:51820",
      ":::51820",
      "---:51820",
      "-bad.example.com:51820",
      "bad-.example.com:51820",
      "bad..example.com:51820",
      "localhost:51820",
      "LOCALHOST:51820",
      "wg.localhost:51820",
      "2001:db8::1:51820",
      "foo:bar:51820",
      "wg.example.com\n:51820",
    ]) {
      const parsed = WireguardEndpointSchema.safeParse(badEndpoint);
      expect(parsed.success, badEndpoint).toBe(false);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        expect(firstIssue?.code, badEndpoint).toBe("custom");
        expect(
          firstIssue && "params" in firstIssue ? firstIssue.params : undefined,
          badEndpoint,
        ).toEqual({ reason: "wireguard_endpoint_invalid" });
      }
    }

    // ClusterDtoSchema with full fields & counts
    const fullCluster = {
      id: "cluster_eu",
      name: "EU Production",
      slug: "eu-prod",
      description: "Primary European cluster",
      region: "eu-central",
      wireguardCidr: "10.201.0.0/16",
      wireguardListenPort: 51821,
      wireguardMtu: 1380,
      defaultNodePoolId: "pool_default",
      nodeCount: 4,
      poolCount: 2,
      faultDomainCount: 3,
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(ClusterDtoSchema.parse(fullCluster)).toEqual(fullCluster);

    // CreateClusterRequestSchema with optional fields
    expect(
      CreateClusterRequestSchema.parse({
        name: "  EU Prod  ",
        slug: "eu-prod",
        description: "  Hetzner + OVH  ",
        region: "  eu-west  ",
        wireguardCidr: "10.202.0.0/16",
        wireguardListenPort: 51822,
        wireguardMtu: 1400,
      }),
    ).toEqual({
      name: "EU Prod",
      slug: "eu-prod",
      description: "Hetzner + OVH",
      region: "eu-west",
      wireguardCidr: "10.202.0.0/16",
      wireguardListenPort: 51822,
      wireguardMtu: 1400,
    });

    // UpdateClusterRequestSchema
    expect(UpdateClusterRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateClusterRequestSchema.parse({ description: null })).toEqual({ description: null });
    expect(UpdateClusterRequestSchema.parse({ defaultNodePoolId: null })).toEqual({
      defaultNodePoolId: null,
    });
    expect(
      UpdateClusterRequestSchema.parse({
        name: "Renamed Cluster",
        region: "eu-south",
        wireguardListenPort: 51830,
        wireguardMtu: 1360,
      }),
    ).toEqual({
      name: "Renamed Cluster",
      region: "eu-south",
      wireguardListenPort: 51830,
      wireguardMtu: 1360,
    });

    // UpdateFaultDomainRequestSchema
    expect(UpdateFaultDomainRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateFaultDomainRequestSchema.parse({ name: "  Hetzner Falkenstein  " })).toEqual({
      name: "Hetzner Falkenstein",
    });
    expect(UpdateFaultDomainRequestSchema.parse({ providerLabel: "  hetzner-cloud  " })).toEqual({
      providerLabel: "hetzner-cloud",
    });

    // UpdateHostTopologyRequestSchema
    expect(UpdateHostTopologyRequestSchema.safeParse({}).success).toBe(false);
    expect(
      UpdateHostTopologyRequestSchema.parse({
        clusterId: "cluster_eu",
        faultDomainId: "fd_fsn1",
        nodeRoles: ["worker", "edge"],
        networkExposure: "nat-port-forwarded",
        privateIpv4: "10.0.0.15",
        publicIpv4: "203.0.113.55",
        wireguardEndpoint: "203.0.113.55:51820",
      }),
    ).toEqual({
      clusterId: "cluster_eu",
      faultDomainId: "fd_fsn1",
      nodeRoles: ["worker", "edge"],
      networkExposure: "nat-port-forwarded",
      privateIpv4: "10.0.0.15",
      publicIpv4: "203.0.113.55",
      wireguardEndpoint: "203.0.113.55:51820",
    });
    expect(
      UpdateHostTopologyRequestSchema.parse({
        publicIpv4: null,
        wireguardEndpoint: null,
      }),
    ).toEqual({
      publicIpv4: null,
      wireguardEndpoint: null,
    });
    expect(
      UpdateHostTopologyRequestSchema.safeParse({ nodeRoles: ["worker", "worker"] }).success,
    ).toBe(false);

    // DeleteHostRequestSchema & DeleteHostResultDtoSchema
    expect(DeleteHostRequestSchema.parse({})).toEqual({ cleanupRemote: false });
    expect(DeleteHostRequestSchema.parse({ cleanupRemote: true })).toEqual({ cleanupRemote: true });

    expect(HOST_REMOTE_CLEANUP_STATUSES).toEqual([
      "not_requested",
      "scheduled",
      "skipped_offline",
      "failed",
    ]);
    for (const status of HOST_REMOTE_CLEANUP_STATUSES) {
      expect(HostRemoteCleanupStatusSchema.parse(status)).toBe(status);
    }

    const deleteResult = {
      hostId: "hst_worker_01",
      deleted: true as const,
      remoteCleanupAttempted: true,
      remoteCleanupStatus: "scheduled" as const,
      remoteCleanupMessage: "Decommission scheduled on remote worker",
      wireguardReconciled: true,
      manualCleanupCommand: "sudo systemctl disable --now hp-node-agent hp-host-agent hp-docker-executor",
    };
    expect(DeleteHostResultDtoSchema.parse(deleteResult)).toEqual(deleteResult);
    expect(findForbiddenPublicDtoKeys(deleteResult)).toEqual([]);
    expect(
      DeleteHostResultDtoSchema.safeParse({ ...deleteResult, deleted: false }).success,
    ).toBe(false);

    // Extended enrollment, SSH provisioning, bootstrap info, and HostDto
    const natEnrollReq = CompleteNodeEnrollmentRequestSchema.parse({
      token: "enr_secret_token_with_plenty_of_entropy_12345",
      hostname: "worker-nat-01.internal",
      ipv4Address: "10.10.0.5",
      networkExposure: "nat-outbound",
      privateIpv4: "10.10.0.5",
      publicIpv4: null,
      wireguardEndpoint: null,
      wireguardPublicKey: SAMPLE_WG_PUBKEY,
      ipcEd25519PublicKey: SAMPLE_ED25519_PUBLIC_PEM,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(natEnrollReq.networkExposure).toBe("nat-outbound");
    expect(natEnrollReq.privateIpv4).toBe("10.10.0.5");

    const customEnrollRes = CompleteNodeEnrollmentResponseSchema.parse({
      nodeId: "hst_nat_01",
      clusterId: "cluster_eu",
      faultDomainId: "fd_fsn1",
      nodeRoles: ["worker"],
      wireguardIp: "10.201.0.2",
      wireguardCidr: "10.201.0.0/16",
      wireguardListenPort: 51825,
      wireguardMtu: 1380,
      controlPlaneWireguardPublicKey: SAMPLE_WG_PUBKEY,
      controlPlaneWireguardEndpoint: "203.0.113.1:51825",
      controlPlaneEd25519PublicKey: SAMPLE_ED25519_PUBLIC_PEM,
      controlPlaneKeyId: "cp-ed25519-v1",
    });
    expect(customEnrollRes.wireguardListenPort).toBe(51825);
    expect(customEnrollRes.wireguardMtu).toBe(1380);

    const ipv6EnrollRes = CompleteNodeEnrollmentResponseSchema.parse({
      ...customEnrollRes,
      controlPlaneWireguardEndpoint: "[2001:db8::1]:51825",
    });
    expect(ipv6EnrollRes.controlPlaneWireguardEndpoint).toBe("[2001:db8::1]:51825");

    const natSshReq = StartNodeSshProvisioningRequestSchema.parse({
      clusterId: "cluster_eu",
      faultDomainId: "fd_fsn1",
      label: "Worker NAT 01",
      intendedRoles: ["worker"],
      networkExposure: "nat-port-forwarded",
      publicIpv4: "203.0.113.88",
      ssh: {
        host: "10.10.0.5",
        authMode: "password",
        sshPassword: "ephemeral-password-123",
      },
      confirmedHostKeyFingerprintSha256: "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU",
    });
    expect(natSshReq.networkExposure).toBe("nat-port-forwarded");
    expect(natSshReq.publicIpv4).toBe("203.0.113.88");

    const bootstrapWithMtu = ControlPlaneBootstrapInfoDtoSchema.parse({
      controlPlaneUrl: "https://panel.example.it",
      releaseVersion: "0.24.0",
      tlsPinRequired: true,
      tlsCaFingerprintSha256: "b".repeat(64),
      tlsCaCertPem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
      bootstrapScriptPath: "/v1/nodes/bootstrap-script",
      wireguardUdpPort: 51820,
      wireguardMtu: 1380,
    });
    expect(bootstrapWithMtu.wireguardMtu).toBe(1380);
    expect(
      ControlPlaneBootstrapInfoDtoSchema.safeParse({
        ...bootstrapWithMtu,
        wireguardMtu: 1200,
      }).success,
    ).toBe(false);

    const enrichedHost = HostDtoSchema.parse({
      id: "hst_nat_01",
      name: "Worker NAT 01",
      hostname: "worker-nat-01.internal",
      ipv4Address: "10.10.0.5",
      ipv6Address: null,
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
      securityReviewed: true,
      sharedApproved: false,
      metadata: {},
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
      clusterId: "cluster_eu",
      clusterName: "EU Production",
      faultDomainId: "fd_fsn1",
      faultDomainName: "Hetzner FSN1",
      nodeRoles: ["worker"],
      transportMode: "remote-outbound",
      networkExposure: "nat-outbound",
      privateIpv4: "10.10.0.5",
      publicIpv4: null,
      wireguardIp: "10.201.0.2",
      wireguardEndpoint: null,
      lastHeartbeatAt: SAMPLE_TS,
    });
    expect(enrichedHost.clusterName).toBe("EU Production");
    expect(enrichedHost.networkExposure).toBe("nat-outbound");
    expect(enrichedHost.privateIpv4).toBe("10.10.0.5");
    expect(enrichedHost.publicIpv4).toBeNull();
    expect(enrichedHost.wireguardEndpoint).toBeNull();
    expect(enrichedHost.lastHeartbeatAt).toBe(SAMPLE_TS);
  });

  it("validates WireGuard mesh reconcile and worker decommission IPC schemas strictly", () => {
    const peer = WireguardPeerSpecWireSchema.parse({
      publicKey: SAMPLE_WG_PUBKEY,
      allowedIps: ["10.200.0.2/32"],
      endpoint: "203.0.113.10:51820",
      persistentKeepalive: 25,
    });
    expect(peer.persistentKeepalive).toBe(25);
    expect(
      WireguardPeerSpecWireSchema.safeParse({
        publicKey: SAMPLE_WG_PUBKEY,
        allowedIps: [],
      }).success,
    ).toBe(false);
    expect(
      WireguardPeerSpecWireSchema.safeParse({
        publicKey: SAMPLE_WG_PUBKEY,
        allowedIps: ["10.200.0.2/32"],
        extraField: true,
      }).success,
    ).toBe(false);

    const reconcileReq = WireguardReconcileIpcRequestSchema.parse({
      addressCidr: "10.200.0.1/16",
      peers: [peer],
    });
    expect(reconcileReq).toEqual({
      interfaceName: "hp-wg0",
      addressCidr: "10.200.0.1/16",
      listenPort: 51820,
      mtu: 1420,
      peers: [peer],
    });
    expect(
      WireguardReconcileIpcRequestSchema.safeParse({
        interfaceName: "wg1",
        addressCidr: "10.200.0.1/16",
        peers: [],
      }).success,
    ).toBe(false);
    expect(
      WireguardReconcileIpcRequestSchema.safeParse({
        addressCidr: "10.200.0.1/16",
        listenPort: 80,
        peers: [],
      }).success,
    ).toBe(false);
    expect(
      WireguardReconcileIpcRequestSchema.safeParse({
        addressCidr: "10.200.0.1/16",
        mtu: 9000,
        peers: [],
      }).success,
    ).toBe(false);

    for (const status of ["applied", "skipped_no_wg", "failed"] as const) {
      const res = WireguardReconcileIpcResultSchema.parse({
        interfaceName: "hp-wg0",
        applied: status === "applied",
        peerCount: 2,
        activePeerCount: status === "applied" ? 2 : 0,
        status,
        message: status === "applied" ? null : "wg tool unavailable",
      });
      expect(res.status).toBe(status);
    }
    expect(
      WireguardReconcileIpcResultSchema.safeParse({
        interfaceName: "hp-wg0",
        applied: true,
        peerCount: 1,
        activePeerCount: 1,
        status: "applied",
        unexpected: "nope",
      }).success,
    ).toBe(false);

    const decommReq = DecommissionWorkerIpcRequestSchema.parse({
      hostId: "hst_worker_01",
      reason: "Cluster scale-down",
    });
    expect(decommReq).toEqual({
      hostId: "hst_worker_01",
      reason: "Cluster scale-down",
    });
    expect(
      DecommissionWorkerIpcRequestSchema.safeParse({ hostId: "" }).success,
    ).toBe(false);
    expect(
      DecommissionWorkerIpcRequestSchema.safeParse({ hostId: "hst_01", force: true }).success,
    ).toBe(false);

    const decommRes = DecommissionWorkerIpcResultSchema.parse({
      hostId: "hst_worker_01",
      accepted: true,
      scheduledUnitsStopped: ["hp-node-agent", "hp-host-agent", "hp-docker-executor"],
      message: "Worker decommission scheduled",
    });
    expect(decommRes.accepted).toBe(true);
    expect(decommRes.scheduledUnitsStopped).toHaveLength(3);
    expect(
      DecommissionWorkerIpcResultSchema.safeParse({
        ...decommRes,
        extra: 1,
      }).success,
    ).toBe(false);
  });

  it("classifies public vs non-public IPv6 addresses and parses WireGuard endpoints strictly", () => {
    const nonPublicOrMalformedIpv6 = [
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "0000:0000:0000:0000:0000:0000:0000:0001",
      "fe80::1",
      "fe90::1",
      "febf::1",
      "fc00::1",
      "fd12::1",
      "fd00:ec2::254",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:192.168.1.1",
      "::ffff:10.0.0.1",
      "::ffff:100.64.0.1",
      "::ffff:7f00:1",
      "",
      ":::",
      "2001::db8::1",
      "2001:db8:1:2:3:4:5:6:7",
      "2001:db8::1%eth0",
      "203.0.113.10",
      "not-ipv6",
    ];
    for (const ip of nonPublicOrMalformedIpv6) {
      expect(isPublicRoutableIpv6(ip), `${ip} must not be public routable IPv6`).toBe(false);
    }

    const publicIpv6 = [
      "2001:db8::1",
      "2606:4700:4700::1111",
      "2606:4700::1",
      "::ffff:203.0.113.10",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
    ];
    for (const ip of publicIpv6) {
      expect(isPublicRoutableIpv6(ip), `${ip} should be public routable IPv6`).toBe(true);
    }

    expect(parseWireguardEndpoint("203.0.113.10:51820")).toEqual({
      host: "203.0.113.10",
      port: 51820,
    });
    expect(parseWireguardEndpoint("wg.example.com:51820")).toEqual({
      host: "wg.example.com",
      port: 51820,
    });
    expect(parseWireguardEndpoint("[2001:db8::1]:51820")).toEqual({
      host: "2001:db8::1",
      port: 51820,
    });
    expect(parseWireguardEndpoint(" 203.0.113.10:51820 ")).toBeNull();
    expect(parseWireguardEndpoint("2001:db8::1:51820")).toBeNull();
    expect(parseWireguardEndpoint(":::51820")).toBeNull();
    expect(parseWireguardEndpoint("---:51820")).toBeNull();

    expect(isPublicRoutableWireguardEndpoint("203.0.113.10:51820")).toBe(true);
    expect(isPublicRoutableWireguardEndpoint("wg.example.com:51820")).toBe(true);
    expect(isPublicRoutableWireguardEndpoint("[2001:db8::1]:51820")).toBe(true);
    expect(isPublicRoutableWireguardEndpoint("10.0.0.5:51820")).toBe(false);
    expect(isPublicRoutableWireguardEndpoint("[::1]:51820")).toBe(false);
    expect(isPublicRoutableWireguardEndpoint("[fe80::1]:51820")).toBe(false);
    expect(isPublicRoutableWireguardEndpoint("localhost:51820")).toBe(false);
  });
});
