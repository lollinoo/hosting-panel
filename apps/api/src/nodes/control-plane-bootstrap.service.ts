import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { Inject, Injectable } from "@nestjs/common";
import {
  ControlPlaneBootstrapInfoDtoSchema,
  type ControlPlaneBootstrapInfoDto,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_CLUSTER_WIREGUARD_LISTEN_PORT,
  DEFAULT_CLUSTER_WIREGUARD_MTU,
  asc,
  clusters,
  eq,
  hosts,
  type DatabaseClient,
} from "@hosting-panel/database";
import { sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_CANDIDATES = [
  path.resolve(MODULE_DIR, "../../../.."),
  path.resolve(MODULE_DIR, "../../.."),
  "/opt/hosting-panel/current",
];

// Official public Let's Encrypt Staging Root CA certificates (non-secret public trust anchors).
const LETSENCRYPT_STAGING_ROOT_X1_PEM = `-----BEGIN CERTIFICATE-----
MIIFmDCCA4CgAwIBAgIQU9C87nMpOIFKYpfvOHFHFDANBgkqhkiG9w0BAQsFADBm
MQswCQYDVQQGEwJVUzEzMDEGA1UEChMqKFNUQUdJTkcpIEludGVybmV0IFNlY3Vy
aXR5IFJlc2VhcmNoIEdyb3VwMSIwIAYDVQQDExkoU1RBR0lORykgUHJldGVuZCBQ
ZWFyIFgxMB4XDTE1MDYwNDExMDQzOFoXDTM1MDYwNDExMDQzOFowZjELMAkGA1UE
BhMCVVMxMzAxBgNVBAoTKihTVEFHSU5HKSBJbnRlcm5ldCBTZWN1cml0eSBSZXNl
YXJjaCBHcm91cDEiMCAGA1UEAxMZKFNUQUdJTkcpIFByZXRlbmQgUGVhciBYMTCC
AiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBALbagEdDTa1QgGBWSYkyMhsc
ZXENOBaVRTMX1hceJENgsL0Ma49D3MilI4KS38mtkmdF6cPWnL++fgehT0FbRHZg
jOEr8UAN4jH6omjrbTD++VZneTsMVaGamQmDdFl5g1gYaigkkmx8OiCO68a4QXg4
wSyn6iDipKP8utsE+x1E28SA75HOYqpdrk4HGxuULvlr03wZGTIf/oRt2/c+dYmD
oaJhge+GOrLAEQByO7+8+vzOwpNAPEx6LW+crEEZ7eBXih6VP19sTGy3yfqK5tPt
TdXXCOQMKAp+gCj/VByhmIr+0iNDC540gtvV303WpcbwnkkLYC0Ft2cYUyHtkstO
fRcRO+K2cZozoSwVPyB8/J9RpcRK3jgnX9lujfwA/pAbP0J2UPQFxmWFRQnFjaq6
rkqbNEBgLy+kFL1NEsRbvFbKrRi5bYy2lNms2NJPZvdNQbT/2dBZKmJqxHkxCuOQ
FjhJQNeO+Njm1Z1iATS/3rts2yZlqXKsxQUzN6vNbD8KnXRMEeOXUYvbV4lqfCf8
mS14WEbSiMy87GB5S9ucSV1XUrlTG5UGcMSZOBcEUpisRPEmQWUOTWIoDQ5FOia/
GI+Ki523r2ruEmbmG37EBSBXdxIdndqrjy+QVAmCebyDx9eVEGOIpn26bW5LKeru
mJxa/CFBaKi4bRvmdJRLAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNVHRMB
Af8EBTADAQH/MB0GA1UdDgQWBBS182Xy/rAKkh/7PH3zRKCsYyXDFDANBgkqhkiG
9w0BAQsFAAOCAgEAncDZNytDbrrVe68UT6py1lfF2h6Tm2p8ro42i87WWyP2LK8Y
nLHC0hvNfWeWmjZQYBQfGC5c7aQRezak+tHLdmrNKHkn5kn+9E9LCjCaEsyIIn2j
qdHlAkepu/C3KnNtVx5tW07e5bvIjJScwkCDbP3akWQixPpRFAsnP+ULx7k0aO1x
qAeaAhQ2rgo1F58hcflgqKTXnpPM02intVfiVVkX5GXpJjK5EoQtLceyGOrkxlM/
sTPq4UrnypmsqSagWV3HcUlYtDinc+nukFk6eR4XkzXBbwKajl0YjztfrCIHOn5Q
CJL6TERVDbM/aAPly8kJ1sWGLuvvWYzMYgLzDul//rUF10gEMWaXVZV51KpS9DY/
5CunuvCXmEQJHo7kGcViT7sETn6Jz9KOhvYcXkJ7po6d93A/jy4GKPIPnsKKNEmR
xUuXY4xRdh45tMJnLTUDdC9FIU0flTeO9/vNpVA8OPU1i14vCz+MU8KX1bV3GXm/
fxlB7VBBjX9v5oUep0o/j68R/iDlCOM4VVfRa8gX6T2FU7fNdatvGro7uQzIvWof
gN9WUwCbEMBy/YhBSrXycKA8crgGg3x1mIsopn88JKwmMBa68oS7EHM9w7C4y71M
7DiA+/9Qdp9RBWJpTS9i/mDnJg1xvo8Xz49mrrgfmcAXTCJqXi24NatI3Oc=
-----END CERTIFICATE-----
`;

const LETSENCRYPT_STAGING_ROOT_X2_PEM = `-----BEGIN CERTIFICATE-----
MIICTjCCAdSgAwIBAgIRAIPgc3k5LlLVLtUUvs4K/QcwCgYIKoZIzj0EAwMwaDEL
MAkGA1UEBhMCVVMxMzAxBgNVBAoTKihTVEFHSU5HKSBJbnRlcm5ldCBTZWN1cml0
eSBSZXNlYXJjaCBHcm91cDEkMCIGA1UEAxMbKFNUQUdJTkcpIEJvZ3VzIEJyb2Nj
b2xpIFgyMB4XDTIwMDkwNDAwMDAwMFoXDTQwMDkxNzE2MDAwMFowaDELMAkGA1UE
BhMCVVMxMzAxBgNVBAoTKihTVEFHSU5HKSBJbnRlcm5ldCBTZWN1cml0eSBSZXNl
YXJjaCBHcm91cDEkMCIGA1UEAxMbKFNUQUdJTkcpIEJvZ3VzIEJyb2Njb2xpIFgy
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAEOvS+w1kCzAxYOJbA06Aw0HFP2tLBLKPo
FQqR9AMskl1nC2975eQqycR+ACvYelA8rfwFXObMHYXJ23XLB+dAjPJVOJ2OcsjT
VqO4dcDWu+rQ2VILdnJRYypnV1MMThVxo0IwQDAOBgNVHQ8BAf8EBAMCAQYwDwYD
VR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQU3tGjWWQOwZo2o0busBB2766XlWYwCgYI
KoZIzj0EAwMDaAAwZQIwRcp4ZKBsq9XkUuN8wfX+GEbY1N5nmCRc8e80kUkuAefo
uc2j3cICeXo1cOybQ1iWAjEA3Ooawl8eQyR4wrjCofUE8h44p0j7Yl/kBlJZT8+9
vbtH7QiVzeKCOTQPINyRql6P
-----END CERTIFICATE-----
`;

export interface ControlPlaneTlsPinResult {
  readonly tlsPinRequired: boolean;
  readonly tlsCaFingerprintSha256: string | null;
  readonly tlsCaCertPem: string | null;
}

function derToPem(der: Buffer): string {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

function certSha256Hex(pem: string): string {
  return new X509Certificate(pem).fingerprint256.replace(/:/g, "").toLowerCase();
}

function selectStagingRootForChain(
  chainPems: readonly string[],
  issuerSummary: string,
): string | null {
  if (!issuerSummary.includes("(STAGING)")) {
    return null;
  }
  const topPem = chainPems.at(-1);
  if (topPem) {
    try {
      const topCert = new X509Certificate(topPem);
      for (const rootPem of [LETSENCRYPT_STAGING_ROOT_X1_PEM, LETSENCRYPT_STAGING_ROOT_X2_PEM]) {
        const rootCert = new X509Certificate(rootPem);
        if (topCert.checkIssued(rootCert)) {
          return rootPem;
        }
      }
    } catch {
      // Fall back to issuer CN match below
    }
  }
  if (/Bogus Broccoli X2|\bE[5-9]\b/.test(issuerSummary)) {
    return LETSENCRYPT_STAGING_ROOT_X2_PEM;
  }
  return LETSENCRYPT_STAGING_ROOT_X1_PEM;
}

function probeLocalHttpsTls(
  connectHost: string,
  port: number,
  servername: string,
  rejectUnauthorized: boolean,
): Promise<{ readonly authorized: boolean; readonly chainPems: string[]; readonly issuerSummary: string }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: connectHost,
      port,
      servername,
      rejectUnauthorized,
      timeout: 3_000,
    });

    const finishError = (err: Error) => {
      socket.destroy();
      reject(err);
    };

    socket.once("timeout", () => finishError(new Error("TLS probe timed out")));
    socket.once("error", finishError);
    socket.once("secureConnect", () => {
      try {
        const authorized = socket.authorized;
        const chainPems: string[] = [];
        const issuerParts: string[] = [];
        const seen = new Set<string>();
        let current = socket.getPeerCertificate(true);
        while (current && current.raw && current.raw.length > 0) {
          const fp = current.fingerprint256 || current.raw.toString("hex");
          if (seen.has(fp)) break;
          seen.add(fp);
          chainPems.push(derToPem(current.raw));
          const pushField = (v: string | string[] | undefined): void => {
            if (typeof v === "string") issuerParts.push(v);
            else if (Array.isArray(v)) issuerParts.push(...v);
          };
          // Exclude subject.CN so a panel hostname containing "e5".."e9" never triggers ECDSA root selection.
          pushField(current.issuer?.CN);
          pushField(current.issuer?.O);
          if (!current.issuerCertificate || current.issuerCertificate === current) break;
          current = current.issuerCertificate;
        }
        socket.end();
        resolve({
          authorized,
          chainPems,
          issuerSummary: issuerParts.join(" | "),
        });
      } catch (err) {
        finishError(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

@Injectable()
export class ControlPlaneBootstrapService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
  ) {}

  public resolveInstallRoot(): string {
    for (const candidate of REPO_ROOT_CANDIDATES) {
      if (existsSync(path.join(candidate, "infra/linux/bootstrap-worker.sh"))) {
        return candidate;
      }
    }
    return REPO_ROOT_CANDIDATES[0]!;
  }

  public async readBootstrapWorkerScript(): Promise<string> {
    const scriptPath = path.join(this.resolveInstallRoot(), "infra/linux/bootstrap-worker.sh");
    return readFile(scriptPath, "utf8");
  }

  public async readReleaseVersion(): Promise<string> {
    const root = this.resolveInstallRoot();
    try {
      const ver = (await readFile(path.join(root, "VERSION"), "utf8")).trim();
      if (/^\d+\.\d+\.\d+$/.test(ver)) {
        return ver;
      }
    } catch {
      // Fall back to package.json in dev checkouts
    }
    try {
      const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
        readonly version?: unknown;
      };
      if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
        return pkg.version.trim();
      }
    } catch {
      // Ignore
    }
    return "latest";
  }

  public async resolveControlPlanePublicUrl(fallbackOrigin?: string): Promise<string> {
    const envUrl = process.env["HP_CONTROL_PLANE_PUBLIC_URL"]?.trim();
    if (envUrl && /^https?:\/\/[^/\s]+/i.test(envUrl)) {
      return envUrl.replace(/\/+$/, "");
    }
    const panelHostname = process.env["HP_PANEL_HOSTNAME"]?.trim();
    if (panelHostname) {
      return `https://${panelHostname}`;
    }
    try {
      const [firstHost] = await this.dbClient.db
        .select({ hostname: hosts.hostname })
        .from(hosts)
        .orderBy(asc(hosts.createdAt))
        .limit(1);
      if (firstHost?.hostname && firstHost.hostname.includes(".")) {
        return `https://${firstHost.hostname}`;
      }
    } catch {
      // Ignore DB fallback errors
    }
    if (fallbackOrigin && /^https?:\/\/[^/\s]+/i.test(fallbackOrigin)) {
      return fallbackOrigin.replace(/\/+$/, "");
    }
    return "https://control-plane.example.com";
  }

  public async inspectControlPlaneTlsPin(controlPlaneUrl: string): Promise<ControlPlaneTlsPinResult> {
    const explicitCaFile = process.env["HP_NODE_TLS_CA_FILE"]?.trim();
    if (explicitCaFile) {
      try {
        const pem = (await readFile(explicitCaFile, "utf8")).trim() + "\n";
        return {
          tlsPinRequired: true,
          tlsCaFingerprintSha256: certSha256Hex(pem),
          tlsCaCertPem: pem,
        };
      } catch {
        // Fall through to live TLS probe
      }
    }

    let parsed: URL;
    try {
      parsed = new URL(controlPlaneUrl);
    } catch {
      return { tlsPinRequired: false, tlsCaFingerprintSha256: null, tlsCaCertPem: null };
    }
    if (parsed.protocol !== "https:") {
      return { tlsPinRequired: false, tlsCaFingerprintSha256: null, tlsCaCertPem: null };
    }

    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
    const servername = parsed.hostname;
    // Probe loopback ingress (hp_ingress_proxy on :443) first so no outbound traffic leaves the host.
    try {
      const probe = await probeLocalHttpsTls("127.0.0.1", port, servername, false);
      if (probe.authorized) {
        return { tlsPinRequired: false, tlsCaFingerprintSha256: null, tlsCaCertPem: null };
      }
      const stagingRoot = selectStagingRootForChain(probe.chainPems, probe.issuerSummary);
      const chosenPem = stagingRoot ?? probe.chainPems.at(-1) ?? null;
      if (!chosenPem) {
        return { tlsPinRequired: false, tlsCaFingerprintSha256: null, tlsCaCertPem: null };
      }
      return {
        tlsPinRequired: true,
        tlsCaFingerprintSha256: certSha256Hex(chosenPem),
        tlsCaCertPem: chosenPem,
      };
    } catch {
      return { tlsPinRequired: false, tlsCaFingerprintSha256: null, tlsCaCertPem: null };
    }
  }

  public async getBootstrapInfo(fallbackOrigin?: string): Promise<ControlPlaneBootstrapInfoDto> {
    const [controlPlaneUrl, releaseVersion] = await Promise.all([
      this.resolveControlPlanePublicUrl(fallbackOrigin),
      this.readReleaseVersion(),
    ]);
    const tlsPin = await this.inspectControlPlaneTlsPin(controlPlaneUrl);
    let wireguardUdpPort = DEFAULT_CLUSTER_WIREGUARD_LISTEN_PORT;
    let wireguardMtu = DEFAULT_CLUSTER_WIREGUARD_MTU;
    try {
      const [defaultCluster] = await this.dbClient.db
        .select({
          wireguardListenPort: clusters.wireguardListenPort,
          wireguardMtu: clusters.wireguardMtu,
        })
        .from(clusters)
        .where(eq(clusters.id, DEFAULT_CLUSTER_ID))
        .limit(1);
      if (defaultCluster) {
        wireguardUdpPort = Number(defaultCluster.wireguardListenPort);
        wireguardMtu = Number(defaultCluster.wireguardMtu);
      }
    } catch (err) {
      console.warn(
        JSON.stringify({
          component: "hp-api",
          event: "bootstrap_info_cluster_lookup_failed",
          clusterId: DEFAULT_CLUSTER_ID,
          error: sanitizePublicErrorMessage(
            err instanceof Error ? err.message : "Cluster WireGuard lookup failed",
          ),
        }),
      );
    }
    return ControlPlaneBootstrapInfoDtoSchema.parse({
      controlPlaneUrl,
      releaseVersion,
      tlsPinRequired: tlsPin.tlsPinRequired,
      tlsCaFingerprintSha256: tlsPin.tlsCaFingerprintSha256,
      tlsCaCertPem: tlsPin.tlsCaCertPem,
      bootstrapScriptPath: "/v1/nodes/bootstrap-script",
      wireguardUdpPort,
      wireguardMtu,
    });
  }
}
