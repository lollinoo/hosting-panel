import type { ControlPlaneBootstrapInfoDto, NodeRole } from "@hosting-panel/contracts";

function encodeBase64Utf8(text: string): string {
  if (typeof globalThis.btoa === "function") {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return globalThis.btoa(binary);
  }
  return Buffer.from(text, "utf8").toString("base64");
}

export interface BuildEnrollCommandOptions {
  readonly roles?: readonly NodeRole[];
  readonly bootstrapInfo?: ControlPlaneBootstrapInfoDto | null;
}

export function buildEnrollCommand(
  controlPlaneUrl: string,
  token: string,
  options?: BuildEnrollCommandOptions,
): string {
  const base = controlPlaneUrl.trim().replace(/\/+$/, "");
  const scriptUrl = `${base}/v1/nodes/bootstrap-script`;
  const rolesFlag =
    options?.roles && options.roles.length > 0 ? ` --roles ${options.roles.join(",")}` : "";
  const info = options?.bootstrapInfo;
  const versionFlag =
    info?.releaseVersion && /^\d+\.\d+\.\d+$/.test(info.releaseVersion)
      ? ` --version ${info.releaseVersion}`
      : "";

  if (info?.tlsPinRequired && info.tlsCaCertPem && info.tlsCaFingerprintSha256) {
    const caB64 = encodeBase64Utf8(info.tlsCaCertPem);
    return (
      `CA="$(mktemp)" && trap 'rm -f -- "$CA"' EXIT && ` +
      `printf '%s' '${caB64}' | base64 -d > "$CA" && ` +
      `curl -fsSL --cacert "$CA" ${scriptUrl} | ` +
      `sudo bash -s -- --control-plane-url ${base} --token ${token}${rolesFlag}${versionFlag} ` +
      `--ca-cert "$CA" --ca-sha256 ${info.tlsCaFingerprintSha256}`
    );
  }

  return `curl -fsSL ${scriptUrl} | sudo bash -s -- --control-plane-url ${base} --token ${token}${rolesFlag}${versionFlag}`;
}
