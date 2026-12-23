export const VOLUME_SUFFIX_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;

export const FORBIDDEN_CONTAINER_MOUNT_TARGETS = [
  "/",
  "/etc",
  "/var/run",
  "/proc",
  "/sys",
  "/root",
  "/boot",
  "/dev",
  "/run/hosting-panel",
  "/run/secrets",
] as const;

export interface ServiceVolumeMountSpec {
  readonly volumeSuffix: string;
  readonly containerPath: string;
  readonly readOnly?: boolean;
}

export function validateServiceVolumeMount(
  mount: ServiceVolumeMountSpec,
): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
  if (!VOLUME_SUFFIX_PATTERN.test(mount.volumeSuffix)) {
    return {
      valid: false,
      reason: `Invalid volumeSuffix '${mount.volumeSuffix}': must match ${String(VOLUME_SUFFIX_PATTERN)}`,
    };
  }

  const rawPath = mount.containerPath;
  if (!rawPath || !rawPath.startsWith("/")) {
    return {
      valid: false,
      reason: `Invalid containerPath '${rawPath}': must be an absolute path starting with '/'`,
    };
  }

  if (rawPath.includes("..") || /[\0\r\n:]/.test(rawPath)) {
    return {
      valid: false,
      reason: `Unsafe containerPath '${rawPath}': path traversal or control/delimiter characters are forbidden`,
    };
  }

  const normalized = rawPath.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
  if (normalized === "/") {
    return {
      valid: false,
      reason: "Unsafe containerPath '/': mounting root filesystem is forbidden",
    };
  }

  for (const forbidden of FORBIDDEN_CONTAINER_MOUNT_TARGETS) {
    if (forbidden === "/") {
      continue;
    }
    if (normalized === forbidden || normalized.startsWith(`${forbidden}/`)) {
      return {
        valid: false,
        reason: `Unsafe containerPath '${rawPath}': target '${forbidden}' is protected by host policy`,
      };
    }
  }

  return { valid: true };
}
