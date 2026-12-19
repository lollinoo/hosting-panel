#!/usr/bin/env bash
# ==============================================================================
# Hosting Panel — Worker Node Enrollment Script (ADR-0048 / ADR-0049)
# Enrolls a worker/edge/data Linux node with the central Control Plane using a
# single-use enrollment token, generating Ed25519 + WireGuard keys (0600) and
# configuring outbound tunnel credentials in /etc/hosting-panel/node.env
# without opening any inbound Docker Engine or IPC ports.
# ==============================================================================
set -euo pipefail
umask 077

DRY_RUN=0
CONTROL_PLANE_URL=""
ENROLLMENT_TOKEN="${HP_ENROLLMENT_TOKEN:-}"
unset HP_ENROLLMENT_TOKEN 2>/dev/null || true
NODE_HOSTNAME=""
NODE_IPV4=""
NODE_NETWORK_EXPOSURE=""
NODE_PRIVATE_IPV4=""
NODE_PUBLIC_IPV4=""
CA_CERT_SRC=""
CA_CERT_SHA256=""

usage() {
  cat <<'EOF'
Usage: enroll-worker.sh --control-plane-url <url> --token <token>
                        [--hostname <fqdn>] [--ipv4 <addr>]
                        [--network-exposure <public-direct|nat-outbound|nat-port-forwarded>]
                        [--public-ipv4 <addr>]
                        [--ca-cert <path>] [--ca-sha256 <hex>]
                        [--dry-run] [--help]

Options:
  --control-plane-url <url>  Base URL of the Control Plane API (http:// or https://).
  --token <token>            Single-use node enrollment token (or pass via HP_ENROLLMENT_TOKEN env).
  --hostname <fqdn>          Worker hostname reported on enrollment (default: hostname -f).
  --ipv4 <addr>              Worker IPv4 address (auto-detected if omitted).
  --network-exposure <mode>  Network exposure mode: public-direct, nat-outbound, or nat-port-forwarded
                             (auto-detected from --ipv4 and --public-ipv4 when omitted).
  --public-ipv4 <addr>       Publicly routable IPv4 address (required for nat-port-forwarded).
  --ca-cert <path>           Pinned PEM certificate/CA for staging or private Control Plane TLS.
  --ca-sha256 <hex>          Expected 64-hex SHA-256 fingerprint of --ca-cert (X.509 DER).
  --dry-run                  Validate inputs, generate ephemeral keys in a temp dir,
                             and print planned actions without modifying /etc/hosting-panel
                             or calling the Control Plane.
  --help, -h                 Show this help message.
EOF
}

log_info() {
  printf '[INFO] %s\n' "$*"
}

log_dry() {
  printf '[DRY-RUN] %s\n' "$*"
}

die() {
  local code="$1"
  shift
  printf '[ERROR] %s\n' "$*" >&2
  exit "${code}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --control-plane-url)
      [[ $# -ge 2 ]] || die 2 "--control-plane-url requires a value"
      CONTROL_PLANE_URL="$2"
      shift 2
      ;;
    --token)
      [[ $# -ge 2 ]] || die 2 "--token requires a value"
      ENROLLMENT_TOKEN="$2"
      shift 2
      ;;
    --hostname)
      [[ $# -ge 2 ]] || die 2 "--hostname requires a value"
      NODE_HOSTNAME="$2"
      shift 2
      ;;
    --ipv4)
      [[ $# -ge 2 ]] || die 2 "--ipv4 requires a value"
      NODE_IPV4="$2"
      shift 2
      ;;
    --network-exposure)
      [[ $# -ge 2 ]] || die 2 "--network-exposure requires a value"
      NODE_NETWORK_EXPOSURE="$2"
      shift 2
      ;;
    --public-ipv4)
      [[ $# -ge 2 ]] || die 2 "--public-ipv4 requires a value"
      NODE_PUBLIC_IPV4="$2"
      shift 2
      ;;
    --ca-cert)
      [[ $# -ge 2 ]] || die 2 "--ca-cert requires a value"
      CA_CERT_SRC="$2"
      shift 2
      ;;
    --ca-sha256)
      [[ $# -ge 2 ]] || die 2 "--ca-sha256 requires a value"
      CA_CERT_SHA256="${2,,}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      die 2 "Unknown argument: $1"
      ;;
  esac
done

CONTROL_PLANE_URL="${CONTROL_PLANE_URL%/}"
if [[ -z "${CONTROL_PLANE_URL}" ]]; then
  die 2 "--control-plane-url is required"
fi
if [[ ! "${CONTROL_PLANE_URL}" =~ ^https?://[^[:space:]]+$ ]]; then
  die 2 "--control-plane-url must be a valid http:// or https:// URL"
fi

if [[ -z "${ENROLLMENT_TOKEN}" ]]; then
  die 2 "--token is required"
fi
if (( ${#ENROLLMENT_TOKEN} < 32 || ${#ENROLLMENT_TOKEN} > 256 )) || [[ "${ENROLLMENT_TOKEN}" =~ [[:space:]] ]]; then
  die 2 "--token must be a valid 32..256 character single-use enrollment token without whitespace"
fi

if [[ -z "${NODE_HOSTNAME}" ]]; then
  NODE_HOSTNAME="$(hostname -f 2>/dev/null || hostname 2>/dev/null || true)"
fi
if [[ -z "${NODE_HOSTNAME}" ]] || [[ ! "${NODE_HOSTNAME}" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$ ]]; then
  die 2 "Unable to determine a valid FQDN hostname; pass --hostname explicitly"
fi

is_valid_ipv4() {
  local ip="$1"
  local IFS=.
  local -a octets
  read -r -a octets <<<"${ip}"
  [[ ${#octets[@]} -eq 4 ]] || return 1
  local octet
  for octet in "${octets[@]}"; do
    [[ "${octet}" =~ ^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$ ]] || return 1
  done
  return 0
}

is_private_or_cgnat_ipv4() {
  local ip="$1"
  is_valid_ipv4 "${ip}" || return 1
  local IFS=.
  local -a octets
  read -r -a octets <<<"${ip}"
  local o1=$((10#${octets[0]}))
  local o2=$((10#${octets[1]}))
  if (( o1 == 0 || o1 == 10 || o1 == 127 || o1 >= 224 )); then
    return 0
  fi
  if (( o1 == 100 && o2 >= 64 && o2 <= 127 )); then
    return 0
  fi
  if (( o1 == 169 && o2 == 254 )); then
    return 0
  fi
  if (( o1 == 172 && o2 >= 16 && o2 <= 31 )); then
    return 0
  fi
  if (( o1 == 192 && o2 == 168 )); then
    return 0
  fi
  return 1
}

detect_ipv4() {
  local detected=""
  if command -v ip >/dev/null 2>&1; then
    detected="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1 || true)"
  fi
  if [[ -z "${detected}" ]] && command -v hostname >/dev/null 2>&1; then
    detected="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -n1 || true)"
  fi
  if [[ -z "${detected}" ]] && command -v node >/dev/null 2>&1; then
    detected="$(node --input-type=module -e '
import os from "node:os";
for (const entries of Object.values(os.networkInterfaces())) {
  for (const entry of entries ?? []) {
    if (entry.family === "IPv4" && !entry.internal) {
      console.log(entry.address);
      process.exit(0);
    }
  }
}
' 2>/dev/null || true)"
  fi
  printf '%s' "${detected}"
}

NODE_IPV4_DRY_FALLBACK=0
if [[ -z "${NODE_IPV4}" ]]; then
  NODE_IPV4="$(detect_ipv4)"
  if [[ -z "${NODE_IPV4}" && "${DRY_RUN}" -eq 1 ]]; then
    NODE_IPV4="127.0.0.1"
    NODE_IPV4_DRY_FALLBACK=1
  fi
fi
if [[ -z "${NODE_IPV4}" ]] || ! is_valid_ipv4 "${NODE_IPV4}"; then
  die 2 "Invalid or undetectable IPv4 address ('${NODE_IPV4}'); pass --ipv4 explicitly"
fi

if [[ -n "${NODE_PUBLIC_IPV4}" ]]; then
  if ! is_valid_ipv4 "${NODE_PUBLIC_IPV4}"; then
    die 2 "--public-ipv4 must be a valid IPv4 address ('${NODE_PUBLIC_IPV4}')"
  fi
  if is_private_or_cgnat_ipv4 "${NODE_PUBLIC_IPV4}"; then
    die 2 "--public-ipv4 must be a publicly routable IPv4 address, not private/CGNAT ('${NODE_PUBLIC_IPV4}')"
  fi
fi

if [[ -n "${NODE_NETWORK_EXPOSURE}" ]]; then
  case "${NODE_NETWORK_EXPOSURE}" in
    nat-port-forwarded)
      if [[ -z "${NODE_PUBLIC_IPV4}" ]]; then
        die 2 "--network-exposure nat-port-forwarded requires --public-ipv4"
      fi
      if is_private_or_cgnat_ipv4 "${NODE_IPV4}"; then
        NODE_PRIVATE_IPV4="${NODE_IPV4}"
      else
        NODE_PRIVATE_IPV4=""
      fi
      ;;
    nat-outbound)
      NODE_PRIVATE_IPV4="${NODE_IPV4}"
      NODE_PUBLIC_IPV4=""
      ;;
    public-direct)
      if [[ -z "${NODE_PUBLIC_IPV4}" ]] && is_private_or_cgnat_ipv4 "${NODE_IPV4}"; then
        if ! (( DRY_RUN == 1 && NODE_IPV4_DRY_FALLBACK == 1 )); then
          die 2 "--network-exposure public-direct requires a publicly routable --ipv4 or explicit --public-ipv4 (got '${NODE_IPV4}')"
        fi
      fi
      NODE_PRIVATE_IPV4=""
      NODE_PUBLIC_IPV4="${NODE_PUBLIC_IPV4:-${NODE_IPV4}}"
      ;;
    *)
      die 2 "--network-exposure must be one of: public-direct, nat-outbound, nat-port-forwarded"
      ;;
  esac
else
  if [[ -n "${NODE_PUBLIC_IPV4}" ]] && is_private_or_cgnat_ipv4 "${NODE_IPV4}"; then
    NODE_NETWORK_EXPOSURE="nat-port-forwarded"
    NODE_PRIVATE_IPV4="${NODE_IPV4}"
  elif is_private_or_cgnat_ipv4 "${NODE_IPV4}"; then
    NODE_NETWORK_EXPOSURE="nat-outbound"
    NODE_PRIVATE_IPV4="${NODE_IPV4}"
    NODE_PUBLIC_IPV4=""
  else
    NODE_NETWORK_EXPOSURE="public-direct"
    NODE_PRIVATE_IPV4=""
    NODE_PUBLIC_IPV4="${NODE_PUBLIC_IPV4:-${NODE_IPV4}}"
  fi
fi

if [[ -n "${CA_CERT_SHA256}" ]]; then
  [[ "${CA_CERT_SHA256}" =~ ^[0-9a-f]{64}$ ]] || die 2 "--ca-sha256 must be a 64-character hex SHA-256 digest"
  [[ -n "${CA_CERT_SRC}" ]] || die 2 "--ca-sha256 requires --ca-cert"
fi
if [[ -n "${CA_CERT_SRC}" ]]; then
  [[ -r "${CA_CERT_SRC}" ]] || die 2 "--ca-cert file not readable: ${CA_CERT_SRC}"
fi

if [[ "${DRY_RUN}" -eq 0 && "${EUID}" -ne 0 && -z "${HP_ENROLL_STATE_DIR:-}" ]]; then
  die 1 "enroll-worker.sh must run as root unless --dry-run is specified"
fi

STATE_DIR="/etc/hosting-panel"
if [[ "${EUID}" -ne 0 && -n "${HP_ENROLL_STATE_DIR:-}" ]]; then
  STATE_DIR="${HP_ENROLL_STATE_DIR}"
fi

WORK_TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf -- "${WORK_TMP_DIR}"
}
trap cleanup EXIT

if [[ "${DRY_RUN}" -eq 1 ]]; then
  TARGET_DIR="${WORK_TMP_DIR}/state"
else
  TARGET_DIR="${STATE_DIR}"
fi
mkdir -p -m 0750 "${TARGET_DIR}"

NODE_ED25519_KEY_FILE="${TARGET_DIR}/node-ed25519.key"
NODE_ED25519_PUB_FILE="${TARGET_DIR}/node-ed25519.pub"
WG_KEY_FILE="${TARGET_DIR}/wg.key"
WG_PUB_FILE="${TARGET_DIR}/wg.pub"
CP_ED25519_PUBKEY_FILE="${TARGET_DIR}/cp-ed25519.pub"
CP_TLS_CA_FILE="${TARGET_DIR}/cp-tls-ca.pem"
NODE_ENV_FILE="${TARGET_DIR}/node.env"

verify_and_stage_ca_cert() {
  local src_file="$1"
  local expected_sha="$2"
  local dst_file="$3"
  node --input-type=module -e '
import { X509Certificate } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const pem = readFileSync(process.argv[1], "utf8").trim();
const expected = (process.argv[2] || "").trim().toLowerCase();
const cert = new X509Certificate(pem);
const actual = cert.fingerprint256.replace(/:/g, "").toLowerCase();
if (expected && actual !== expected) {
  throw new Error(`Pinned Control Plane TLS CA fingerprint mismatch (expected ${expected}, got ${actual})`);
}
writeFileSync(process.argv[3], pem + "\n", { mode: 0o644 });
' "${src_file}" "${expected_sha}" "${dst_file}" || die 1 "Control Plane TLS CA certificate validation failed"
}

generate_ed25519_keypair() {
  local priv_file="$1"
  local pub_file="$2"

  if [[ -s "${priv_file}" ]]; then
    chmod 0600 "${priv_file}"
    if command -v openssl >/dev/null 2>&1; then
      openssl pkey -in "${priv_file}" -pubout -out "${pub_file}" >/dev/null 2>&1
    elif command -v node >/dev/null 2>&1; then
      node --input-type=module -e '
import { createPublicKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const pub = createPublicKey(readFileSync(process.argv[1], "utf8"));
writeFileSync(process.argv[2], pub.export({ type: "spki", format: "pem" }).toString(), { mode: 0o644 });
' "${priv_file}" "${pub_file}"
    else
      die 1 "Either openssl or node is required to derive the Node Ed25519 public key"
    fi
    chmod 0644 "${pub_file}"
    return 0
  fi

  local tmp_priv="${WORK_TMP_DIR}/node-ed25519.key.tmp"
  local tmp_pub="${WORK_TMP_DIR}/node-ed25519.pub.tmp"
  if command -v openssl >/dev/null 2>&1; then
    openssl genpkey -algorithm Ed25519 -out "${tmp_priv}" >/dev/null 2>&1
    openssl pkey -in "${tmp_priv}" -pubout -out "${tmp_pub}" >/dev/null 2>&1
  elif command -v node >/dev/null 2>&1; then
    node --input-type=module -e '
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
writeFileSync(process.argv[1], privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
writeFileSync(process.argv[2], publicKey.export({ type: "spki", format: "pem" }).toString(), { mode: 0o644 });
' "${tmp_priv}" "${tmp_pub}"
  else
    die 1 "Either openssl or node is required to generate Node Ed25519 keys"
  fi
  chmod 0600 "${tmp_priv}"
  chmod 0644 "${tmp_pub}"
  mv -f -- "${tmp_priv}" "${priv_file}"
  mv -f -- "${tmp_pub}" "${pub_file}"
  chmod 0600 "${priv_file}"
  chmod 0644 "${pub_file}"
}

generate_wireguard_keypair() {
  local priv_file="$1"
  local pub_file="$2"

  if [[ -s "${priv_file}" && -s "${pub_file}" ]]; then
    chmod 0600 "${priv_file}"
    chmod 0644 "${pub_file}"
    return 0
  fi

  local tmp_priv="${WORK_TMP_DIR}/wg.key.tmp"
  local tmp_pub="${WORK_TMP_DIR}/wg.pub.tmp"

  if command -v wg >/dev/null 2>&1; then
    wg genkey > "${tmp_priv}"
    wg pubkey < "${tmp_priv}" > "${tmp_pub}"
  elif [[ "${DRY_RUN}" -eq 1 ]] && command -v node >/dev/null 2>&1; then
    node --input-type=module -e '
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
const { privateKey, publicKey } = generateKeyPairSync("x25519");
const rawPriv = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");
const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
writeFileSync(process.argv[1], `${rawPriv}\n`, { mode: 0o600 });
writeFileSync(process.argv[2], `${rawPub}\n`, { mode: 0o644 });
' "${tmp_priv}" "${tmp_pub}"
  else
    die 1 "wireguard-tools (wg) is required to generate WireGuard keys"
  fi

  chmod 0600 "${tmp_priv}"
  chmod 0644 "${tmp_pub}"
  mv -f -- "${tmp_priv}" "${priv_file}"
  mv -f -- "${tmp_pub}" "${pub_file}"
  chmod 0600 "${priv_file}"
  chmod 0644 "${pub_file}"
}

read_host_capacity() {
  local cpu_count mem_kb storage_bytes
  cpu_count="$(nproc 2>/dev/null || printf '1')"
  [[ "${cpu_count}" =~ ^[1-9][0-9]*$ ]] || cpu_count=1
  TOTAL_CPU_MILLI=$(( cpu_count * 1000 ))

  mem_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || printf '0')"
  if [[ "${mem_kb}" =~ ^[1-9][0-9]*$ ]]; then
    TOTAL_MEMORY_BYTES="$(( mem_kb * 1024 ))"
  else
    TOTAL_MEMORY_BYTES="1073741824"
  fi

  storage_bytes="$(df -PB1 / 2>/dev/null | awk 'NR==2 { print $2 }' || printf '0')"
  if [[ "${storage_bytes}" =~ ^[1-9][0-9]*$ ]]; then
    TOTAL_STORAGE_BYTES="${storage_bytes}"
  else
    TOTAL_STORAGE_BYTES="10737418240"
  fi
}

generate_ed25519_keypair "${NODE_ED25519_KEY_FILE}" "${NODE_ED25519_PUB_FILE}"
generate_wireguard_keypair "${WG_KEY_FILE}" "${WG_PUB_FILE}"
read_host_capacity

WG_PUBLIC_KEY="$(tr -d '\r\n' < "${WG_PUB_FILE}")"
if [[ ! "${WG_PUBLIC_KEY}" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
  die 1 "Generated WireGuard public key has unexpected format"
fi

NODE_ED25519_PUBKEY_PEM="$(cat "${NODE_ED25519_PUB_FILE}")"

if ! command -v node >/dev/null 2>&1; then
  die 1 "node is required to construct and parse enrollment JSON payloads"
fi

STAGED_CA_FILE=""
if [[ -n "${CA_CERT_SRC}" ]]; then
  STAGED_CA_FILE="${WORK_TMP_DIR}/cp-tls-ca.pem"
  verify_and_stage_ca_cert "${CA_CERT_SRC}" "${CA_CERT_SHA256}" "${STAGED_CA_FILE}"
fi

ENROLL_REQUEST_FILE="${WORK_TMP_DIR}/enroll-request.json"
chmod 0600 "${ENROLL_REQUEST_FILE}" 2>/dev/null || true
ENROLLMENT_TOKEN="${ENROLLMENT_TOKEN}" \
NODE_HOSTNAME="${NODE_HOSTNAME}" \
NODE_IPV4="${NODE_IPV4}" \
NODE_NETWORK_EXPOSURE="${NODE_NETWORK_EXPOSURE}" \
NODE_PRIVATE_IPV4="${NODE_PRIVATE_IPV4}" \
NODE_PUBLIC_IPV4="${NODE_PUBLIC_IPV4}" \
WG_PUBLIC_KEY="${WG_PUBLIC_KEY}" \
NODE_ED25519_PUBKEY_PEM="${NODE_ED25519_PUBKEY_PEM}" \
TOTAL_CPU_MILLI="${TOTAL_CPU_MILLI}" \
TOTAL_MEMORY_BYTES="${TOTAL_MEMORY_BYTES}" \
TOTAL_STORAGE_BYTES="${TOTAL_STORAGE_BYTES}" \
node --input-type=module -e '
import { writeFileSync } from "node:fs";
const payload = {
  token: process.env.ENROLLMENT_TOKEN,
  hostname: process.env.NODE_HOSTNAME,
  ipv4Address: process.env.NODE_IPV4,
  networkExposure: process.env.NODE_NETWORK_EXPOSURE,
  ...(process.env.NODE_PRIVATE_IPV4 ? { privateIpv4: process.env.NODE_PRIVATE_IPV4 } : {}),
  ...(process.env.NODE_PUBLIC_IPV4 ? { publicIpv4: process.env.NODE_PUBLIC_IPV4 } : {}),
  wireguardPublicKey: process.env.WG_PUBLIC_KEY,
  ipcEd25519PublicKey: process.env.NODE_ED25519_PUBKEY_PEM,
  totalCpuMilli: Number(process.env.TOTAL_CPU_MILLI),
  totalMemoryBytes: process.env.TOTAL_MEMORY_BYTES,
  totalStorageBytes: process.env.TOTAL_STORAGE_BYTES,
};
writeFileSync(process.argv[1], JSON.stringify(payload), { mode: 0o600 });
' "${ENROLL_REQUEST_FILE}"

ENROLL_URL="${CONTROL_PLANE_URL}/v1/nodes/enroll"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  log_dry "Validated worker enrollment parameters (zero inbound Docker or IPC ports required)"
  log_dry "Hostname: ${NODE_HOSTNAME}, IPv4: ${NODE_IPV4}"
  log_dry "Network exposure: ${NODE_NETWORK_EXPOSURE} (privateIpv4=${NODE_PRIVATE_IPV4:-none}, publicIpv4=${NODE_PUBLIC_IPV4:-none})"
  log_dry "Capacity: cpuMilli=${TOTAL_CPU_MILLI}, memoryBytes=${TOTAL_MEMORY_BYTES}, storageBytes=${TOTAL_STORAGE_BYTES}"
  log_dry "Generated ephemeral Node Ed25519 keypair (0600) and WireGuard keypair (0600)"
  log_dry "Would POST ${ENROLL_URL} with enrollment token and public keys"
  log_dry "Would write Control Plane Ed25519 public key to ${STATE_DIR}/cp-ed25519.pub (0644)"
  log_dry "Would write outbound connector configuration to ${STATE_DIR}/node.env (0640):"
  log_dry "  HP_CONTROL_PLANE_URL=${CONTROL_PLANE_URL}"
  log_dry "  HP_NODE_ID=<returned nodeId>"
  log_dry "  HP_NODE_ED25519_KEY_FILE=${STATE_DIR}/node-ed25519.key"
  log_dry "  HP_CP_ED25519_PUBKEY_FILE=${STATE_DIR}/cp-ed25519.pub"
  log_dry "  HP_CP_ED25519_KEY_ID=<returned controlPlaneKeyId>"
  log_dry "  HP_NODE_ROLES=<returned nodeRoles>"
  log_dry "  HP_NETWORK_EXPOSURE=${NODE_NETWORK_EXPOSURE}"
  log_dry "  HP_WIREGUARD_PORT=<returned wireguardListenPort or 51820>"
  log_dry "  HP_WIREGUARD_MTU=<returned wireguardMtu or 1420>"
  if [[ -n "${STAGED_CA_FILE}" ]]; then
    log_dry "Would pin validated Control Plane TLS CA to ${STATE_DIR}/cp-tls-ca.pem (0644) and set NODE_EXTRA_CA_CERTS"
  fi
  exit 0
fi

log_info "Network exposure: ${NODE_NETWORK_EXPOSURE} (privateIpv4=${NODE_PRIVATE_IPV4:-none}, publicIpv4=${NODE_PUBLIC_IPV4:-none})"

if ! command -v curl >/dev/null 2>&1; then
  die 1 "curl is required to call ${ENROLL_URL}"
fi

ENROLL_RESPONSE_FILE="${WORK_TMP_DIR}/enroll-response.json"
CURL_TLS_ARGS=()
if [[ -n "${STAGED_CA_FILE}" ]]; then
  CURL_TLS_ARGS+=(--cacert "${STAGED_CA_FILE}")
fi
HTTP_STATUS="$(
  curl -sS "${CURL_TLS_ARGS[@]}" -o "${ENROLL_RESPONSE_FILE}" -w "%{http_code}" \
    -X POST "${ENROLL_URL}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json" \
    --data-binary "@${ENROLL_REQUEST_FILE}"
)" || die 1 "Enrollment HTTP request to ${ENROLL_URL} failed"

if [[ ! "${HTTP_STATUS}" =~ ^2[0-9][0-9]$ ]]; then
  die 1 "Enrollment rejected by Control Plane (HTTP ${HTTP_STATUS})"
fi

PARSED_OUTPUT_FILE="${WORK_TMP_DIR}/parsed.env"
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const raw = JSON.parse(readFileSync(process.argv[1], "utf8"));
const data = raw && typeof raw === "object" && "data" in raw && raw.data && typeof raw.data === "object" ? raw.data : raw;
const requiredStrings = ["nodeId", "wireguardIp", "wireguardCidr", "controlPlaneEd25519PublicKey", "controlPlaneKeyId"];
for (const key of requiredStrings) {
  if (typeof data?.[key] !== "string" || data[key].trim().length === 0) {
    throw new Error(`Missing or invalid enrollment response field: ${key}`);
  }
}
for (const key of ["nodeId", "wireguardIp", "wireguardCidr", "controlPlaneKeyId"]) {
  if (/[\r\n\0]/.test(data[key])) {
    throw new Error(`Unsafe newline in enrollment response field: ${key}`);
  }
}
const wgIp = data.wireguardIp.trim();
const wgCidr = data.wireguardCidr.trim();
const isPrivateWireguardIpv4 = (ip) => {
  const m = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.exec(ip);
  if (!m) return false;
  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  return o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168) || (o1 === 100 && o2 >= 64 && o2 <= 127);
};
if (!isPrivateWireguardIpv4(wgIp)) {
  throw new Error("Invalid wireguardIp in enrollment response (must be private RFC 1918 or CGNAT IPv4)");
}
const cidrMatch = /^([^/\s]+)\/(?:[1-9]|[12][0-9]|3[0-2])$/.exec(wgCidr);
if (!cidrMatch || !isPrivateWireguardIpv4(cidrMatch[1])) {
  throw new Error("Invalid wireguardCidr in enrollment response");
}
const cpWgPub =
  typeof data.controlPlaneWireguardPublicKey === "string"
    ? data.controlPlaneWireguardPublicKey.trim()
    : "";
if (cpWgPub.length > 0 && !/^[A-Za-z0-9+/]{43}=$/.test(cpWgPub)) {
  throw new Error("Invalid controlPlaneWireguardPublicKey in enrollment response");
}
const cpWgEndpoint =
  typeof data.controlPlaneWireguardEndpoint === "string"
    ? data.controlPlaneWireguardEndpoint.trim()
    : "";
if (cpWgEndpoint.length > 0) {
  const endpointMatch =
    /^\[[0-9a-fA-F:.]{2,45}\]:([1-9]\d{0,4})$/.exec(cpWgEndpoint) ??
    /^[A-Za-z0-9._-]{1,253}:([1-9]\d{0,4})$/.exec(cpWgEndpoint);
  const endpointPort = endpointMatch ? Number(endpointMatch[1]) : 0;
  if (!endpointMatch || !Number.isInteger(endpointPort) || endpointPort < 1 || endpointPort > 65535) {
    throw new Error("Invalid controlPlaneWireguardEndpoint in enrollment response");
  }
}
let wgListenPort = 51820;
if (data.wireguardListenPort !== undefined && data.wireguardListenPort !== null) {
  if (
    typeof data.wireguardListenPort !== "number" ||
    !Number.isInteger(data.wireguardListenPort) ||
    data.wireguardListenPort < 1024 ||
    data.wireguardListenPort > 65535
  ) {
    throw new Error("Invalid wireguardListenPort in enrollment response (expected integer 1024..65535)");
  }
  wgListenPort = data.wireguardListenPort;
}
let wgMtu = 1420;
if (data.wireguardMtu !== undefined && data.wireguardMtu !== null) {
  if (
    typeof data.wireguardMtu !== "number" ||
    !Number.isInteger(data.wireguardMtu) ||
    data.wireguardMtu < 1280 ||
    data.wireguardMtu > 1500
  ) {
    throw new Error("Invalid wireguardMtu in enrollment response (expected integer 1280..1500)");
  }
  wgMtu = data.wireguardMtu;
}
const allowedRoles = new Set(["control-plane", "edge", "worker", "data"]);
const nodeRoles = [];
if (data.nodeRoles !== undefined && data.nodeRoles !== null) {
  if (!Array.isArray(data.nodeRoles)) {
    throw new Error("Invalid nodeRoles in enrollment response (expected array of strings)");
  }
  for (const role of data.nodeRoles) {
    if (typeof role !== "string" || !allowedRoles.has(role)) {
      throw new Error("Invalid role in enrollment response nodeRoles");
    }
    if (!nodeRoles.includes(role)) {
      nodeRoles.push(role);
    }
  }
}
const nodeRolesCsv = nodeRoles.join(",");
writeFileSync(process.argv[2], data.controlPlaneEd25519PublicKey.trim() + "\n", { mode: 0o644 });
const envLines = [
  `nodeId=${data.nodeId}`,
  `wireguardIp=${wgIp}`,
  `wireguardCidr=${wgCidr}`,
  `nodeRoles=${nodeRolesCsv}`,
  `controlPlaneKeyId=${data.controlPlaneKeyId}`,
  `controlPlaneWireguardPublicKey=${cpWgPub}`,
  `controlPlaneWireguardEndpoint=${cpWgEndpoint}`,
  `wireguardListenPort=${wgListenPort}`,
  `wireguardMtu=${wgMtu}`,
].join("\n") + "\n";
writeFileSync(process.argv[3], envLines, { mode: 0o600 });
' "${ENROLL_RESPONSE_FILE}" "${WORK_TMP_DIR}/cp-ed25519.pub.tmp" "${PARSED_OUTPUT_FILE}" \
  || die 1 "Failed to parse Control Plane enrollment response"

get_parsed_field() {
  local name="$1"
  sed -n "s/^${name}=//p" "${PARSED_OUTPUT_FILE}" | head -n1
}

NODE_ID="$(get_parsed_field nodeId)"
WIREGUARD_IP="$(get_parsed_field wireguardIp)"
WIREGUARD_CIDR="$(get_parsed_field wireguardCidr)"
NODE_ROLES="$(get_parsed_field nodeRoles)"
CP_KEY_ID="$(get_parsed_field controlPlaneKeyId)"
CP_WG_PUBKEY="$(get_parsed_field controlPlaneWireguardPublicKey)"
CP_WG_ENDPOINT="$(get_parsed_field controlPlaneWireguardEndpoint)"
WIREGUARD_LISTEN_PORT="$(get_parsed_field wireguardListenPort)"
WIREGUARD_MTU="$(get_parsed_field wireguardMtu)"
: "${WIREGUARD_LISTEN_PORT:=51820}"
: "${WIREGUARD_MTU:=1420}"

# Defense in depth: CP already rejects edge + nat-outbound combinations.
if [[ ",${NODE_ROLES}," == *",edge,"* && "${NODE_NETWORK_EXPOSURE}" == "nat-outbound" ]]; then
  die 1 "NAT-outbound nodes cannot serve as public Edge nodes (nodeRoles=${NODE_ROLES}, networkExposure=${NODE_NETWORK_EXPOSURE})"
fi

chmod 0644 "${WORK_TMP_DIR}/cp-ed25519.pub.tmp"
mv -f -- "${WORK_TMP_DIR}/cp-ed25519.pub.tmp" "${CP_ED25519_PUBKEY_FILE}"
chmod 0644 "${CP_ED25519_PUBKEY_FILE}"

PINNED_CA_LINE=""
if [[ -n "${STAGED_CA_FILE}" ]]; then
  chmod 0644 "${STAGED_CA_FILE}"
  mv -f -- "${STAGED_CA_FILE}" "${CP_TLS_CA_FILE}"
  chmod 0644 "${CP_TLS_CA_FILE}"
  PINNED_CA_LINE="1"
fi

TMP_NODE_ENV="${WORK_TMP_DIR}/node.env.tmp"
cat > "${TMP_NODE_ENV}" <<EOF
HP_CONTROL_PLANE_URL=${CONTROL_PLANE_URL}
HP_NODE_ID=${NODE_ID}
HP_NODE_ED25519_KEY_FILE=${NODE_ED25519_KEY_FILE}
HP_CP_ED25519_PUBKEY_FILE=${CP_ED25519_PUBKEY_FILE}
HP_CP_ED25519_KEY_ID=${CP_KEY_ID}
HP_WIREGUARD_IP=${WIREGUARD_IP}
HP_WIREGUARD_CIDR=${WIREGUARD_CIDR}
HP_NODE_ROLES=${NODE_ROLES}
HP_NETWORK_EXPOSURE=${NODE_NETWORK_EXPOSURE}
HP_WIREGUARD_PORT=${WIREGUARD_LISTEN_PORT}
HP_WIREGUARD_MTU=${WIREGUARD_MTU}
EOF
if [[ -n "${PINNED_CA_LINE}" ]]; then
  cat >> "${TMP_NODE_ENV}" <<EOF
HP_NODE_TLS_CA_FILE=${CP_TLS_CA_FILE}
NODE_EXTRA_CA_CERTS=${CP_TLS_CA_FILE}
EOF
fi
chmod 0640 "${TMP_NODE_ENV}"
mv -f -- "${TMP_NODE_ENV}" "${NODE_ENV_FILE}"
chmod 0640 "${NODE_ENV_FILE}"
if getent group hp-ipc >/dev/null 2>&1; then
  if [[ "${EUID}" -eq 0 ]]; then
    chgrp hp-ipc "${NODE_ENV_FILE}" "${CP_ED25519_PUBKEY_FILE}" "${NODE_ED25519_KEY_FILE}" || true
    chmod 0640 "${NODE_ED25519_KEY_FILE}"
  elif chgrp hp-ipc "${NODE_ED25519_KEY_FILE}" 2>/dev/null; then
    chmod 0640 "${NODE_ED25519_KEY_FILE}"
  fi
fi

if [[ "${DRY_RUN}" -eq 0 && -n "${CP_WG_PUBKEY}" ]]; then
  WG_CONF_FILE="${STATE_DIR}/wireguard-hp-wg0.conf"
  WG_PREFIX="${WIREGUARD_CIDR##*/}"
  WG_PRIVATE_KEY="$(tr -d '\r\n' < "${WG_KEY_FILE}")"
  TMP_WG_CONF="${WORK_TMP_DIR}/wireguard-hp-wg0.conf.tmp"
  cat > "${TMP_WG_CONF}" <<EOF
# Hosting Panel WireGuard mesh interface: hp-wg0
[Interface]
Address = ${WIREGUARD_IP}/${WG_PREFIX}
PrivateKey = ${WG_PRIVATE_KEY}
ListenPort = ${WIREGUARD_LISTEN_PORT}
MTU = ${WIREGUARD_MTU}

[Peer]
PublicKey = ${CP_WG_PUBKEY}
AllowedIPs = ${WIREGUARD_CIDR}
PersistentKeepalive = 25
EOF
  if [[ -n "${CP_WG_ENDPOINT}" ]]; then
    printf 'Endpoint = %s\n' "${CP_WG_ENDPOINT}" >> "${TMP_WG_CONF}"
  fi
  chmod 0600 "${TMP_WG_CONF}"
  mv -f -- "${TMP_WG_CONF}" "${WG_CONF_FILE}"
  chmod 0600 "${WG_CONF_FILE}"
  log_info "Saved WireGuard configuration: ${WG_CONF_FILE}"
fi

log_info "Worker node enrolled successfully (nodeId=${NODE_ID}, nodeRoles=${NODE_ROLES:-none}, wireguardIp=${WIREGUARD_IP}, networkExposure=${NODE_NETWORK_EXPOSURE}, wireguardPort=${WIREGUARD_LISTEN_PORT}, wireguardMtu=${WIREGUARD_MTU})"
log_info "Saved Control Plane Ed25519 public key: ${CP_ED25519_PUBKEY_FILE}"
log_info "Saved outbound node configuration: ${NODE_ENV_FILE}"
log_info "Outbound-only tunnel mode active; no inbound Docker or IPC ports were exposed."
