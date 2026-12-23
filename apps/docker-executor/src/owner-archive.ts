import { RESTIC_IMAGE, type BackupsIpcRequest } from "@hosting-panel/contracts";
import { buildBackupHostConfig, type BackupContainerSpec } from "./backup-jobs.js";

const AGE = "/usr/local/lib/hosting-panel/age:/opt/age:ro";
export const CHALLENGE = [
  "set -eu -o pipefail",
  "answer=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \\n')",
  'printf %s "$answer" | sha256sum | cut -d" " -f1',
  'printf %s "$answer" | /opt/age -a -r "$1"',
].join("\n");

export function challengeJob(id: string, recipient: string): BackupContainerSpec {
  return {
    containerName: "hp_bk_challenge_" + id,
    payload: {
      Image: RESTIC_IMAGE, User: "33:33", Env: [], Labels: { "io.hostingpanel.managed": "true" },
      Entrypoint: ["/bin/sh", "-c", CHALLENGE, "challenge", recipient],
      HostConfig: buildBackupHostConfig("none", [AGE]),
    },
  };
}

// The repository lives only on the anonymous volume removed with the job. No plaintext archive on disk.
export const EXPORT = [
  "set -eu -o pipefail",
  "umask 077",
  'recipient=$1 object=$2 format=$3 root=$4',
  "shift 4",
  "export RESTIC_REPOSITORY=/var/tmp/stage RESTIC_PASSWORD_FILE=/tmp/one-use",
  "head -c 32 /dev/urandom | base64 > /tmp/one-use",
  "restic init >/dev/null",
  'restic "$@" > /tmp/summary',
  "mkfifo /tmp/plain",
  "sha256sum < /tmp/plain > /tmp/hash &",
  "hash_pid=$!",
  'restic dump --archive "$format" "latest:$root" / | tee /tmp/plain | /opt/age -r "$recipient" > /var/tmp/archive.age',
  "wait $hash_pid",
  'rclone copyto /var/tmp/archive.age "hp:archives/$object.$format.age"',
  'digest=$(cut -d" " -f1 /tmp/hash)',
  'sed -E "s/(\\"snapshot_id\\":\\")[0-9a-f]{64}/\\\\1$digest/" /tmp/summary',
].join("\n");

type Copy = Extract<BackupsIpcRequest, { action: "start" | "stackStart" }>;
export function ownerCopy(spec: BackupContainerSpec, req: Copy): BackupContainerSpec {
  if (!req.ownerArchive) return spec;
  const { recipient, version, objectId } = req.ownerArchive;
  const { payload } = spec;
  const paths = req.action === "start" ? ["zip", "/backup"] : ["tar", "/data"];
  return {
    ...spec,
    payload: {
      ...payload,
      Entrypoint: ["/bin/sh", "-c", EXPORT, "export", recipient, "v" + version + "-" + objectId, ...paths],
      HostConfig: { ...payload.HostConfig, Binds: [...payload.HostConfig.Binds, AGE, "/var/tmp"] },
    },
  };
}

export function forgetArchives(spec: BackupContainerSpec, objects: string[], format: "zip" | "tar"): BackupContainerSpec {
  const script = [
    "set -eu",
    'for object in "$@"; do',
    '  rclone deletefile "hp:archives/$object" || { code=$?; [ "$code" = 4 ] || exit "$code"; }',
    "done",
  ].join("\n");
  return { ...spec, payload: { ...spec.payload,
    Entrypoint: ["/bin/sh", "-c", script, "forget", ...objects.map((id) => id + "." + format + ".age")],
  } };
}
