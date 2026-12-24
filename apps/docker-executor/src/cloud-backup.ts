import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { CloudBackupTargetSchema, RCLONE_IMAGE, type CloudBackupTarget, type CloudRemote } from "@hosting-panel/contracts";
import { isPublicAddress } from "@hosting-panel/contracts/public-address";
import type { BackupContainerCreatePayload } from "./backup-jobs.js";
import { ExecutorCodedError } from "./traefik-config.js";

const privateAddresses = new BlockList();
privateAddresses.addSubnet("10.0.0.0", 8);
privateAddresses.addSubnet("172.16.0.0", 12);
privateAddresses.addSubnet("192.168.0.0", 16);
privateAddresses.addSubnet("fc00::", 7, "ipv6");

/** Resolve once on the worker, then pin the approved address for the entire job. */
export async function cloudHost(remote: CloudRemote): Promise<string | undefined> {
  if (!("password" in remote)) return undefined;
  const host = remote.provider === "webdav" ? new URL(remote.url).hostname : remote.host.toLowerCase();
  const addresses = await lookup(host, { all: true });
  const own = new Set(Object.values(networkInterfaces()).flatMap((all) => all?.map((row) => row.address) ?? []));
  if (!addresses.length || addresses.some(({ address, family }) =>
    own.has(address) || (!isPublicAddress(address) &&
      !(remote.approvedPrivate && privateAddresses.check(address, family === 4 ? "ipv4" : "ipv6"))))) {
    throw new ExecutorCodedError("Backup destination address denied", "HOST_POLICY_DENIED");
  }
  return isIP(host) ? undefined : `${host}:${addresses[0]!.address}`;
}

/** Keep account details, paths and access tokens in the job's read-only secret mounts. */
export function cloudSecrets(input: CloudBackupTarget): Record<string, string> {
  const { remote, targetId, folder } = CloudBackupTargetSchema.parse(input);
  const pinned = remote.provider === "drive" && remote.rootFolderId !== "root" && remote.rootFolderId !== remote.sharedDriveId;
  const base = pinned ? "" : [folder, "HostingPanel", targetId.slice(4)].filter(Boolean).join("/");
  const lines = ["[hp]", "type = alias", `remote = store:${base}`, "", "[store]", `type = ${remote.provider}`];
  const files: Record<string, string> = {};
  if ("accessToken" in remote) {
    lines.push(`token = ${JSON.stringify({ access_token: remote.accessToken, token_type: "Bearer" })}`);
    if (remote.provider === "drive") {
      lines.push(`root_folder_id = ${remote.rootFolderId}`, "skip_shortcuts = true");
      if (remote.sharedDriveId) lines.push(`team_drive = ${remote.sharedDriveId}`);
    } else if (remote.provider === "onedrive") {
      lines.push(`drive_id = ${remote.driveId}`, `drive_type = ${remote.driveType}`);
    }
  } else {
    lines.push(`user = ${remote.user}`);
    files.CLOUD_PASSWORD = remote.password;
    files.CLOUD_DNS = "nameserver 127.0.0.1\n";
    if (remote.provider === "webdav") {
      const url = new URL(remote.url);
      lines.push(`url = ${url.href}`, "vendor = other");
      files.CLOUD_ORIGIN = `${url.hostname}:${url.port || "443"}`;
    } else {
      const address = remote.port === 22 ? remote.host : `[${remote.host}]:${remote.port}`;
      files.CLOUD_HOSTS = `${address} ${remote.hostKey}\n`;
      lines.push(`host = ${remote.host}`, `port = ${remote.port}`, "known_hosts_file = /run/secrets/CLOUD_HOSTS",
        "shell_type = none", "disable_hashcheck = true");
    }
  }
  files.CLOUD_CONFIG = lines.join("\n") + "\n";
  return files;
}

/** Never expose domain names or customer identifiers in object names. */
export function cloudRepository(segments: readonly string[]): string {
  const group = segments.at(-2) === "stacks" ? "applications" : segments.at(-2) ?? "panel";
  return `rclone:hp:${group}/${createHash("sha256").update(segments.join("/")).digest("hex")}`;
}

const SETUP = [
  "set -eu",
  "umask 077",
  "export PATH=/opt/cloud/usr/local/bin:$PATH RCLONE_CONFIG=/tmp/remote.conf",
  'cat "$CLOUD_CONFIG_FILE" > "$RCLONE_CONFIG"',
  'if [ -f /run/secrets/CLOUD_PASSWORD ]; then',
  '  pass=$(rclone obscure - < /run/secrets/CLOUD_PASSWORD)',
  '  echo "pass = $pass" >> "$RCLONE_CONFIG"',
  "  unset pass",
  "fi",
  // Refuse redirects to other origins, even to IP literals, and disable DNS after pinning.
  'if [ -f /run/secrets/CLOUD_ORIGIN ]; then',
  '  NO_PROXY=$(cat /run/secrets/CLOUD_ORIGIN)',
  '  export NO_PROXY HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1',
  "fi",
  'exec "$@"',
].join("\n");

/** Only image-mounted jobs require Docker API 1.48. */
export function withCloudTools(payload: BackupContainerCreatePayload) {
  const dns = payload.HostConfig.Binds.find((b) => b.endsWith(":/run/secrets/CLOUD_DNS:ro"));
  return {
    ...payload,
    Entrypoint: ["/bin/sh", "-c", SETUP, "cloud-job", ...(payload.Entrypoint ?? ["/entrypoint.sh"])],
    HostConfig: {
      ...payload.HostConfig,
      Binds: [...payload.HostConfig.Binds, ...(dns ? [dns.replace(":/run/secrets/CLOUD_DNS:", ":/etc/resolv.conf:")] : [])],
      Mounts: [...(payload.HostConfig.Mounts ?? []), { Type: "image", Source: RCLONE_IMAGE, Target: "/opt/cloud", ReadOnly: true }],
    },
  };
}

// A probe has a unique name, never opens a real repository and only removes its own object.
export const CLOUD_PROBE = [
  "set -eu",
  'object="hp:.checks/$HP_TEST"',
  'trap \'rclone deletefile "$object" >/dev/null 2>&1 || true\' EXIT',
  "cat /run/secrets/CLOUD_PROBE_DATA > /tmp/probe",
  'rclone copyto /tmp/probe "$object"',
  'rclone cat "$object" > /tmp/read',
  "cmp /tmp/probe /tmp/read",
  'rclone deletefile "$object"',
  "trap - EXIT",
  "rclone about store: --json 2>/dev/null || true",
].join("\n");

export function cloudQuota(stdout: string): { availableBytes?: number; totalBytes?: number } {
  try {
    const { free, total } = JSON.parse(stdout) as { free?: number; total?: number };
    return {
      ...(typeof free === "number" && Number.isSafeInteger(free) && free >= 0 ? { availableBytes: free } : {}),
      ...(typeof total === "number" && Number.isSafeInteger(total) && total > 0 ? { totalBytes: total } : {}),
    };
  } catch {
    return {};
  }
}

// No application volume is mounted here. A retry selects exactly the snapshot from the original capture.
export const SEND_CLOUD_SNAPSHOT = [
  "set -eu",
  'restic cat config --no-lock >/dev/null || { rc=$?; [ "$rc" = 10 ] || exit "$rc"; restic init --from-repo /stage --from-password-file "$RESTIC_PASSWORD_FILE" --copy-chunker-params >/dev/null; }',
  'restic copy --from-repo /stage --from-password-file "$RESTIC_PASSWORD_FILE" "$HP_SNAP" >/dev/null',
  'restic snapshots --json --tag "$HP_SOURCE"',
].join("\n");
