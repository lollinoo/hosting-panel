import { z } from "zod";
import { APP_TEMPLATE_LIMITS, AppStackKeySchema, AppStackVolumeMountSchema } from "./limits.js";

export const AppVolumeBackupSchema = z.enum(["stop", "files", "mariadb"]);
export const AppVolumeSchema = z.object({ key: AppStackKeySchema, backup: AppVolumeBackupSchema.optional() }).strict();
export type AppVolume = z.infer<typeof AppVolumeSchema>;

export const APP_MARIADB_BACKUP_GRANTS = {
  name: "MARIADB_HEALTHCHECK_GRANTS",
  value: "RELOAD,PROCESS,LOCK TABLES,BINLOG MONITOR",
} as const;

const MARIADB_DIGEST = "sha256:4aaf88b3106382c8c18e49f0cec60267be618fc22f858c4503afb2a2555afed3";
const MARIADB_IMAGES = new Set([`mariadb@${MARIADB_DIGEST}`, `docker.io/library/mariadb@${MARIADB_DIGEST}`]);
const FILE_IMAGES = new Set(["wordpress", "docker.io/library/wordpress", "nginxinc/nginx-unprivileged"]);

interface Owner {
  readonly image: string | { readonly name: string; readonly digest: string };
  readonly volumes: readonly z.infer<typeof AppStackVolumeMountSchema>[];
  readonly environment: readonly { readonly name: string; readonly value?: string }[];
}

/** Validate the same image and mount constraints in a template and in its executable plan. */
export function appVolumeBackupProblem(volume: AppVolume, components: readonly Owner[]): string | null {
  if (!volume.backup || volume.backup === "stop") return null;
  const owners = components.filter((c) => c.volumes.some((m) => m.volumeKey === volume.key));
  if (volume.backup === "files") {
    return owners.length > 0 && owners.every((c) => FILE_IMAGES.has(typeof c.image === "string" ? c.image.split("@")[0]! : c.image.name))
      ? null
      : "Live files require a WordPress or unprivileged nginx volume.";
  }
  const [owner] = owners;
  const [mount] = owner?.volumes ?? [];
  if (!owner || owners.length !== 1 || owner.volumes.length !== 1 || mount?.containerPath !== "/var/lib/mysql" || mount.readOnly) {
    return "MariaDB needs its own single writable data volume at /var/lib/mysql.";
  }
  const image = typeof owner.image === "string" ? owner.image : `${owner.image.name}@${owner.image.digest}`;
  if (!MARIADB_IMAGES.has(image)) return "Live database backups require the approved MariaDB image digest.";
  const grants = owner.environment.find((entry) => entry.name === APP_MARIADB_BACKUP_GRANTS.name);
  if (typeof owner.image === "string") {
    if (grants?.value !== APP_MARIADB_BACKUP_GRANTS.value) return "The MariaDB backup grants are missing.";
  } else if (grants || owner.environment.length >= APP_TEMPLATE_LIMITS.environment) {
    return "Reserve one environment entry for the MariaDB backup grants.";
  }
  return null;
}

/** All present volumes must match the applied plan, including volumes retained across upgrades. */
export function appStackCanCopyLive(plan: { readonly volumes: readonly AppVolume[] }, keys: readonly string[]): boolean {
  return keys.length > 0 && keys.length === plan.volumes.length &&
    plan.volumes.every((v) => (v.backup === "files" || v.backup === "mariadb") && keys.includes(v.key));
}
