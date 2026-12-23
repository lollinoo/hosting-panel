import { randomBytes } from "node:crypto";
import { MAX_RECOVERY_KIT_CHARS, RESTIC_IMAGE } from "@hosting-panel/contracts";
import { buildBackupHostConfig } from "./backup-jobs.js";
import { inspectExecExitCode, startDockerExec, type DockerExecTarget } from "./docker-exec.js";
import { ExecutorCodedError } from "./traefik-config.js";

const failure = () => new ExecutorCodedError("Recovery kit unavailable", "DOCKER_ENGINE_UNAVAILABLE");

/** age reads its two prompts on a controlling terminal. Only the complete armored file may leave it. */
export async function encryptRecoveryKey(target: DockerExecTarget, secretBinds: readonly string[], passphrase: string) {
  const name = "hp_bk_recovery_" + randomBytes(16).toString("hex");
  try {
    const created = await target.request("POST", "/containers/create?name=" + name, {
      Image: RESTIC_IMAGE,
      User: "33:33",
      Entrypoint: ["/bin/sleep", "45"],
      Labels: { "io.hostingpanel.managed": "true" },
      HostConfig: buildBackupHostConfig("none", secretBinds, { mounts: [
        { Type: "bind", Source: "/usr/local/lib/hosting-panel/age", Target: "/opt/age", ReadOnly: true },
      ] }),
    });
    if (created.statusCode !== 201) throw failure();
    const started = await target.request("POST", "/containers/" + name + "/start");
    if (started.statusCode !== 204) throw failure();
    const { socket, execId } = await startDockerExec(target, {
      container: name, tty: true, cmd: ["/opt/age", "-p", "-a", "-o", "-", "/run/secrets/RECOVERY"],
    });
    const timer = setTimeout(() => socket.destroy(), 20000);
    try {
      let output = "";
      const prompts = ["Enter passphrase (leave empty to autogenerate a secure one):", "Confirm passphrase:"];
      for await (const chunk of socket) {
        output += String(chunk).replaceAll("\r", "");
        if (output.length > MAX_RECOVERY_KIT_CHARS) throw failure();
        if (prompts[0] && output.includes(prompts[0])) {
          prompts.shift();
          socket.write(passphrase + "\n");
          output = "";
        }
      }
      const armored = output.match(/-----BEGIN AGE ENCRYPTED FILE-----\n[A-Za-z0-9+/=\n]+\n-----END AGE ENCRYPTED FILE-----\n?$/)?.[0];
      if (prompts.length || !armored || (await inspectExecExitCode(target, execId)).exitCode !== 0) throw failure();
      return { armored };
    } finally {
      clearTimeout(timer);
      socket.destroy();
    }
  } catch {
    throw failure();
  } finally {
    await target.request("DELETE", "/containers/" + name + "?force=true&v=true").catch(() => undefined);
  }
}
