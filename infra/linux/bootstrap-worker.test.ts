import { execFileSync, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const BOOTSTRAP_WORKER = path.resolve(__dirname, "bootstrap-worker.sh");
const ENROLL_WORKER = path.resolve(__dirname, "enroll-worker.sh");
const DECOMMISSION_WORKER = path.resolve(__dirname, "hp-decommission-worker");
const DECOMMISSION_PATH_UNIT = path.resolve(__dirname, "../systemd/hp-worker-decommission.path");
const DECOMMISSION_SERVICE_UNIT = path.resolve(__dirname, "../systemd/hp-worker-decommission.service");
const UPDATE_SCRIPT = path.resolve(__dirname, "update.sh");
const RELEASE_LIB = path.resolve(__dirname, "lib/release.sh");
const NODE_LIB = path.resolve(__dirname, "lib/node.sh");

const tempDirs: string[] = [];
function mkTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-worker-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSelfSignedCert(dir: string): { certPath: string; sha256Hex: string } {
  const keyPath = path.join(dir, "ca.key");
  const certPath = path.join(dir, "ca.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=hp-staging-test-ca",
    ],
    { stdio: "ignore" },
  );
  const cert = new X509Certificate(readFileSync(certPath, "utf8"));
  const sha256Hex = cert.fingerprint256.replace(/:/g, "").toLowerCase();
  return { certPath, sha256Hex };
}

