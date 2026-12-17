import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SharedReadinessGateSchema,
  SharedReadinessReportSchema,
  SharedReadinessReportWireSchema,
  findForbiddenPublicDtoKeys,
  findUnsafeDockerInputFields,
  generateEd25519IpcKeyPair,
  signIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKeyring,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import { Phase1DisabledHostAgent } from "@hosting-panel/host-agent-contracts";
import {
  HostAgentIpcClientError,
  HostAgentIpcServer,
  InMemoryHostSimulatorAdapter,
  LinuxSystemHostAdapter,
  SignedHostAgentIpcClient,
  buildSharedReadinessReport,
  createHostAgentDaemonFromEnv,
  detectDiskQuotaGate,
  evaluateCatalogOnlyGate,
  evaluateCgroupV2Gate,
  evaluateIsolatedNetworksGate,
  evaluateUsernsAndHardeningGate,
  findMountForPath,
  parseProcMounts,
} from "../src/index.js";

const TEST_HMAC_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_SIGNING_KEY: IpcSigningKey = {
  keyId: "ipc-shared-test-v1",
  algorithm: "hmac-sha256",
  secret: TEST_HMAC_SECRET,
};
const TEST_KEYRING: IpcVerificationKeyring = {
  "ipc-shared-test-v1": {
    keyId: "ipc-shared-test-v1",
    algorithm: "hmac-sha256",
    secret: TEST_HMAC_SECRET,
  },
};

function makeNftablesCurrentJson(): string {
  const emptySet = (name: string, type: string) => ({
    set: {
      family: "inet",
      name,
      table: "hp_dedicated_filter",
      type,
      handle: 4,
    },
  });
  return JSON.stringify({
    nftables: [
      { metainfo: { version: "1.1.6", json_schema_version: 1 } },
      { table: { family: "inet", name: "hp_dedicated_filter", handle: 3 } },
      {
        chain: {
          family: "inet",
          table: "hp_dedicated_filter",
          name: "forward",
          handle: 2,
          type: "filter",
          hook: "forward",
          prio: 0,
          policy: "accept",
        },
      },
      emptySet("opened_tcp_ports", "inet_service"),
      emptySet("blocked_v4", "ipv4_addr"),
      emptySet("blocked_v6", "ipv6_addr"),
    ],
  });
}

