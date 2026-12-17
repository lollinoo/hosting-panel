import { execFileSync, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const BOOTSTRAP_WORKER = path.resolve(__dirname, "bootstrap-worker.sh");
const ENROLL_WORKER = path.resolve(__dirname, "enroll-worker.sh");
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
});