describe("bootstrap-worker.sh (ADR-0054)", () => {
  const token = "a".repeat(48);

  it("plans lightweight worker runtime, preserves custom SSH ports, and opens 80/443 only for edge role", () => {
    const tmp = mkTmp();
    const osRelease = path.join(tmp, "os-release");
    writeFileSync(
      osRelease,
      'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n',
      "utf8",
    );

    const workerRes = spawnSync(
      "bash",
      [
        BOOTSTRAP_WORKER,
        "--control-plane-url",
        "https://cp.example.it",
        "--token",
        token,
        "--roles",
        "worker",
        "--ssh-port",
        "22022",
        "--dry-run",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HP_OS_RELEASE_FILE: osRelease,
          HP_SSHD_PORTS: "22 2222",
        },
      },
    );
    expect(workerRes.status, workerRes.stderr).toBe(0);
    expect(workerRes.stdout).toContain("[HP-STEP preflight succeeded]");
    expect(workerRes.stdout).toContain("SSH: 22, 2222, 22022");
    expect(workerRes.stdout).toContain("edge 80/443=0");
    expect(workerRes.stdout).toContain("hp-docker-executor.service");
    expect(workerRes.stdout).toContain("hp-host-agent.service");
    expect(workerRes.stdout).toContain("no PostgreSQL, hp-api, or hp-web");
    expect(workerRes.stdout).toContain("xz-utils");
    expect(workerRes.stdout).toContain("libatomic1");
    expect(workerRes.stdout).toContain("tar");
    expect(workerRes.stdout).not.toContain(token);

    const edgeRes = spawnSync(
      "bash",
      [
        BOOTSTRAP_WORKER,
        "--control-plane-url",
        "https://cp.example.it",
        "--token",
        token,
        "--roles",
        "worker,edge",
        "--dry-run",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HP_OS_RELEASE_FILE: osRelease,
          HP_SSHD_PORTS: "22",
        },
      },
    );
    expect(edgeRes.status, edgeRes.stderr).toBe(0);
    expect(edgeRes.stdout).toContain("edge 80/443=1");
  });

  it("accepts HP_ENROLLMENT_TOKEN via environment and skips firewall when --skip-firewall is passed", () => {
    const tmp = mkTmp();
    const osRelease = path.join(tmp, "os-release");
    writeFileSync(osRelease, 'ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n', "utf8");

    const res = spawnSync(
      "bash",
      [
        BOOTSTRAP_WORKER,
        "--control-plane-url",
        "https://cp.example.it",
        "--skip-firewall",
        "--dry-run",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HP_ENROLLMENT_TOKEN: token,
          HP_OS_RELEASE_FILE: osRelease,
        },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("skip firewall (--skip-firewall)");
    expect(res.stdout).not.toContain(token);
  });

  it("validates --ca-cert and rejects mismatched --ca-sha256 in enroll-worker.sh --dry-run", () => {
    const tmp = mkTmp();
    const { certPath, sha256Hex } = createSelfSignedCert(tmp);

    const ok = spawnSync(
      "bash",
      [
        ENROLL_WORKER,
        "--control-plane-url",
        "https://cp.example.it",
        "--token",
        token,
        "--hostname",
        "worker-01.example.it",
        "--ipv4",
        "203.0.113.50",
        "--ca-cert",
        certPath,
        "--ca-sha256",
        sha256Hex,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("NODE_EXTRA_CA_CERTS");

    const bad = spawnSync(
      "bash",
      [
        ENROLL_WORKER,
        "--control-plane-url",
        "https://cp.example.it",
        "--token",
        token,
        "--hostname",
        "worker-01.example.it",
        "--ipv4",
        "203.0.113.50",
        "--ca-cert",
        certPath,
        "--ca-sha256",
        "0".repeat(64),
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("TLS CA certificate validation failed");
  });

  it("update.sh detects worker-mode and plans restarting only worker units", () => {
    const tmp = mkTmp();
    const stateDir = path.join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "worker-mode"), "roles=worker\n", "utf8");

    const res = spawnSync("bash", [UPDATE_SCRIPT, "--dry-run"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HP_ROOT: path.join(tmp, "opt"),
        HP_STATE_DIR: stateDir,
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("systemctl restart hp-host-agent hp-docker-executor");
    expect(res.stdout).not.toContain("systemctl restart hp-host-agent hp-docker-executor hp-api hp-web");
  });

  it("parses RELEASE.json via lib/node.sh under set -euo pipefail (standalone and after lib/release.sh)", () => {
    const releaseJson = '{"version":"0.24.0","node":"26.15.0"}\n';

    const standalone = spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", `. "$1" && release_node_version`, "_", NODE_LIB],
      { encoding: "utf8", input: releaseJson },
    );
    expect(standalone.status, standalone.stderr).toBe(0);
    expect(standalone.stdout.trim()).toBe("26.15.0");

    const withRelease = spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", `. "$1" && . "$2" && release_node_version`, "_", RELEASE_LIB, NODE_LIB],
      { encoding: "utf8", input: releaseJson },
    );
    expect(withRelease.status, withRelease.stderr).toBe(0);
    expect(withRelease.stdout.trim()).toBe("26.15.0");

    const script = readFileSync(BOOTSTRAP_WORKER, "utf8");
    const releaseIdx = script.indexOf('/infra/linux/lib/release.sh"');
    const nodeIdx = script.indexOf('/infra/linux/lib/node.sh"');
    expect(releaseIdx).toBeGreaterThan(-1);
    expect(nodeIdx).toBeGreaterThan(releaseIdx);
    expect(script).toContain("umask 022 && tar -xzf");
    expect(script).toContain('chmod -R a+rX "${ROOT}/releases/${VERSION}"');
  });

  it("forwards --network-exposure and --public-ipv4 and supports custom --wg-port in --dry-run and nftables rendering", () => {
    const tmp = mkTmp();
    const osRelease = path.join(tmp, "os-release");
    writeFileSync(
      osRelease,
      'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n',
      "utf8",
    );

    const res = spawnSync(
      "bash",
      [
        BOOTSTRAP_WORKER,
        "--control-plane-url",
        "https://cp.example.it",
        "--token",
        token,
        "--roles",
        "worker",
        "--ipv4",
        "172.16.20.105",
        "--network-exposure",
        "nat-port-forwarded",
        "--public-ipv4",
        "203.0.113.10",
        "--wg-port",
        "51825",
        "--dry-run",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HP_OS_RELEASE_FILE: osRelease,
          HP_SSHD_PORTS: "22",
        },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("UDP 51825 WireGuard");
    expect(res.stdout).toContain("non-blocking if UDP 51825 is closed");
    expect(res.stdout).toContain("--network-exposure nat-port-forwarded");
    expect(res.stdout).toContain("--public-ipv4 203.0.113.10");

    // Verify render_worker_nftables renders both default 51820 and custom WireGuard UDP ports.
    const scriptText = readFileSync(BOOTSTRAP_WORKER, "utf8");
    const renderFnMatch = scriptText.match(/^render_worker_nftables\(\)[\s\S]*?\nEOF\n\}/m);
    expect(renderFnMatch).not.toBeNull();
    const renderFn = renderFnMatch![0];

    const nftDefault = spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", `${renderFn}\nrender_worker_nftables "22" "0"`],
      { encoding: "utf8" },
    );
    expect(nftDefault.status, nftDefault.stderr).toBe(0);
    expect(nftDefault.stdout).toContain("set edge_wg_v4 { type ipv4_addr; }");
    expect(nftDefault.stdout).toContain('iif "lo" accept');
    expect(nftDefault.stdout).toContain(
      'iifname "hp-wg0" ip saddr @edge_wg_v4 tcp dport 18000-27999 ct state new accept',
    );
    expect(nftDefault.stdout).not.toContain('iifname "hp-wg0" accept');
    expect(nftDefault.stdout).not.toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(nftDefault.stdout).toContain("udp dport 51820 accept");
    expect(nftDefault.stdout).not.toContain("tcp dport { 80, 443 }");
    expect(nftDefault.stdout).not.toContain('oifname { "docker0", "br-*" }');
    expect(nftDefault.stdout).toContain(
      'iifname "hp-wg0" oifname "docker0" ct state established,related accept',
    );
    expect(nftDefault.stdout).toContain(
      'iifname "hp-wg0" oifname "br-*" ct state established,related accept',
    );
    expect(nftDefault.stdout).toContain(
      'iifname "hp-wg0" oifname "docker0" ip saddr @edge_wg_v4 ct state new accept',
    );
    expect(nftDefault.stdout).toContain(
      'iifname "hp-wg0" oifname "br-*" ip saddr @edge_wg_v4 ct state new accept',
    );
    expect(nftDefault.stdout).toContain('iifname "hp-wg0" oifname "docker0" drop');
    expect(nftDefault.stdout).toContain('iifname "hp-wg0" oifname "br-*" drop');

    const nftCustom = spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", `${renderFn}\nrender_worker_nftables "22, 2222" "1" "51825" "public-direct"`],
      { encoding: "utf8" },
    );
    expect(nftCustom.status, nftCustom.stderr).toBe(0);
    expect(nftCustom.stdout).toContain("udp dport 51825 accept");
    expect(nftCustom.stdout).toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(nftCustom.stdout).toContain("tcp dport { 80, 443 } ct state new accept");

    const nftNatOutbound = spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", `${renderFn}\nrender_worker_nftables "22" "0" "51825" "nat-outbound"`],
      { encoding: "utf8" },
    );
    expect(nftNatOutbound.status, nftNatOutbound.stderr).toBe(0);
    expect(nftNatOutbound.stdout).not.toContain("udp dport 51825");
    expect(nftNatOutbound.stdout).not.toContain("udp dport 51820");
    expect(nftNatOutbound.stdout).not.toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(nftNatOutbound.stdout).not.toContain("tcp dport { 80, 443 }");
    expect(nftNatOutbound.stdout).toContain("set edge_wg_v4 { type ipv4_addr; }");
  });

  it("refuses edge role with nat-outbound and emits scoped nftables in --dry-run", () => {
    const tmp = mkTmp();
    const osRelease = path.join(tmp, "os-release");
    writeFileSync(
      osRelease,
      'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n',
      "utf8",
    );
    const runDry = (extra: string[]) =>
      spawnSync(
        "bash",
        [
          BOOTSTRAP_WORKER,
          "--control-plane-url",
          "https://cp.example.it",
          "--token",
          token,
          ...extra,
          "--dry-run",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HP_OS_RELEASE_FILE: osRelease,
            HP_SSHD_PORTS: "22",
          },
        },
      );

    const refused = runDry(["--roles", "edge", "--network-exposure", "nat-outbound"]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("NAT-outbound nodes cannot serve as public Edge nodes");

    const refusedMulti = runDry(["--roles", "worker,edge", "--network-exposure", "nat-outbound"]);
    expect(refusedMulti.status).toBe(2);
    expect(refusedMulti.stderr).toContain("NAT-outbound nodes cannot serve as public Edge nodes");

    const natWorker = runDry([
      "--roles",
      "worker",
      "--network-exposure",
      "nat-outbound",
      "--wg-port",
      "51825",
    ]);
    expect(natWorker.status, natWorker.stderr).toBe(0);
    expect(natWorker.stdout).toContain("set edge_wg_v4");
    expect(natWorker.stdout).toContain(
      'iifname "hp-wg0" ip saddr @edge_wg_v4 tcp dport 18000-27999',
    );
    expect(natWorker.stdout).not.toContain('oifname { "docker0", "br-*" }');
    expect(natWorker.stdout).toContain(
      'iifname "hp-wg0" oifname "docker0" ip saddr @edge_wg_v4 ct state new accept',
    );
    expect(natWorker.stdout).toContain(
      'iifname "hp-wg0" oifname "br-*" ip saddr @edge_wg_v4 ct state new accept',
    );
    expect(natWorker.stdout).not.toContain('iifname "hp-wg0" accept');
    expect(natWorker.stdout).not.toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(natWorker.stdout).not.toContain("udp dport 51825");
    expect(natWorker.stdout).not.toContain("udp dport 51820");
    expect(natWorker.stdout).not.toContain("tcp dport { 80, 443 }");

    const publicEdge = runDry(["--roles", "edge,worker", "--network-exposure", "public-direct"]);
    expect(publicEdge.status, publicEdge.stderr).toBe(0);
    expect(publicEdge.stdout).toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(publicEdge.stdout).toContain("tcp dport { 80, 443 } ct state new accept");
    expect(publicEdge.stdout).toContain("udp dport 51820 accept");
    expect(publicEdge.stdout).not.toContain('iifname "hp-wg0" accept');

    const publicWorker = runDry(["--roles", "worker", "--network-exposure", "public-direct"]);
    expect(publicWorker.status, publicWorker.stderr).toBe(0);
    expect(publicWorker.stdout).not.toContain('iifname "br-*" tcp dport 18000-27999 ct state new accept');
    expect(publicWorker.stdout).not.toContain("tcp dport { 80, 443 }");
    expect(publicWorker.stdout).toContain("udp dport 51820 accept");

    const scriptText = readFileSync(BOOTSTRAP_WORKER, "utf8");
    expect(scriptText).toContain('HP_WIREGUARD_PORT=');
    expect(scriptText).toContain('HP_NETWORK_EXPOSURE=');
    expect(scriptText).toContain('HP_NODE_ROLES=');
  });

  it("rejects invalid --wg-port, --network-exposure, and private --public-ipv4 with exit 2", () => {
    const tmp = mkTmp();
    const osRelease = path.join(tmp, "os-release");
    writeFileSync(
      osRelease,
      'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n',
      "utf8",
    );
    const runDry = (extra: string[]) =>
      spawnSync(
        "bash",
        [
          BOOTSTRAP_WORKER,
          "--control-plane-url",
          "https://cp.example.it",
          "--token",
          token,
          ...extra,
          "--dry-run",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HP_OS_RELEASE_FILE: osRelease,
          },
        },
      );

    expect(runDry(["--wg-port", "80"]).status).toBe(2);
    expect(runDry(["--wg-port", "70000"]).status).toBe(2);
    expect(runDry(["--network-exposure", "invalid"]).status).toBe(2);
    expect(runDry(["--network-exposure", "nat-port-forwarded"]).status).toBe(2);
    expect(runDry(["--public-ipv4", "192.168.1.5"]).status).toBe(2);
  });
});