const HOST_PATH_REGEX = /(?:^|[\s"'(])\/(?:[a-z0-9._-]|$)/i;

function assertNoHostPathsOrInternalAdrs(report: SharedReadinessReport): void {
  for (const gate of Object.values(report.gates)) {
    expect(gate.detail).not.toMatch(HOST_PATH_REGEX);
    expect(gate.detail).not.toContain("ADR-");
    if (gate.remediation) {
      expect(gate.remediation).not.toMatch(HOST_PATH_REGEX);
      expect(gate.remediation).not.toContain("ADR-");
    }
  }
}

describe("Shared-readiness pure evaluator", () => {
  it("parses /proc/mounts including escaped spaces and resolves longest-prefix mount cleanly", () => {
    const content = [
      "# synthetic /proc/mounts",
      "rootfs / rootfs rw 0 0",
      "/dev/vda1 / ext4 rw,relatime 0 0",
      "/dev/vdb1 /var/lib/docker xfs rw,relatime,attr2,inode64,prjquota 0 0",
      "/dev/vdc1 /var/lib/docker-backup ext4 rw,relatime 0 0",
      "/dev/vdd1 /mnt/my\\040drive xfs rw,pquota 0 0",
      "/dev/vde1 /mnt/escaped\\134040dir ext4 rw 0 0",
      "malformed_line_only_two_fields /bad",
    ].join("\n");

    const mounts = parseProcMounts(content);
    expect(mounts).toHaveLength(6);

    // Later `/` mount shadows earlier `rootfs`
    expect(findMountForPath(mounts, "/etc")?.device).toBe("/dev/vda1");
    expect(findMountForPath(mounts, "/var/lib")?.device).toBe("/dev/vda1");

    // Prefix boundary: /var/lib/docker-backup must not match /var/lib/docker
    expect(findMountForPath(mounts, "/var/lib/docker")?.mountPoint).toBe("/var/lib/docker");
    expect(findMountForPath(mounts, "/var/lib/docker/volumes/site_1")?.mountPoint).toBe(
      "/var/lib/docker",
    );
    expect(findMountForPath(mounts, "/var/lib/docker-backup")?.mountPoint).toBe(
      "/var/lib/docker-backup",
    );
    expect(findMountForPath(mounts, "/var/lib/docker2")?.mountPoint).toBe("/");

    // Escaped spaces (\040) and backslash-literal (\134040)
    expect(findMountForPath(mounts, "/mnt/my drive/docker")?.mountPoint).toBe("/mnt/my drive");
    expect(findMountForPath(mounts, "/mnt/escaped\\040dir/sub")?.mountPoint).toBe(
      "/mnt/escaped\\040dir",
    );
  });

  it("evaluates diskQuota across ext4, xfs (pquota, prjquota, nopquota, missing binary), and zfs", () => {
    const ext4Only = parseProcMounts("/dev/sda1 / ext4 rw,relatime 0 0\n");
    const ext4Res = detectDiskQuotaGate(ext4Only, "/var/lib/docker", true);
    expect(ext4Res.backend).toBe("none");
    expect(ext4Res.gate.passed).toBe(false);
    expect(ext4Res.gate.detail).toBe(
      "Filesystem ext4 on Docker data-root filesystem lacks XFS pquota or ZFS refquota",
    );
    expect(ext4Res.gate.remediation).toBe(
      "Mount Docker data root on XFS with pquota/prjquota or ZFS dataset.",
    );
    expect(ext4Res.gate.remediation).not.toContain("ADR-");

    const xfsPquota = parseProcMounts(
      "/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 /var/lib/docker xfs rw,relatime,pquota 0 0\n",
    );
    const xfsPass = detectDiskQuotaGate(xfsPquota, "/var/lib/docker", true);
    expect(xfsPass).toEqual({
      backend: "xfs-pquota",
      gate: {
        passed: true,
        detail: "XFS project quotas (pquota) active on Docker data-root filesystem",
      },
    });

    // Missing xfs_quota binary fails cleanly with actionable remediation
    const xfsMissingBinary = detectDiskQuotaGate(xfsPquota, "/var/lib/docker", false);
    expect(xfsMissingBinary.backend).toBe("xfs-pquota");
    expect(xfsMissingBinary.gate.passed).toBe(false);
    expect(xfsMissingBinary.gate.detail).toBe(
      "XFS project quotas (pquota) mounted on Docker data-root filesystem, but xfs_quota binary is missing",
    );
    expect(xfsMissingBinary.gate.remediation).toBe("Install xfsprogs (xfs_quota)");

    // prjquota alias passes
    const xfsPrjquota = parseProcMounts("/dev/sdb1 /var/lib/docker xfs rw,prjquota 0 0\n");
    expect(detectDiskQuotaGate(xfsPrjquota, "/var/lib/docker", true)).toEqual({
      backend: "xfs-pquota",
      gate: {
        passed: true,
        detail: "XFS project quotas (pquota) active on Docker data-root filesystem",
      },
    });

    // nopquota / noquota / missing pquota fail
    const xfsNopquota = parseProcMounts("/dev/sdb1 /var/lib/docker xfs rw,nopquota 0 0\n");
    expect(detectDiskQuotaGate(xfsNopquota, "/var/lib/docker", true).backend).toBe("none");
    expect(detectDiskQuotaGate(xfsNopquota, "/var/lib/docker", true).gate.passed).toBe(false);

    const xfsConflictingNopquota = parseProcMounts(
      "/dev/sdb1 /var/lib/docker xfs rw,pquota,nopquota 0 0\n",
    );
    expect(detectDiskQuotaGate(xfsConflictingNopquota, "/var/lib/docker", true).gate.passed).toBe(
      false,
    );

    // ZFS passes with zfs-refquota
    const zfsMounts = parseProcMounts("tank/docker /var/lib/docker zfs rw,xattr,posixacl 0 0\n");
    expect(detectDiskQuotaGate(zfsMounts, "/var/lib/docker", false)).toEqual({
      backend: "zfs-refquota",
      gate: {
        passed: true,
        detail: "ZFS dataset (refquota-capable) mounted on Docker data-root filesystem",
      },
    });

    // Bounded text even with huge mount points and zero host path leakage
    const longMount = `/mnt/${"a".repeat(350)}`;
    const longMounts = parseProcMounts(`/dev/sdb1 ${longMount} xfs rw,pquota 0 0\n`);
    const bounded = detectDiskQuotaGate(longMounts, longMount, true);
    expect(bounded.gate.detail.length).toBeLessThanOrEqual(300);
    expect(bounded.gate.detail).not.toContain("/mnt/");
    expect(bounded.gate.detail).not.toContain("aaaa");
    expect(SharedReadinessGateSchema.parse(bounded.gate)).toEqual(bounded.gate);
  });

  it("evaluates cgroup v2 controllers requiring all four (cpu, memory, io, pids)", () => {
    expect(evaluateCgroupV2Gate(null).passed).toBe(false);
    const missingIo = evaluateCgroupV2Gate("cpuset cpu memory hugetlb pids\n");
    expect(missingIo.passed).toBe(false);
    expect(missingIo.detail).toContain("io");

    const allFour = evaluateCgroupV2Gate("cpuset cpu io memory hugetlb pids rdma\n");
    expect(allFour.passed).toBe(true);
  });

  it("evaluates userns-remap safely without throwing on missing/invalid JSON and requires nftables", () => {
    expect(
      evaluateUsernsAndHardeningGate({
        dockerDaemonJsonContent: null,
        nftablesTablePresent: true,
      }).passed,
    ).toBe(false);

    expect(
      evaluateUsernsAndHardeningGate({
        dockerDaemonJsonContent: "{invalid json",
        nftablesTablePresent: true,
      }).passed,
    ).toBe(false);

    expect(
      evaluateUsernsAndHardeningGate({
        dockerDaemonJsonContent: "[]",
        nftablesTablePresent: true,
      }).passed,
    ).toBe(false);

    expect(
      evaluateUsernsAndHardeningGate({
        dockerDaemonJsonContent: JSON.stringify({ "userns-remap": "   " }),
        nftablesTablePresent: true,
      }).passed,
    ).toBe(false);

    expect(
      evaluateUsernsAndHardeningGate({
        dockerDaemonJsonContent: JSON.stringify({ "userns-remap": true }),
        nftablesTablePresent: true,
      }).passed,
    ).toBe(false);

    expect(
      evaluateUsernsAndHardeningGate({
        dockerDaemonJsonContent: JSON.stringify({ "userns-remap": "default" }),
        nftablesTablePresent: false,
      }).passed,
    ).toBe(false);

    expect(
      evaluateUsernsAndHardeningGate({
        dockerDaemonJsonContent: JSON.stringify({ "userns-remap": "default" }),
        nftablesTablePresent: true,
      }).passed,
    ).toBe(true);
  });

  it("evaluates isolatedNetworks, catalogOnlyPolicy, and validates complete SharedReadinessReport", () => {
    expect(evaluateIsolatedNetworksGate({ dockerSocketPresent: false }).passed).toBe(false);
    expect(evaluateIsolatedNetworksGate({ dockerSocketPresent: true }).passed).toBe(true);
    expect(evaluateCatalogOnlyGate()).toEqual({
      passed: true,
      detail: "Shared pools enforce catalog-only approved templates (custom Compose disabled)",
    });

    const report = buildSharedReadinessReport({
      procMountsContent: "/dev/sdb1 /var/lib/docker xfs rw,pquota 0 0\n",
      dockerDataRoot: "/var/lib/docker",
      xfsQuotaBinaryPresent: true,
      cgroupControllersContent: "cpu io memory pids\n",
      dockerDaemonJsonContent: JSON.stringify({ "userns-remap": "default" }),
      nftablesTablePresent: true,
      dockerSocketPresent: true,
      checkedAt: "2026-12-17T12:00:00.000Z",
    });

    expect(SharedReadinessReportSchema.parse(report)).toEqual(report);
    expect(report.ready).toBe(true);
    expect(report.diskQuotaBackend).toBe("xfs-pquota");
    expect(findForbiddenPublicDtoKeys(report)).toEqual([]);
    expect(findUnsafeDockerInputFields(report)).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("/var/lib/docker");
    assertNoHostPathsOrInternalAdrs(report);

    const unreadyReport = buildSharedReadinessReport({
      procMountsContent: "/dev/sda1 / ext4 rw 0 0\n",
      xfsQuotaBinaryPresent: false,
      cgroupControllersContent: "cpu memory pids\n",
      dockerDaemonJsonContent: null,
      nftablesTablePresent: false,
      dockerSocketPresent: false,
      checkedAt: "2026-12-17T12:00:00.000Z",
    });
    expect(unreadyReport.ready).toBe(false);
    expect(unreadyReport.diskQuotaBackend).toBe("none");
    expect(unreadyReport.gates.diskQuota.passed).toBe(false);
    expect(unreadyReport.gates.cgroupV2.passed).toBe(false);
    expect(unreadyReport.gates.usernsAndHardening.passed).toBe(false);
    expect(unreadyReport.gates.isolatedNetworks.passed).toBe(false);
    expect(unreadyReport.gates.catalogOnlyPolicy.passed).toBe(true);
    expect(JSON.stringify(unreadyReport)).not.toContain("/var/lib/docker");
    assertNoHostPathsOrInternalAdrs(unreadyReport);
  });
});

describe("LinuxSystemHostAdapter, Simulator & IPC shared-readiness integration", () => {
  const tempDirs: string[] = [];
  const serversToClose: Array<() => Promise<void>> = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(os.tmpdir(), "hp-sr-"));
    tempDirs.push(dir);
    return dir;
  }

  async function createDummyUnixSocket(socketPath: string): Promise<void> {
    const srv = net.createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once("error", rejectListen);
      srv.listen(socketPath, () => {
        srv.off("error", rejectListen);
        resolveListen();
      });
    });
    serversToClose.push(
      () =>
        new Promise<void>((resolveClose) => {
          srv.close(() => resolveClose());
        }),
    );
  }

  afterEach(async () => {
    while (serversToClose.length > 0) {
      await serversToClose.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("reads fixture files on LinuxSystemHostAdapter for both failing (ext4) and passing (XFS pquota) hosts without leaking host fixture paths", async () => {
    const dir = await makeTempDir();
    const mountsPath = join(dir, "mounts");
    const cgroupPath = join(dir, "cgroup.controllers");
    const daemonJsonPath = join(dir, "daemon.json");
    const xfsQuotaPath = join(dir, "xfs_quota");
    const nftInstalledPath = join(dir, "hosting-panel.nft");
    const dockerSockPath = join(dir, "docker.sock");

    // 1) Failing ext4 host with missing daemon.json, missing io, missing nftables, missing socket
    await writeFile(mountsPath, "/dev/sda1 / ext4 rw,relatime 0 0\n", "utf8");
    await writeFile(cgroupPath, "cpu memory pids\n", "utf8");

    const failingAdapter = new LinuxSystemHostAdapter({
      procMountsPath: mountsPath,
      cgroupControllersPath: cgroupPath,
      dockerDaemonJsonPath: daemonJsonPath,
      xfsQuotaPaths: [xfsQuotaPath],
      nftablesInstalledPath: nftInstalledPath,
      dockerSocketPath: dockerSockPath,
      execFileRunner: async () => {
        throw new Error("should not fail probe");
      },
    });

    const failingReport = await failingAdapter.getSharedReadiness();
    expect(SharedReadinessReportSchema.parse(failingReport)).toEqual(failingReport);
    expect(failingReport.ready).toBe(false);
    expect(failingReport.diskQuotaBackend).toBe("none");
    expect(failingReport.gates.diskQuota.passed).toBe(false);
    expect(failingReport.gates.cgroupV2.passed).toBe(false);
    expect(failingReport.gates.usernsAndHardening.passed).toBe(false);
    expect(failingReport.gates.isolatedNetworks.passed).toBe(false);
    expect(failingReport.gates.catalogOnlyPolicy.passed).toBe(true);
    expect(JSON.stringify(failingReport)).not.toContain(dir);
    expect(JSON.stringify(failingReport)).not.toContain("/var/lib/docker");
    expect(JSON.stringify(failingReport)).not.toContain("/tmp/");
    assertNoHostPathsOrInternalAdrs(failingReport);

    // 2) Passing XFS pquota host with all 4 cgroup controllers, userns-remap, nftables, xfs_quota & docker socket
    await writeFile(
      mountsPath,
      "/dev/sda1 / ext4 rw,relatime 0 0\n/dev/sdb1 /var/lib/docker xfs rw,relatime,pquota 0 0\n",
      "utf8",
    );
    await writeFile(cgroupPath, "cpuset cpu io memory hugetlb pids\n", "utf8");
    await writeFile(daemonJsonPath, JSON.stringify({ "userns-remap": "default" }), "utf8");
    await writeFile(xfsQuotaPath, "#!/bin/sh\n", "utf8");
    await chmod(xfsQuotaPath, 0o755);
    await writeFile(nftInstalledPath, "# installed\n", "utf8");
    await createDummyUnixSocket(dockerSockPath);

    const passingAdapter = new LinuxSystemHostAdapter({
      procMountsPath: mountsPath,
      cgroupControllersPath: cgroupPath,
      dockerDaemonJsonPath: daemonJsonPath,
      dockerDataRoot: "/var/lib/docker",
      xfsQuotaPaths: [xfsQuotaPath],
      nftablesInstalledPath: nftInstalledPath,
      dockerSocketPath: dockerSockPath,
      execFileRunner: async () => ({ stdout: makeNftablesCurrentJson(), stderr: "" }),
    });

    const passingReport = await passingAdapter.getSharedReadiness();
    expect(SharedReadinessReportSchema.parse(passingReport)).toEqual(passingReport);
    expect(passingReport.ready).toBe(true);
    expect(passingReport.diskQuotaBackend).toBe("xfs-pquota");
    expect(passingReport.gates.diskQuota.passed).toBe(true);
    expect(passingReport.gates.cgroupV2.passed).toBe(true);
    expect(passingReport.gates.usernsAndHardening.passed).toBe(true);
    expect(passingReport.gates.isolatedNetworks.passed).toBe(true);
    expect(passingReport.gates.catalogOnlyPolicy.passed).toBe(true);
    expect(findForbiddenPublicDtoKeys(passingReport)).toEqual([]);
    expect(findUnsafeDockerInputFields(passingReport)).toEqual([]);
    expect(JSON.stringify(passingReport)).not.toContain(dir);
    expect(JSON.stringify(passingReport)).not.toContain("/var/lib/docker");
    expect(JSON.stringify(passingReport)).not.toContain("/tmp/");
    assertNoHostPathsOrInternalAdrs(passingReport);

    // 3) Custom dockerDataRoot resolves its own mount point without leaking host paths in the report
    await writeFile(
      mountsPath,
      "/dev/sda1 / ext4 rw 0 0\n/dev/sdc1 /srv/docker-xfs xfs rw,prjquota 0 0\n",
      "utf8",
    );
    const customRootAdapter = new LinuxSystemHostAdapter({
      procMountsPath: mountsPath,
      cgroupControllersPath: cgroupPath,
      dockerDaemonJsonPath: daemonJsonPath,
      dockerDataRoot: "/srv/docker-xfs",
      xfsQuotaPaths: [xfsQuotaPath],
      nftablesInstalledPath: nftInstalledPath,
      dockerSocketPath: dockerSockPath,
      execFileRunner: async () => ({ stdout: makeNftablesCurrentJson(), stderr: "" }),
    });
    const customRootReport = await customRootAdapter.getSharedReadiness();
    expect(customRootReport.ready).toBe(true);
    expect(customRootReport.gates.diskQuota.detail).toContain("Docker data-root filesystem");
    expect(JSON.stringify(customRootReport)).not.toContain("/srv/docker-xfs");
    expect(JSON.stringify(customRootReport)).not.toContain("/var/lib/docker");
    expect(JSON.stringify(customRootReport)).not.toContain(dir);
    assertNoHostPathsOrInternalAdrs(customRootReport);
  });

  it("supports default unverified and overridden reports on InMemoryHostSimulatorAdapter", async () => {
    const sim = new InMemoryHostSimulatorAdapter();
    const defaultReport = await sim.getSharedReadiness();
    expect(SharedReadinessReportSchema.parse(defaultReport)).toEqual(defaultReport);
    expect(defaultReport.ready).toBe(false);
    expect(defaultReport.diskQuotaBackend).toBe("none");

    const passingReport: SharedReadinessReport = buildSharedReadinessReport({
      procMountsContent: "/dev/sdb1 /var/lib/docker xfs rw,pquota 0 0\n",
      xfsQuotaBinaryPresent: true,
      cgroupControllersContent: "cpu memory io pids\n",
      dockerDaemonJsonContent: JSON.stringify({ "userns-remap": "default" }),
      nftablesTablePresent: true,
      dockerSocketPresent: true,
      checkedAt: "2026-12-17T12:00:00.000Z",
    });

    sim.setSharedReadiness(passingReport);
    expect(await sim.getSharedReadiness()).toEqual(passingReport);

    sim.setSharedReadiness(null);
    expect((await sim.getSharedReadiness()).ready).toBe(false);

    sim.setUnavailable(true);
    await expect(sim.getSharedReadiness()).rejects.toMatchObject({
      code: "HOST_AGENT_UNAVAILABLE",
    });
  });

  it("serves signed GET /v1/shared-readiness over UDS IPC and internal tunnel RPC, and rejects unsigned requests", async () => {
    const dir = await makeTempDir();
    const socketPath = join(dir, "agent.sock");
    const simulator = new InMemoryHostSimulatorAdapter();

    const server = new HostAgentIpcServer({
      adapter: simulator,
      keyring: TEST_KEYRING,
      runtimeBackend: "local-simulator",
      transportConfig: { transport: "uds", socketPath },
    });
    serversToClose.push(() => server.stop());
    await server.start();

    const client = new SignedHostAgentIpcClient({
      signingKey: TEST_SIGNING_KEY,
      socketPath,
    });

    // Default unready report
    const initial = await client.getSharedReadiness();
    expect(SharedReadinessReportWireSchema.parse(initial)).toEqual(initial);
    expect(initial.ready).toBe(false);
    expect(initial.diskQuotaBackend).toBe("none");

    // Passing report
    const passing: SharedReadinessReport = buildSharedReadinessReport({
      procMountsContent: "/dev/sdb1 /var/lib/docker xfs rw,pquota 0 0\n",
      xfsQuotaBinaryPresent: true,
      cgroupControllersContent: "cpu memory io pids\n",
      dockerDaemonJsonContent: JSON.stringify({ "userns-remap": "default" }),
      nftablesTablePresent: true,
      dockerSocketPresent: true,
    });
    simulator.setSharedReadiness(passing);
    expect(await client.getSharedReadiness()).toEqual(passing);

    // Unsigned HTTP request on UDS must return 401
    const unsignedRes = await new Promise<{ statusCode: number }>((resolveReq, rejectReq) => {
      const req = http.request(
        { socketPath, method: "GET", path: "/v1/shared-readiness" },
        (res) => {
          res.resume();
          res.on("end", () => resolveReq({ statusCode: res.statusCode ?? 0 }));
        },
      );
      req.on("error", rejectReq);
      req.end();
    });
    expect(unsignedRes.statusCode).toBe(401);

    // Disabled adapter returns 422 NOT_SUPPORTED
    const disabledSock = join(dir, "disabled.sock");
    const disabledServer = new HostAgentIpcServer({
      adapter: new Phase1DisabledHostAgent(),
      keyring: TEST_KEYRING,
      runtimeBackend: "disabled",
      transportConfig: { transport: "uds", socketPath: disabledSock },
    });
    serversToClose.push(() => disabledServer.stop());
    await disabledServer.start();
    const disabledClient = new SignedHostAgentIpcClient({
      signingKey: TEST_SIGNING_KEY,
      socketPath: disabledSock,
    });
    await expect(disabledClient.getSharedReadiness()).rejects.toMatchObject({
      name: "HostAgentIpcClientError",
      code: "NOT_SUPPORTED",
      statusCode: 422,
    } satisfies Partial<HostAgentIpcClientError>);

    // Outbound tunnel internal RPC path with Ed25519 signature
    const cpKeys = generateEd25519IpcKeyPair("cp-ed25519-v1");
    const tunnelServer = new HostAgentIpcServer({
      adapter: simulator,
      keyring: { [cpKeys.keyId]: cpKeys.verificationKey },
      runtimeBackend: "local-simulator",
    });
    const signedHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/shared-readiness",
      body: null,
      key: cpKeys.signingKey,
    });
    const rpcRes = await tunnelServer.handleInternalRpc({
      method: "GET",
      pathWithQuery: "/v1/shared-readiness",
      headers: signedHeaders,
      body: Buffer.alloc(0),
    });
    expect(rpcRes.statusCode).toBe(200);
    const parsedRpc = JSON.parse(rpcRes.body.toString("utf8")) as { data: unknown };
    expect(SharedReadinessReportWireSchema.parse(parsedRpc.data)).toEqual(passing);

    // Daemon bootstrap supports HP_DOCKER_DATA_ROOT env var
    const envDir = await makeTempDir();
    await mkdir(envDir, { recursive: true });
    const daemonSocket = join(envDir, "env-daemon.sock");
    const envDaemon = await createHostAgentDaemonFromEnv({
      HP_RUNTIME_BACKEND: "local-simulator",
      HP_IPC_TRANSPORT: "uds",
      HP_HOST_AGENT_SOCKET_PATH: daemonSocket,
      HP_IPC_KEY_ID: "ipc-shared-test-v1",
      HP_IPC_KEY: TEST_HMAC_SECRET,
      HP_DOCKER_DATA_ROOT: "/srv/docker",
    });
    serversToClose.push(() => envDaemon.stop());
    await envDaemon.start();
    const envClient = new SignedHostAgentIpcClient({
      signingKey: TEST_SIGNING_KEY,
      socketPath: daemonSocket,
    });
    expect((await envClient.getSharedReadiness()).ready).toBe(false);
  });
});
