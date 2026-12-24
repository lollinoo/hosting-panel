import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { RESTIC_IMAGE, type ArchiveImport, type BackupsIpcRequest } from "@hosting-panel/contracts";
import { BACKUP_DISK_FREE_FLOOR_BYTES, buildBackupHostConfig, type BackupContainerSpec } from "./backup-jobs.js";
import { ExecutorCodedError } from "./traefik-config.js";

const denied = () => new ExecutorCodedError("Archive refused", "VALIDATION_ERROR");
type Chunk = Extract<BackupsIpcRequest, { action: "archiveUpload" }>;

// Each worker accepts one sequential stream per authenticated upload. Only complete verified files can be claimed.
export class ArchiveUploads {
  private readonly busy = new Set<string>();
  private readonly expiry = new Map<string, NodeJS.Timeout>();
  constructor(private readonly root: string) {}

  private file(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw denied();
    return path.join(this.root, id);
  }

  private expire(file: string) {
    clearTimeout(this.expiry.get(file));
    this.expiry.set(file, setTimeout(() => {
      this.expiry.delete(file);
      void unlink(file).catch(() => undefined);
    }, 3_600_000).unref());
  }

  async append(req: Chunk) {
    const file = this.file(req.uploadId);
    if (this.busy.has(file)) throw denied();
    this.busy.add(file);
    try {
      const bytes = Buffer.from(req.dataBase64, "base64");
      const disk = await statfs(this.root);
      if (!bytes.length || req.offset + bytes.length > 2 ** 31 ||
        disk.bavail * disk.bsize < BACKUP_DISK_FREE_FLOOR_BYTES + bytes.length) throw denied();
      const flags = constants.O_NOFOLLOW | constants.O_RDWR | (req.offset ? 0 : constants.O_CREAT | constants.O_TRUNC);
      const handle = await open(file, flags, 0o600);
      this.expire(file);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size !== req.offset || info.nlink !== 1) throw denied();
        if ((await handle.write(bytes, 0, bytes.length, req.offset)).bytesWritten !== bytes.length) throw denied();
        if (!req.last) return { verified: false };
        const hash = createHash("sha256");
        for await (const data of handle.createReadStream({ start: 0, autoClose: false })) hash.update(data);
        if (hash.digest("hex") !== req.digest) throw denied();
        await rename(file, file + "." + req.digest);
        clearTimeout(this.expiry.get(file));
        this.expiry.delete(file);
        this.expire(file + "." + req.digest);
        return { verified: true };
      } finally {
        await handle.close();
      }
    } finally {
      this.busy.delete(file);
    }
  }

  async claim(input: ArchiveImport, jobId: string) {
    const file = this.file(input.uploadId) + "." + input.digest;
    if (!this.expiry.has(file) || !/^op_[0-9a-f]{32}(-t2)?$/.test(jobId)) throw denied();
    const dest = path.join(this.root, jobId);
    await rename(file, dest);
    clearTimeout(this.expiry.get(file));
    this.expiry.delete(file);
    return dest;
  }
}

// No network, repository secrets or live volume during extraction.
export function unpackJob(jobId: string, file: string, volume: string, stack: boolean,
  labels: Readonly<Record<string, string>>): BackupContainerSpec {
  // Input is digest-bound to our exporter. Budget block rounding and metadata per entry as well as payload.
  const listing = stack
    ? "tar -tvf /input | awk '$1 !~ /^[-d]/ || $3 !~ /^[0-9]+$/ {exit 1} {sum+=$3} END {printf \"%.0f %d\\n\",sum,NR}'"
    : "unzip -ql /input | tail -n 1 | awk '$1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ {exit 1} {print $1,$2}'";
  const script = [
    "set -eu -o pipefail",
    "cd /unpack",
    `stats=$(${listing})`,
    "set -- $stats",
    '[ "$#" -eq 2 ] && [ "$1" -le 2147483648 ] && [ "$2" -gt 0 ] && [ "$2" -le 250000 ] || exit 75',
    'need=$(( ($1+1023)/1024 + $2*8 ))',
    "free=$(df -Pk /unpack | awk 'NR==2 {print $4}')",
    `[ "$free" -ge "$((need + ${BACKUP_DISK_FREE_FLOOR_BYTES / 1024}))" ] || exit 75`,
    stack ? "tar -xpf /input" : "unzip -q /input",
    'test -z "$(find . ! -type d ! -type f -print -quit)"',
    ...(stack ? [] : ['test -d files', 'test -z "$(find . -mindepth 1 -maxdepth 1 ! -name files ! -name databases -print -quit)"']),
    'echo "$need"',
  ].join("\n");
  const host = { ...buildBackupHostConfig("none", [file + ":/input:ro", volume + ":/unpack"]),
    CapAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"] };
  return {
    containerName: "hp_bk_" + jobId + "_unpack",
    payload: { Image: RESTIC_IMAGE, User: "0:0", Env: [], Labels: labels,
      Entrypoint: ["/bin/sh", "-c", script], HostConfig: host },
  };
}