describe("hp-decommission-worker and worker decommission systemd units (FEAT-72)", () => {
  const workerStateFiles = [
    "node.env",
    "node-ed25519.key",
    "node-ed25519.pub",
    "cp-ed25519.pub",
    "cp-tls-ca.pem",
    "wg.key",
    "wg.pub",
    "wireguard-hp-wg0.conf",
    "worker-mode",
  ];

  it("passes bash -n syntax check and is executable", () => {
    expect(statSync(DECOMMISSION_WORKER).mode & 0o111).not.toBe(0);
    const res = spawnSync("bash", ["-n", DECOMMISSION_WORKER], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
  });

  it("refuses to run when worker-mode is absent (Control Plane safety check) and leaves files untouched", () => {
    const tmp = mkTmp();
    const stateDir = path.join(tmp, "state");
    const wgDir = path.join(tmp, "wg");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(wgDir, { recursive: true });
    writeFileSync(path.join(stateDir, "node.env"), "HP_NODE_ID=cp\n", "utf8");
    writeFileSync(path.join(wgDir, "hp-wg0.conf"), "[Interface]\n", "utf8");

    const res = spawnSync("bash", [DECOMMISSION_WORKER], {
      encoding: "utf8",
      env: {
        ...process.env,
        HP_STATE_DIR: stateDir,
        HP_WG_DIR: wgDir,
        HP_DECOMMISSION_DELAY_SEC: "0",
      },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      `Refusing to decommission: ${stateDir}/worker-mode not found (this host is not a worker node)`,
    );
    expect(existsSync(path.join(stateDir, "node.env"))).toBe(true);
    expect(existsSync(path.join(wgDir, "hp-wg0.conf"))).toBe(true);
  });

  it("prints planned service stops and file removals in --dry-run without deleting anything", () => {
    const tmp = mkTmp();
    const stateDir = path.join(tmp, "state");
    const wgDir = path.join(tmp, "wg");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(wgDir, { recursive: true });
    for (const f of workerStateFiles) {
      writeFileSync(path.join(stateDir, f), "data\n", "utf8");
    }
    writeFileSync(path.join(wgDir, "hp-wg0.conf"), "[Interface]\n", "utf8");

    const res = spawnSync("bash", [DECOMMISSION_WORKER, "--dry-run"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HP_STATE_DIR: stateDir,
        HP_WG_DIR: wgDir,
        HP_DECOMMISSION_DELAY_SEC: "0",
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Would stop and disable hp-docker-executor.service");
    expect(res.stdout).toContain("Would stop and disable hp-host-agent.service");
    expect(res.stdout).toContain("Would stop and disable wg-quick@hp-wg0.service");
    for (const f of workerStateFiles) {
      expect(res.stdout).toContain(`Would remove ${path.join(stateDir, f)}`);
      expect(existsSync(path.join(stateDir, f)), f).toBe(true);
    }
    expect(res.stdout).toContain(`Would remove ${path.join(wgDir, "hp-wg0.conf")}`);
    expect(existsSync(path.join(wgDir, "hp-wg0.conf"))).toBe(true);
    expect(res.stdout).toContain("Would delete nftables table inet hp_worker_filter (if present)");
  });

  it("removes hosting-panel-worker.nft, its include line in nftables.conf, and deletes inet hp_worker_filter", () => {
    const tmp = mkTmp();
    const stateDir = path.join(tmp, "state");
    const wgDir = path.join(tmp, "wg");
    const nftDir = path.join(tmp, "nftables.d");
    const nftWorkerFile = path.join(nftDir, "hosting-panel-worker.nft");
    const nftConfFile = path.join(tmp, "nftables.conf");
    const fakeBin = path.join(tmp, "bin");
    const nftLog = path.join(tmp, "nft.log");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(wgDir, { recursive: true });
    mkdirSync(nftDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });

    writeFileSync(path.join(stateDir, "worker-mode"), "roles=worker\n", "utf8");
    writeFileSync(nftWorkerFile, "table inet hp_worker_filter {}\n", "utf8");
    writeFileSync(
      nftConfFile,
      `#!/usr/sbin/nft -f\nflush ruleset\ninclude "${nftWorkerFile}"\ninclude "/etc/nftables.d/keep.nft"\n`,
      { mode: 0o644 },
    );
    writeFileSync(
      path.join(fakeBin, "systemctl"),
      "#!/usr/bin/env bash\nexit 0\n",
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(fakeBin, "nft"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${nftLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    const dry = spawnSync("bash", [DECOMMISSION_WORKER, "--dry-run"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        HP_STATE_DIR: stateDir,
        HP_WG_DIR: wgDir,
        HP_NFT_WORKER_FILE: nftWorkerFile,
        HP_NFT_CONF_FILE: nftConfFile,
        HP_DECOMMISSION_DELAY_SEC: "0",
      },
    });
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`Would remove ${nftWorkerFile}`);
    expect(dry.stdout).toContain(`Would remove include "${nftWorkerFile}" from ${nftConfFile}`);
    expect(existsSync(nftWorkerFile)).toBe(true);
    expect(readFileSync(nftConfFile, "utf8")).toContain(`include "${nftWorkerFile}"`);
    expect(existsSync(nftLog)).toBe(false);

    const live = spawnSync("bash", [DECOMMISSION_WORKER], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        HP_STATE_DIR: stateDir,
        HP_WG_DIR: wgDir,
        HP_NFT_WORKER_FILE: nftWorkerFile,
        HP_NFT_CONF_FILE: nftConfFile,
        HP_DECOMMISSION_DELAY_SEC: "0",
      },
    });
    expect(live.status, live.stderr).toBe(0);
    expect(existsSync(nftWorkerFile)).toBe(false);
    expect(readFileSync(nftConfFile, "utf8")).toBe(
      '#!/usr/sbin/nft -f\nflush ruleset\ninclude "/etc/nftables.d/keep.nft"\n',
    );
    expect(statSync(nftConfFile).mode & 0o777).toBe(0o644);
    expect(readFileSync(nftLog, "utf8").trim().split("\n")).toEqual([
      "list table inet hp_worker_filter",
      "delete table inet hp_worker_filter",
    ]);

    // Missing table / failing nft must never fail decommission.
    writeFileSync(path.join(stateDir, "worker-mode"), "roles=worker\n", "utf8");
    writeFileSync(nftConfFile, `include "${nftWorkerFile}"\n`, { mode: 0o644 });
    writeFileSync(
      path.join(fakeBin, "nft"),
      "#!/usr/bin/env bash\nexit 1\n",
      { mode: 0o755 },
    );
    const noTable = spawnSync("bash", [DECOMMISSION_WORKER], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        HP_STATE_DIR: stateDir,
        HP_WG_DIR: wgDir,
        HP_NFT_WORKER_FILE: nftWorkerFile,
        HP_NFT_CONF_FILE: nftConfFile,
        HP_DECOMMISSION_DELAY_SEC: "0",
      },
    });
    expect(noTable.status, noTable.stderr).toBe(0);
    expect(readFileSync(nftConfFile, "utf8")).toBe("");
  });

  it("stops/disables worker services and removes only worker credential files while preserving unrelated files", () => {
    const tmp = mkTmp();
    const stateDir = path.join(tmp, "state");
    const wgDir = path.join(tmp, "wg");
    const fakeBin = path.join(tmp, "bin");
    const systemctlLog = path.join(tmp, "systemctl.log");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(wgDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });

    writeFileSync(
      path.join(fakeBin, "systemctl"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${systemctlLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    for (const f of workerStateFiles) {
      writeFileSync(path.join(stateDir, f), "secret\n", "utf8");
    }
    writeFileSync(path.join(stateDir, "ipc.key"), "keep-ipc\n", "utf8");
    writeFileSync(path.join(stateDir, "unrelated.conf"), "keep-me\n", "utf8");
    writeFileSync(path.join(wgDir, "hp-wg0.conf"), "[Interface]\n", "utf8");
    writeFileSync(path.join(wgDir, "other-wg.conf"), "[Interface]\n", "utf8");

    const res = spawnSync("bash", [DECOMMISSION_WORKER], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        HP_STATE_DIR: stateDir,
        HP_WG_DIR: wgDir,
        HP_DECOMMISSION_DELAY_SEC: "0",
      },
    });
    expect(res.status, res.stderr).toBe(0);

    const calls = readFileSync(systemctlLog, "utf8").trim().split("\n");
    expect(calls).toEqual([
      "stop hp-docker-executor.service",
      "disable hp-docker-executor.service",
      "stop hp-host-agent.service",
      "disable hp-host-agent.service",
      "stop wg-quick@hp-wg0.service",
      "disable wg-quick@hp-wg0.service",
    ]);

    for (const f of workerStateFiles) {
      expect(existsSync(path.join(stateDir, f)), `${f} should be removed`).toBe(false);
    }
    expect(existsSync(path.join(wgDir, "hp-wg0.conf"))).toBe(false);
    expect(existsSync(path.join(stateDir, "ipc.key"))).toBe(true);
    expect(existsSync(path.join(stateDir, "unrelated.conf"))).toBe(true);
    expect(existsSync(path.join(wgDir, "other-wg.conf"))).toBe(true);
  });

  it("ships valid hp-worker-decommission systemd units and installs/enables them in bootstrap-worker.sh", () => {
    expect(existsSync(DECOMMISSION_PATH_UNIT)).toBe(true);
    expect(existsSync(DECOMMISSION_SERVICE_UNIT)).toBe(true);

    const pathUnit = readFileSync(DECOMMISSION_PATH_UNIT, "utf8");
    const pathLines = pathUnit.split("\n");
    expect(pathLines).toContain("PathExists=/run/hosting-panel/host-jobs/hp-worker-decommission");
    expect(pathLines).toContain("WantedBy=paths.target");
    expect(pathLines.filter((l) => l.startsWith("Exec"))).toEqual([]);

    const serviceUnit = readFileSync(DECOMMISSION_SERVICE_UNIT, "utf8");
    const serviceLines = serviceUnit.split("\n");
    expect(serviceLines).toContain("Type=oneshot");
    expect(serviceLines.filter((l) => l.startsWith("Exec"))).toEqual([
      "ExecStartPre=/usr/bin/rm -f /run/hosting-panel/host-jobs/hp-worker-decommission",
      "ExecStart=/usr/local/sbin/hp-decommission-worker",
    ]);
    expect(serviceUnit).not.toContain("[Install]");
    expect(serviceUnit).not.toMatch(/[$`]/);
    expect(serviceUnit).not.toMatch(/\b(?:ba)?sh\b/);

    const bootstrapScript = readFileSync(BOOTSTRAP_WORKER, "utf8");
    expect(bootstrapScript).toContain('"hp-worker-decommission.path"');
    expect(bootstrapScript).toContain('"hp-worker-decommission.service"');
    expect(bootstrapScript).toContain(
      'install -m 0750 -o root -g root "${ROOT}/current/infra/linux/hp-decommission-worker" /usr/local/sbin/hp-decommission-worker',
    );
    expect(bootstrapScript).toContain("hp-worker-decommission.path");
    expect(bootstrapScript).toMatch(/systemctl enable --now [^\n]*hp-worker-decommission\.path/);
  });

  it("enforces umask 077, rejects root test-override env vars, pins root PATH, and requires root without --dry-run/HP_STATE_DIR", () => {
    const src = readFileSync(DECOMMISSION_WORKER, "utf8");
    expect(src).toContain("set -euo pipefail\numask 077\n");
    expect(src).toContain('if [[ "${EUID}" -eq 0 ]]; then');
    expect(src).toContain("for _override in HP_STATE_DIR HP_WG_DIR HP_DECOMMISSION_DELAY_SEC; do");
    expect(src).toContain("for _override in HP_NFT_WORKER_FILE HP_NFT_CONF_FILE; do");
    expect(src).toContain('PATH="/usr/sbin:/usr/bin:/sbin:/bin"');
    expect(src).toContain('SYSTEMCTL_BIN="/usr/bin/systemctl"');
    expect(src).toMatch(/Security refusal:[\s\S]*exit 2/);

    // Non-root execution without --dry-run and without HP_STATE_DIR must fail with exit 1.
    const cleanEnv = { ...process.env };
    delete cleanEnv.HP_STATE_DIR;
    delete cleanEnv.HP_WG_DIR;
    delete cleanEnv.HP_DECOMMISSION_DELAY_SEC;
    const res = spawnSync("bash", [DECOMMISSION_WORKER], {
      encoding: "utf8",
      env: cleanEnv,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("must run as root");
  });
});

it("installs the verified age binary on new and updated archive workers", () => {
  for (const script of [BOOTSTRAP_WORKER, UPDATE_SCRIPT]) {
    expect(readFileSync(script, "utf8")).toContain("2700 -o hp-executor -g hp-executor /var/lib/hosting-panel/backups/transfers");
    expect(readFileSync(script, "utf8")).toMatch(/infra\/linux\/lib\/age\.sh"[;\s]+install_age/);
  }
  const install = readFileSync(path.resolve(__dirname, "lib/age.sh"), "utf8");
  expect(install).toMatch(/[0-9a-f]{64} {2}age.tar.gz' \| sha256sum -c -[\s\S]*install -D/);
});
