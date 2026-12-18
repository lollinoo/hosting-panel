import {
  NODE_NETWORK_EXPOSURES,
  NODE_ROLES,
  isPublicRoutableIpv4,
  type ControlPlaneBootstrapInfoDto,
  type NodeNetworkExposure,
  type NodeRole,
} from "@hosting-panel/contracts";

function encodeBase64Utf8(text: string): string {
  if (typeof globalThis.btoa === "function") {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return globalThis.btoa(binary);
  }
  return Buffer.from(text, "utf8").toString("base64");
}

const DEFAULT_WIREGUARD_PORT = 51820;
const ALLOWED_ROLES: ReadonlySet<string> = new Set(NODE_ROLES);
const ALLOWED_NETWORK_EXPOSURES: ReadonlySet<string> = new Set(NODE_NETWORK_EXPOSURES);
const SHELL_UNSAFE_PATTERN = /[\s'"`$\\;|&<>()]/;
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

function hasUnsafeShellChars(value: string): boolean {
  if (SHELL_UNSAFE_PATTERN.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface BuildEnrollCommandOptions {
  readonly roles?: readonly NodeRole[];
  readonly bootstrapInfo?: ControlPlaneBootstrapInfoDto | null;
  readonly networkExposure?: NodeNetworkExposure;
  readonly publicIpv4?: string;
  readonly wireguardListenPort?: number;
}

function validateControlPlaneOrigin(rawUrl: string): string {
  const base = rawUrl.trim().replace(/\/+$/, "");
  if (base.length === 0 || hasUnsafeShellChars(base)) {
    throw new Error("Invalid control plane URL for enrollment command");
  }
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error("Invalid control plane URL for enrollment command");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.pathname !== "/" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw new Error("Invalid control plane URL for enrollment command");
  }
  return base;
}

export function buildEnrollCommand(
  controlPlaneUrl: string,
  token: string,
  options?: BuildEnrollCommandOptions,
): string {
  const base = validateControlPlaneOrigin(controlPlaneUrl);
  const trimmedToken = token.trim();
  if (!TOKEN_PATTERN.test(trimmedToken) || trimmedToken.startsWith("-")) {
    throw new Error("Invalid enrollment token for enrollment command");
  }

  const scriptUrl = `${base}/v1/nodes/bootstrap-script`;

  const validRoles: NodeRole[] = [];
  if (options?.roles) {
    for (const role of options.roles) {
      if (ALLOWED_ROLES.has(role) && !validRoles.includes(role)) {
        validRoles.push(role);
      }
    }
  }
  const rolesFlag = validRoles.length > 0 ? ` --roles ${validRoles.join(",")}` : "";

  const info = options?.bootstrapInfo;
  const versionFlag =
    info?.releaseVersion && /^\d+\.\d+\.\d+$/.test(info.releaseVersion)
      ? ` --version ${info.releaseVersion}`
      : "";
  const exposureFlag =
    options?.networkExposure && ALLOWED_NETWORK_EXPOSURES.has(options.networkExposure)
      ? ` --network-exposure ${options.networkExposure}`
      : "";
  const trimmedPublicIpv4 = options?.publicIpv4?.trim() ?? "";
  const publicIpv4Flag =
    trimmedPublicIpv4.length > 0 && isPublicRoutableIpv4(trimmedPublicIpv4)
      ? ` --public-ipv4 ${trimmedPublicIpv4}`
      : "";
  const wgPort = options?.wireguardListenPort;
  const wgPortFlag =
    typeof wgPort === "number" &&
    Number.isInteger(wgPort) &&
    wgPort >= 1024 &&
    wgPort <= 65535 &&
    wgPort !== DEFAULT_WIREGUARD_PORT
      ? ` --wg-port ${wgPort}`
      : "";

  const extraFlags = `${rolesFlag}${versionFlag}${exposureFlag}${publicIpv4Flag}${wgPortFlag}`;

  if (info?.tlsPinRequired && info.tlsCaCertPem && info.tlsCaFingerprintSha256) {
    const fingerprint = info.tlsCaFingerprintSha256.trim();
    if (!SHA256_HEX_PATTERN.test(fingerprint)) {
      throw new Error("Invalid TLS CA fingerprint for enrollment command");
    }
    const caB64 = encodeBase64Utf8(info.tlsCaCertPem);
    return (
      `CA="$(mktemp)" && trap 'rm -f -- "$CA"' EXIT && ` +
      `printf '%s' '${caB64}' | base64 -d > "$CA" && ` +
      `curl -fsSL --cacert "$CA" ${scriptUrl} | ` +
      `sudo bash -s -- --control-plane-url ${base} --token ${trimmedToken}${extraFlags} ` +
      `--ca-cert "$CA" --ca-sha256 ${fingerprint}`
    );
  }

  return `curl -fsSL ${scriptUrl} | sudo bash -s -- --control-plane-url ${base} --token ${trimmedToken}${extraFlags}`;
}
