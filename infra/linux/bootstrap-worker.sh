#!/usr/bin/env bash
# ==============================================================================
# Hosting Panel — Self-Contained Worker Node Bootstrap (ADR-0048 / ADR-0054)
# Installs a lightweight worker/edge/data node on Ubuntu 24.04/26.04 or
# Debian 12/13 (x86_64) using the verified Hosting Panel release archive:
#   - Docker CE (API >= 1.48), wireguard-tools, nftables, exact Node.js
#   - Only hp-docker-executor + hp-host-agent (no PostgreSQL, hp-api, hp-web)
#   - Role-aware nftables preserving detected SSH port + WireGuard UDP port (default 51820)
#   - Control Plane enrollment with optional SHA-256 TLS CA pinning (zero -k)
#   - Non-blocking WireGuard hp-wg0 setup + outbound tunnel daemon startup
# ==============================================================================
set -euo pipefail
umask 027

HP_RELEASE_REPO="${HP_RELEASE_REPO:-lollinoo/hosting-panel}"
ROOT="${HP_INSTALL_ROOT:-/opt/hosting-panel}"
STATE_DIR="${HP_INSTALL_STATE_DIR:-/etc/hosting-panel}"

CONTROL_PLANE_URL=""
ENROLLMENT_TOKEN="${HP_ENROLLMENT_TOKEN:-}"
unset HP_ENROLLMENT_TOKEN 2>/dev/null || true
NODE_ROLES="worker"
NODE_HOSTNAME=""
NODE_IPV4=""
NODE_NETWORK_EXPOSURE=""
NODE_PUBLIC_IPV4=""
WG_PORT="51820"
VERSION="latest"
ARCHIVE=""
CA_CERT_SRC=""
CA_CERT_SHA256=""
EXTRA_SSH_PORT=""
SKIP_FIREWALL=0
ALLOW_OTHER_LINUX=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: sudo bash bootstrap-worker.sh --control-plane-url <url> [--token <token>]
                                     [--roles <csv>] [--hostname <fqdn>] [--ipv4 <addr>]
                                     [--network-exposure <public-direct|nat-outbound|nat-port-forwarded>]
                                     [--public-ipv4 <addr>] [--wg-port <port>]
                                     [--version <v> | --archive <path>]
                                     [--ca-cert <path>] [--ca-sha256 <hex>]
                                     [--ssh-port <port>] [--skip-firewall] [--allow-other-linux]
                                     [--dry-run] [--help]

Options:
  --control-plane-url <url>  Control Plane HTTPS base URL (e.g. https://panel.example.it).
  --token <token>            Single-use enrollment token (or pass via HP_ENROLLMENT_TOKEN env).
  --roles <csv>              Comma-separated intended roles (worker, edge, data). Default: worker.
  --hostname <fqdn>          Worker hostname reported on enrollment (default: hostname -f).
  --ipv4 <addr>              Worker IPv4 address (auto-detected if omitted).
  --network-exposure <mode>  Worker network exposure mode: public-direct, nat-outbound, or
                             nat-port-forwarded (forwarded to enroll-worker.sh).
  --public-ipv4 <addr>       Publicly routable IPv4 address (required for nat-port-forwarded;
                             forwarded to enroll-worker.sh).
  --wg-port <port>           Cluster WireGuard UDP port to permit in worker nftables
                             (1024..65535, default: 51820).
  --version <v>              Release version to install (default: latest).
  --archive <path>           Local hosting-panel-<v>-linux-x64.tar.gz (+ .sha256 alongside).
  --ca-cert <path>           Pinned PEM certificate/CA for staging or private Control Plane TLS.
  --ca-sha256 <hex>          Expected 64-hex SHA-256 fingerprint of --ca-cert (X.509 DER).
  --ssh-port <port>          Preserve this SSH port in worker nftables alongside detected sshd ports.
  --skip-firewall            Do not configure worker nftables ruleset.
  --allow-other-linux        Allow non-Ubuntu-24.04/Debian-12 Linux distros (CI/lab hosts).
  --dry-run                  Validate inputs and print the 7-step plan without modifying host state.
  --help, -h                 Show this help message.
EOF
}

emit_step() { # emit_step <key> <status> <message>
  printf '[HP-STEP %s %s] %s\n' "$1" "$2" "$3"
}

info() { printf '  %s\n' "$*"; }
plan() { printf '  [DRY-RUN] %s\n' "$*"; }

CURRENT_STEP=""
die() { # die <code> <message>
  if [[ -n "${CURRENT_STEP}" ]]; then
    emit_step "${CURRENT_STEP}" "failed" "$2"
  fi
  printf '[ERROR] %s\n' "$2" >&2
  exit "$1"
}

WORK_DIR=""
cleanup() {
  [[ -z "${WORK_DIR}" ]] || rm -rf -- "${WORK_DIR}"
}
trap cleanup EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --control-plane-url) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; CONTROL_PLANE_URL="$2"; shift 2 ;;
    --token) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; ENROLLMENT_TOKEN="$2"; shift 2 ;;
    --roles) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; NODE_ROLES="$2"; shift 2 ;;
    --hostname) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; NODE_HOSTNAME="$2"; shift 2 ;;
    --ipv4) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; NODE_IPV4="$2"; shift 2 ;;
    --network-exposure) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; NODE_NETWORK_EXPOSURE="$2"; shift 2 ;;
    --public-ipv4) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; NODE_PUBLIC_IPV4="$2"; shift 2 ;;
    --wg-port) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; WG_PORT="$2"; shift 2 ;;
    --version) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; VERSION="$2"; shift 2 ;;
    --archive) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; ARCHIVE="$2"; shift 2 ;;
    --ca-cert) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; CA_CERT_SRC="$2"; shift 2 ;;
    --ca-sha256) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; CA_CERT_SHA256="${2,,}"; shift 2 ;;
    --ssh-port) [[ $# -ge 2 ]] || die 2 "$1 requires a value"; EXTRA_SSH_PORT="$2"; shift 2 ;;
    --skip-firewall) SKIP_FIREWALL=1; shift ;;
    --allow-other-linux) ALLOW_OTHER_LINUX=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) die 2 "Unknown argument: $1" ;;
  esac
done

CONTROL_PLANE_URL="${CONTROL_PLANE_URL%/}"
[[ -n "${CONTROL_PLANE_URL}" ]] || die 2 "--control-plane-url is required"
[[ "${CONTROL_PLANE_URL}" =~ ^https?://[^[:space:]]+$ ]] || die 2 "--control-plane-url must be a valid http(s):// URL"

[[ -n "${ENROLLMENT_TOKEN}" ]] || die 2 "--token (or HP_ENROLLMENT_TOKEN) is required"
if (( ${#ENROLLMENT_TOKEN} < 32 || ${#ENROLLMENT_TOKEN} > 256 )) || [[ "${ENROLLMENT_TOKEN}" =~ [[:space:]] ]]; then
  die 2 "Enrollment token must be 32..256 characters without whitespace"
fi

if [[ -n "${ARCHIVE}" && "${VERSION}" != "latest" ]]; then
  die 2 "--version and --archive are mutually exclusive"
fi
if [[ "${VERSION}" != "latest" && ! "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  die 2 "Invalid --version: ${VERSION}"
fi
if [[ -n "${ARCHIVE}" ]]; then
  [[ "$(basename -- "${ARCHIVE}")" =~ ^hosting-panel-([0-9]+\.[0-9]+\.[0-9]+)-linux-x64\.tar\.gz$ ]] ||
    die 2 "--archive must be named hosting-panel-<version>-linux-x64.tar.gz"
  VERSION="${BASH_REMATCH[1]}"
  ARCHIVE="$(cd "$(dirname -- "${ARCHIVE}")" 2>/dev/null && pwd)/$(basename -- "${ARCHIVE}")" ||
    die 2 "--archive directory not found"
fi

if [[ -n "${CA_CERT_SHA256}" ]]; then
  [[ "${CA_CERT_SHA256}" =~ ^[0-9a-f]{64}$ ]] || die 2 "--ca-sha256 must be a 64-character hex SHA-256 digest"
  [[ -n "${CA_CERT_SRC}" ]] || die 2 "--ca-sha256 requires --ca-cert"
fi
if [[ -n "${CA_CERT_SRC}" && ! -r "${CA_CERT_SRC}" ]]; then
  die 2 "--ca-cert file is not readable: ${CA_CERT_SRC}"
fi
if [[ -n "${EXTRA_SSH_PORT}" ]]; then
  if [[ ! "${EXTRA_SSH_PORT}" =~ ^[1-9][0-9]*$ ]] || (( EXTRA_SSH_PORT < 1 || EXTRA_SSH_PORT > 65535 )); then
    die 2 "--ssh-port must be an integer between 1 and 65535"
  fi
fi

if [[ ! "${WG_PORT}" =~ ^[1-9][0-9]*$ ]] || (( WG_PORT < 1024 || WG_PORT > 65535 )); then
  die 2 "--wg-port must be an integer between 1024 and 65535"
fi

# Kept inline because bootstrap-worker.sh runs standalone before release archive extraction.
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

if [[ -n "${NODE_NETWORK_EXPOSURE}" ]]; then
  case "${NODE_NETWORK_EXPOSURE}" in
    public-direct|nat-outbound|nat-port-forwarded) ;;
    *) die 2 "--network-exposure must be one of: public-direct, nat-outbound, nat-port-forwarded" ;;
  esac
fi

if [[ -n "${NODE_PUBLIC_IPV4}" ]]; then
  if ! is_valid_ipv4 "${NODE_PUBLIC_IPV4}"; then
    die 2 "--public-ipv4 must be a valid IPv4 address ('${NODE_PUBLIC_IPV4}')"
  fi
  if is_private_or_cgnat_ipv4 "${NODE_PUBLIC_IPV4}"; then
    die 2 "--public-ipv4 must be a publicly routable IPv4 address, not private/CGNAT ('${NODE_PUBLIC_IPV4}')"
  fi
fi

if [[ "${NODE_NETWORK_EXPOSURE}" == "nat-port-forwarded" && -z "${NODE_PUBLIC_IPV4}" ]]; then
  die 2 "--network-exposure nat-port-forwarded requires --public-ipv4"
fi

PARSED_HAS_EDGE=0
validate_roles_csv() { # <csv> <label> [exit-code]
  local csv="$1" label="$2" code="${3:-2}" r
  local -a roles_arr
  PARSED_HAS_EDGE=0
  IFS=',' read -r -a roles_arr <<<"${csv}"
  for r in "${roles_arr[@]}"; do
    r="${r//[[:space:]]/}"
    case "${r}" in
      worker|edge|data|control-plane)
        if [[ "${r}" == "edge" ]]; then PARSED_HAS_EDGE=1; fi
        ;;
      "") ;;
      *) die "${code}" "Invalid role in ${label}: ${r}" ;;
    esac
  done
}

validate_roles_csv "${NODE_ROLES}" "--roles" 2
HAS_EDGE_ROLE="${PARSED_HAS_EDGE}"

if ((HAS_EDGE_ROLE)) && [[ "${NODE_NETWORK_EXPOSURE}" == "nat-outbound" ]]; then
  die 2 "NAT-outbound nodes cannot serve as public Edge nodes (--roles includes edge with --network-exposure nat-outbound)"
fi

EFFECTIVE_NETWORK_EXPOSURE="${NODE_NETWORK_EXPOSURE:-public-direct}"

if ((DRY_RUN == 0)); then
  [[ "${EUID}" -eq 0 ]] || die 1 "bootstrap-worker.sh must run as root (use sudo), or pass --dry-run."
  [[ "${ROOT}" == "/opt/hosting-panel" ]] || die 2 "HP_INSTALL_ROOT is only allowed in --dry-run tests"
  [[ "${STATE_DIR}" == "/etc/hosting-panel" ]] || die 2 "HP_INSTALL_STATE_DIR is only allowed in --dry-run tests"
fi

export DEBIAN_FRONTEND=noninteractive

apt_get() {
  apt-get -o DPkg::Lock::Timeout=120 "$@"
}

pkg_installed() {
  dpkg-query -W -f='${Status}\n' "$1" 2>/dev/null | grep -qx 'install ok installed'
}

detect_os() {
  local os_release="${HP_OS_RELEASE_FILE:-/etc/os-release}"
  [[ -r "${os_release}" ]] || return 1
  local id="" version_id="" codename=""
  while IFS='=' read -r k v; do
    v="${v#\"}"; v="${v%\"}"
    case "${k}" in
      ID) id="${v,,}" ;;
      VERSION_ID) version_id="${v}" ;;
      VERSION_CODENAME) codename="${v,,}" ;;
    esac
  done <"${os_release}"
  case "${id}:${version_id}" in
    ubuntu:24.04) printf 'ubuntu %s\n' "${codename:-noble}"; return 0 ;;
    ubuntu:26.04) printf 'ubuntu %s\n' "${codename:-resolute}"; return 0 ;;
    debian:12) printf 'debian %s\n' "${codename:-bookworm}"; return 0 ;;
    debian:13) printf 'debian %s\n' "${codename:-trixie}"; return 0 ;;
  esac
  if ((ALLOW_OTHER_LINUX)); then
    printf '%s %s\n' "${id:-linux}" "${codename:-unknown}"
    return 0
  fi
  return 1
}

detect_ssh_ports() {
  local raw="" unit listen=""
  if [[ -n "${HP_SSHD_PORTS:-}" ]]; then
    raw="$(tr ' ' '\n' <<<"${HP_SSHD_PORTS}")"
  else
    raw="$(ss -ltnpH 2>/dev/null | awk '/"sshd"/ {n = split($4, a, ":"); print a[n]}' || true)"
    if [[ -z "${raw}" ]]; then
      for unit in ssh.socket sshd.socket; do
        if systemctl is-active --quiet "${unit}" 2>/dev/null; then
          listen="$(systemctl show -p Listen --value "${unit}" 2>/dev/null || true)"
          raw="$(awk '{for (i = 2; i <= NF; i++) if ($i == "(Stream)") {n = split($(i - 1), a, ":"); print a[n]}}' <<<"${listen}")"
          break
        fi
      done
    fi
    if [[ -z "${raw}" ]]; then
      raw="$(sshd -T 2>/dev/null | awk '$1 == "port" {print $2}' || true)"
    fi
  fi
  if [[ -n "${EXTRA_SSH_PORT}" ]]; then
    raw="${raw}"$'\n'"${EXTRA_SSH_PORT}"
  fi
  local cleaned
  cleaned="$(printf '%s\n' "${raw}" | grep -E '^[0-9]+$' | sort -un || true)"
  if [[ -z "${cleaned}" ]]; then
    printf '22\n'
  else
    printf '%s\n' "${cleaned}"
  fi
}

add_apt_repo() { # <keyring> <key-url> <list-name> <repo-line> <pkg> <msg>
  local key="/etc/apt/keyrings/$1.asc" list="/etc/apt/sources.list.d/$3.list" new_key=0 candidate=""
  [[ -e "${key}" ]] || new_key=1
  if ! curl -fsSL --retry 3 --connect-timeout 15 "$2" -o "${key}"; then
    ((new_key == 0)) || rm -f -- "${key}"
    die 1 "Cannot download $1 apt key from $2"
  fi
  chmod 0644 "${key}"
  printf '%s\n' "$4" >"${list}"
  chmod 0644 "${list}"
  apt_get update -q || die 1 "apt-get update failed for $1 repository"
  candidate="$(LC_ALL=C apt-cache policy "$5" | awk '/Candidate:/ {print $2}')"
  if [[ -z "${candidate}" || "${candidate}" == "(none)" ]]; then
    rm -f -- "${list}"
    ((new_key == 0)) || rm -f -- "${key}"
    die 3 "$6"
  fi
}

render_worker_nftables() { # <ssh-ports-csv> <has-edge> [wg-port] [network-exposure]
  local ssh_csv="$1"
  local has_edge="$2"
  local wg_port="${3:-51820}"
  local network_exposure="${4:-public-direct}"
  local wg_header="permits WireGuard UDP ${wg_port}"
  local optional_input=""
  if [[ "${network_exposure}" != "nat-outbound" ]]; then
    optional_input+="    udp dport ${wg_port} accept"$'\n'
  else
    wg_header="outbound-only WireGuard (no inbound UDP)"
  fi
  if ((has_edge)) && [[ "${network_exposure}" != "nat-outbound" ]]; then
    # Allow an edge+worker node'\''s ingress container (br-*) to hairpin to its own WireGuard upstreams.
    optional_input+="    iifname \"br-*\" tcp dport 18000-27999 ct state new accept"$'\n'
    optional_input+="    tcp dport { 80, 443 } ct state new accept"$'\n'
  fi
  cat <<EOF
#!/usr/sbin/nft -f
# Hosting Panel — Worker Node Role-Aware Firewall Ruleset (ADR-0054)
# Preserves detected SSH ports, ${wg_header}, restricts WireGuard upstreams
# to @edge_wg_v4, opens 80/443 only on non-NAT-outbound edge nodes, and drops
# Docker bridge traffic to cloud metadata endpoints without flushing Docker's tables.

table inet hp_worker_filter
delete table inet hp_worker_filter

table inet hp_worker_filter {
  # Reconciled atomically by hp-host-agent with cluster Edge WireGuard IPs.
  set edge_wg_v4 { type ipv4_addr; }

  chain input {
    type filter hook input priority filter; policy drop;

    iif "lo" accept
    ct state established,related accept
    ct state invalid drop

    ip protocol icmp accept
    ip6 nexthdr ipv6-icmp accept
    ip6 saddr fe80::/10 ip6 daddr fe80::/10 udp sport 547 udp dport 546 accept

    iifname "hp-wg0" ip saddr @edge_wg_v4 tcp dport 18000-27999 ct state new accept
    tcp dport { ${ssh_csv} } ct state new accept
${optional_input%$'\n'}
  }

  chain forward {
    type filter hook forward priority filter; policy accept;

    ip daddr 169.254.0.0/16 udp dport 53 accept
    ip daddr 169.254.0.0/16 tcp dport 53 accept
    iifname "docker0" ip daddr 169.254.0.0/16 drop
    iifname "br-*" ip daddr 169.254.0.0/16 drop
    iifname "docker0" ip6 daddr fd00:ec2::254 drop
    iifname "br-*" ip6 daddr fd00:ec2::254 drop

    # Docker DNAT forwards published container ports across hp-wg0; restrict new flows to Edge peers.
    # Separate rules avoid wildcard interface names inside anonymous sets (rejected by nftables 1.0.x).
    iifname "hp-wg0" oifname "docker0" ct state established,related accept
    iifname "hp-wg0" oifname "br-*" ct state established,related accept
    iifname "hp-wg0" oifname "docker0" ip saddr @edge_wg_v4 ct state new accept
    iifname "hp-wg0" oifname "br-*" ip saddr @edge_wg_v4 ct state new accept
    iifname "hp-wg0" oifname "docker0" drop
    iifname "hp-wg0" oifname "br-*" drop
  }

  chain output {
    type filter hook output priority filter; policy accept;
  }
}
EOF
}

# ==============================================================================
# STEP 1: Pre-flight & OS verification
# ==============================================================================
CURRENT_STEP="preflight"
emit_step "preflight" "running" "Checking Linux OS, kernel, cgroups v2, and SSH ports"

[[ "$(uname -s)" == "Linux" ]] || die 3 "Worker bootstrap requires Linux"
OS_INFO="$(detect_os)" || die 3 "Unsupported OS (supported: Ubuntu 24.04/26.04, Debian 12/13; use --allow-other-linux for lab hosts)"
read -r OS_ID OS_CODENAME <<<"${OS_INFO}"

if ((DRY_RUN == 0)); then
  [[ "$(uname -m)" == "x86_64" ]] || die 3 "Only x86_64 is supported (release archives are linux-x64)"
  KERNEL_MAJOR="$(uname -r | cut -d. -f1)"
  if [[ ! "${KERNEL_MAJOR}" =~ ^[0-9]+$ ]] || (( KERNEL_MAJOR < 6 )); then
    die 3 "Linux kernel 6.x+ is required (detected: $(uname -r))"
  fi
  [[ -e /sys/fs/cgroup/cgroup.controllers ]] || die 3 "cgroups v2 unified hierarchy is required"
fi

SSH_PORTS_CSV="$(detect_ssh_ports | paste -sd',' - | sed 's/,/, /g')"
[[ -n "${SSH_PORTS_CSV}" ]] || SSH_PORTS_CSV="22"
info "Detected ${OS_ID} ${OS_CODENAME}; SSH ports: ${SSH_PORTS_CSV}; roles: ${NODE_ROLES}"
emit_step "preflight" "succeeded" "Verified ${OS_ID} ${OS_CODENAME} (SSH: ${SSH_PORTS_CSV})"

# ==============================================================================
# STEP 2: System packages & Docker CE
# ==============================================================================
CURRENT_STEP="packages_docker"
emit_step "packages_docker" "running" "Installing prerequisites, wireguard-tools, nftables, and Docker CE"

WORKER_PACKAGES=(ca-certificates curl gnupg lsb-release nftables wireguard-tools openssl iproute2 tar xz-utils libatomic1)
if ((DRY_RUN)); then
  plan "apt-get install -y --no-install-recommends ${WORKER_PACKAGES[*]}"
  plan "ensure Docker CE (API >= 1.48) via https://download.docker.com/linux/${OS_ID} ${OS_CODENAME}"
  emit_step "packages_docker" "succeeded" "Dry-run: packages and Docker CE planned"
else
  apt_get update -q
  apt_get install -y -q --no-install-recommends "${WORKER_PACKAGES[@]}"
  install -d -m 0755 /etc/apt/keyrings

  if ! pkg_installed docker-ce; then
    remove=()
    for p in docker.io docker-compose docker-doc podman-docker containerd runc; do
      pkg_installed "${p}" && remove+=("${p}")
    done
    ((${#remove[@]} == 0)) || apt_get remove -y -q "${remove[@]}"
    DOCKER_REPO="deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${OS_ID} ${OS_CODENAME} stable"
    add_apt_repo docker "https://download.docker.com/linux/${OS_ID}/gpg" docker "${DOCKER_REPO}" docker-ce \
      "Docker's apt repository has no docker-ce package for ${OS_ID} ${OS_CODENAME}"
    apt_get install -y -q docker-ce docker-ce-cli containerd.io
  else
    info "docker-ce already installed"
  fi
  systemctl enable --now docker
  DOCKER_API="$(docker version --format '{{.Server.APIVersion}}' 2>/dev/null || true)"
  [[ "$(printf '%s\n1.48\n' "${DOCKER_API:-0}" | sort -V | head -n1)" == "1.48" ]] ||
    die 3 "Docker Engine API ${DOCKER_API:-unknown} is older than 1.48"
  emit_step "packages_docker" "succeeded" "Docker CE (API ${DOCKER_API}) and wireguard-tools ready"
fi

# ==============================================================================
# STEP 3: Release archive & exact Node.js
# ==============================================================================
CURRENT_STEP="node_release"
emit_step "node_release" "running" "Installing verified Hosting Panel release and exact Node.js runtime"

WORK_DIR="$(mktemp -d)"
chmod 0700 "${WORK_DIR}"

if ((DRY_RUN)); then
  if [[ -n "${ARCHIVE}" ]]; then
    plan "would verify checksum of local archive ${ARCHIVE} and extract into ${ROOT}/releases/${VERSION}"
  else
    plan "would download release ${VERSION} from github.com/${HP_RELEASE_REPO}, verify .sha256, and extract into ${ROOT}/releases/<version>"
  fi
  plan "would install exact Node.js version from RELEASE.json into /opt/node-v<v> and symlink /usr/bin/node"
  emit_step "node_release" "succeeded" "Dry-run: release archive and Node.js planned"
else
  if [[ -z "${ARCHIVE}" ]]; then
    if [[ "${VERSION}" == "latest" ]]; then
      LATEST_URL="$(curl -fsSLI --retry 3 --connect-timeout 15 -o /dev/null -w '%{url_effective}' "https://github.com/${HP_RELEASE_REPO}/releases/latest")" ||
        die 1 "Could not resolve latest Hosting Panel release version"
      VERSION="${LATEST_URL##*/v}"
      [[ "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 1 "Unexpected latest release tag: ${LATEST_URL}"
    fi
    ARCHIVE_NAME="hosting-panel-${VERSION}-linux-x64.tar.gz"
    BASE_DL="https://github.com/${HP_RELEASE_REPO}/releases/download/v${VERSION}"
    info "Downloading release ${VERSION} from ${HP_RELEASE_REPO}"
    curl -fsSL --retry 3 --connect-timeout 15 "${BASE_DL}/${ARCHIVE_NAME}" -o "${WORK_DIR}/${ARCHIVE_NAME}" ||
      die 1 "Failed to download ${ARCHIVE_NAME}"
    curl -fsSL --retry 3 --connect-timeout 15 "${BASE_DL}/${ARCHIVE_NAME}.sha256" -o "${WORK_DIR}/${ARCHIVE_NAME}.sha256" ||
      die 1 "Failed to download ${ARCHIVE_NAME}.sha256"
    ARCHIVE="${WORK_DIR}/${ARCHIVE_NAME}"
  else
    ARCHIVE_NAME="$(basename -- "${ARCHIVE}")"
    [[ -r "${ARCHIVE}.sha256" ]] || die 4 "Missing checksum file: ${ARCHIVE}.sha256"
    cp -- "${ARCHIVE}" "${WORK_DIR}/${ARCHIVE_NAME}"
    cp -- "${ARCHIVE}.sha256" "${WORK_DIR}/${ARCHIVE_NAME}.sha256"
    ARCHIVE="${WORK_DIR}/${ARCHIVE_NAME}"
  fi

  (cd "${WORK_DIR}" && sha256sum -c "$(basename -- "${ARCHIVE}.sha256")" >/dev/null) ||
    die 4 "Release archive SHA-256 verification failed"

  ARCHIVE_VERSION="$(tar -xzOf "${ARCHIVE}" "hosting-panel-${VERSION}/VERSION" 2>/dev/null | tr -d '[:space:]' || true)"
  [[ "${ARCHIVE_VERSION}" == "${VERSION}" ]] ||
    die 2 "Archive VERSION '${ARCHIVE_VERSION}' does not match expected '${VERSION}'"

  install -d -m 0755 "${ROOT}" "${ROOT}/releases"
  if [[ ! -d "${ROOT}/releases/${VERSION}" ]]; then
    STAGE_DIR="${WORK_DIR}/stage"
    mkdir -p "${STAGE_DIR}"
    # Extract under umask 022 so non-root worker daemons (hp-executor, hp-agent) can read the release.
    (umask 022 && tar -xzf "${ARCHIVE}" --no-same-owner --no-same-permissions -C "${STAGE_DIR}")
    mv -- "${STAGE_DIR}/hosting-panel-${VERSION}" "${ROOT}/releases/${VERSION}"
  fi
  chmod -R a+rX "${ROOT}/releases/${VERSION}"
  ln -sfn "releases/${VERSION}" "${ROOT}/current.new" && mv -T -- "${ROOT}/current.new" "${ROOT}/current"

  if [[ -f "${ROOT}/current/infra/linux/lib/age.sh" ]]; then
    # shellcheck source=lib/age.sh
    . "${ROOT}/current/infra/linux/lib/age.sh"
    install_age
  fi
  # Source lib/release.sh before lib/node.sh (lib/node.sh requires _hp_semver_re).
  # shellcheck disable=SC1091
  . "${ROOT}/current/infra/linux/lib/release.sh"
  # shellcheck disable=SC1091
  . "${ROOT}/current/infra/linux/lib/node.sh"
  NODE_VERSION="$(release_node_version < "${ROOT}/current/RELEASE.json")" ||
    die 1 "RELEASE.json has no valid Node.js version"
  if ! node_installed "${NODE_VERSION}"; then
    node_fetch "${NODE_VERSION}" || die 1 "Failed to download Node.js v${NODE_VERSION}"
    node_activate "${NODE_VERSION}" || die 1 "Failed to activate Node.js v${NODE_VERSION}"
  fi
  info "Installed release ${VERSION} and Node.js v${NODE_VERSION}"
  emit_step "node_release" "succeeded" "Release ${VERSION} and Node.js v${NODE_VERSION} installed"
fi

# ==============================================================================
# STEP 4: Worker users, directories, systemd units & role-aware firewall
# ==============================================================================
CURRENT_STEP="system_firewall"
emit_step "system_firewall" "running" "Configuring worker users, systemd units, and role-aware firewall"

WORKER_UNITS=(
  "hp-docker-executor.service"
  "hp-host-agent.service"
  "hp-unit-restart@.path"
  "hp-unit-restart@.service"
  "hp-panel-update.path"
  "hp-panel-update.service"
  "hp-os-refresh.path"
  "hp-os-refresh.service"
  "hp-os-upgrade.path"
  "hp-os-upgrade.service"
  "hp-worker-decommission.path"
  "hp-worker-decommission.service"
)

if ((DRY_RUN)); then
  plan "would ensure system group hp-ipc and users hp-executor (docker,hp-ipc), hp-agent (hp-ipc), hp-mariadb"
  plan "would provision ${STATE_DIR}, /var/lib/hosting-panel, /run/hosting-panel, ${STATE_DIR}/worker-mode"
  plan "would install worker-only systemd units: ${WORKER_UNITS[*]} (no PostgreSQL, hp-api, or hp-web)"
  if ((SKIP_FIREWALL)); then
    plan "skip firewall (--skip-firewall)"
  else
    EDGE_HTTP_ENABLED=0
    if ((HAS_EDGE_ROLE)) && [[ "${EFFECTIVE_NETWORK_EXPOSURE}" != "nat-outbound" ]]; then
      EDGE_HTTP_ENABLED=1
    fi
    WG_PLAN="UDP ${WG_PORT} WireGuard"
    [[ "${EFFECTIVE_NETWORK_EXPOSURE}" != "nat-outbound" ]] || WG_PLAN="outbound-only WireGuard (no inbound UDP)"
    plan "would install role-aware nftables (SSH: ${SSH_PORTS_CSV}, ${WG_PLAN}, edge 80/443=${EDGE_HTTP_ENABLED}, exposure=${EFFECTIVE_NETWORK_EXPOSURE})"
    while IFS= read -r _nft_line; do
      plan "  ${_nft_line}"
    done < <(render_worker_nftables "${SSH_PORTS_CSV}" "${HAS_EDGE_ROLE}" "${WG_PORT}" "${EFFECTIVE_NETWORK_EXPOSURE}")
  fi
  emit_step "system_firewall" "succeeded" "Dry-run: worker runtime and firewall planned"
else
  NOLOGIN="/usr/sbin/nologin"
  [[ -x "${NOLOGIN}" ]] || NOLOGIN="/sbin/nologin"

  getent group hp-ipc >/dev/null 2>&1 || groupadd --system hp-ipc
  getent group docker >/dev/null 2>&1 || die 1 "Group 'docker' does not exist"

  ensure_user() {
    local u="$1" g="$2"
    if ! id -u "${u}" >/dev/null 2>&1; then
      useradd --system --user-group --home-dir /nonexistent --no-create-home --shell "${NOLOGIN}" "${u}"
    else
      usermod --shell "${NOLOGIN}" "${u}"
    fi
    [[ -z "${g}" ]] || usermod -a -G "${g}" "${u}"
  }

  ensure_user "hp-executor" "docker,hp-ipc"
  ensure_user "hp-agent" "hp-ipc"
  ensure_user "hp-mariadb" ""

  install -d -m 0750 -o root -g hp-ipc "${STATE_DIR}"
  install -m 0640 -o root -g hp-ipc "${ROOT}/current/infra/linux/nftables-dedicated.conf" "${STATE_DIR}/nftables-dedicated.conf"

  gen_hex_key() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }
  if [[ ! -s "${STATE_DIR}/ipc.key" ]]; then
    tmp_k="$(mktemp "${STATE_DIR}/.ipc.key.XXXXXX")"
    chmod 0400 "${tmp_k}"
    printf '%s' "$(gen_hex_key)" > "${tmp_k}"
    chown root:hp-ipc "${tmp_k}"
    chmod 0440 "${tmp_k}"
    mv -f "${tmp_k}" "${STATE_DIR}/ipc.key"
  fi
  if [[ ! -s "${STATE_DIR}/backup.key" ]]; then
    tmp_k="$(mktemp "${STATE_DIR}/.backup.key.XXXXXX")"
    chmod 0400 "${tmp_k}"
    printf '%s' "$(gen_hex_key)" > "${tmp_k}"
    chown root:hp-executor "${tmp_k}"
    chmod 0440 "${tmp_k}"
    mv -f "${tmp_k}" "${STATE_DIR}/backup.key"
  fi
  if [[ ! -s "${STATE_DIR}/mariadb-root.key" ]]; then
    tmp_k="$(mktemp "${STATE_DIR}/.mariadb-root.key.XXXXXX")"
    chmod 0400 "${tmp_k}"
    printf '%s' "$(gen_hex_key)" > "${tmp_k}"
    chown hp-mariadb:hp-executor "${tmp_k}"
    chmod 0440 "${tmp_k}"
    mv -f "${tmp_k}" "${STATE_DIR}/mariadb-root.key"
  fi
  if [[ ! -e "${STATE_DIR}/executor.env" ]]; then
    install -m 0400 -o root -g root /dev/null "${STATE_DIR}/executor.env"
  fi

  # Worker-mode marker so hp-update manages only hp-host-agent + hp-docker-executor
  printf 'roles=%s\n' "${NODE_ROLES}" > "${WORK_DIR}/worker-mode"
  install -m 0644 -o root -g root "${WORK_DIR}/worker-mode" "${STATE_DIR}/worker-mode"

  install -d -m 0755 /usr/local/sbin
  install -m 0750 -o root -g root "${ROOT}/current/infra/linux/hp-update" /usr/local/sbin/hp-update
  install -m 0750 -o root -g root "${ROOT}/current/infra/linux/hp-decommission-worker" /usr/local/sbin/hp-decommission-worker

  install -d -m 0750 -o root -g hp-ipc /var/lib/hosting-panel
  install -d -m 0750 -o hp-executor -g hp-ipc /var/lib/hosting-panel/ingress /var/lib/hosting-panel/ingress/static /var/lib/hosting-panel/ingress/dynamic /var/lib/hosting-panel/sites /var/lib/hosting-panel/mariadb
  install -d -m 0700 -o hp-executor -g hp-executor /var/lib/hosting-panel/ingress/acme /var/lib/hosting-panel/ingress/dynamic/manual-certs /var/lib/hosting-panel/sftp /var/lib/hosting-panel/backups
  install -d -m 0700 -o hp-mariadb -g hp-mariadb /var/lib/hosting-panel/mariadb/data
  install -d -m 0755 -o hp-executor -g hp-executor /var/lib/hosting-panel/site-mail /var/lib/hosting-panel/site-php /var/lib/hosting-panel/phpmyadmin
  install -d -m 2700 -o hp-executor -g hp-executor /var/lib/hosting-panel/backups/transfers
  install -d -m 2770 -o hp-executor -g hp-executor /var/lib/hosting-panel/local-repos
  install -d -m 2770 -o root -g hp-ipc /var/lib/hosting-panel/panel-dump

  install -m 0644 -o root -g root "${ROOT}/current/infra/systemd/hosting-panel-tmpfiles.conf" /etc/tmpfiles.d/hosting-panel.conf
  systemd-tmpfiles --create /etc/tmpfiles.d/hosting-panel.conf >/dev/null 2>&1 || true

  for u in "${WORKER_UNITS[@]}"; do
    install -m 0644 -o root -g root "${ROOT}/current/infra/systemd/${u}" "/etc/systemd/system/${u}"
  done
  systemctl daemon-reload
  systemctl enable --now hp-unit-restart@hp-docker-executor.path hp-unit-restart@hp-host-agent.path hp-panel-update.path hp-os-refresh.path hp-os-upgrade.path hp-worker-decommission.path >/dev/null 2>&1 || true

  if ((SKIP_FIREWALL)); then
    info "Firewall skipped (--skip-firewall)"
  else
    EDGE_HTTP_ENABLED=0
    if ((HAS_EDGE_ROLE)) && [[ "${EFFECTIVE_NETWORK_EXPOSURE}" != "nat-outbound" ]]; then
      EDGE_HTTP_ENABLED=1
    fi
    NFT_DST="/etc/nftables.d/hosting-panel-worker.nft"
    install -d -m 0755 /etc/nftables.d
    render_worker_nftables "${SSH_PORTS_CSV}" "${HAS_EDGE_ROLE}" "${WG_PORT}" "${EFFECTIVE_NETWORK_EXPOSURE}" > "${WORK_DIR}/worker.nft"
    nft -f "${WORK_DIR}/worker.nft"
    install -m 0644 -o root -g root "${WORK_DIR}/worker.nft" "${NFT_DST}"
    [[ -e /etc/nftables.conf ]] || printf '#!/usr/sbin/nft -f\n' >/etc/nftables.conf
    grep -qxF "include \"${NFT_DST}\"" /etc/nftables.conf || printf 'include "%s"\n' "${NFT_DST}" >>/etc/nftables.conf
    systemctl enable nftables >/dev/null 2>&1 || true
    info "Installed worker nftables (SSH: ${SSH_PORTS_CSV}, WireGuard UDP ${WG_PORT}, exposure=${EFFECTIVE_NETWORK_EXPOSURE}, edge 80/443=${EDGE_HTTP_ENABLED})"
  fi

  emit_step "system_firewall" "succeeded" "Worker runtime and role-aware firewall configured"
fi

# ==============================================================================
# STEP 5: Control Plane enrollment & TLS pinning
# ==============================================================================
CURRENT_STEP="enroll_tls"
emit_step "enroll_tls" "running" "Enrolling worker node with Control Plane and pinning credentials"

ENROLL_ARGS=(
  --control-plane-url "${CONTROL_PLANE_URL}"
)
[[ -z "${NODE_HOSTNAME}" ]] || ENROLL_ARGS+=(--hostname "${NODE_HOSTNAME}")
[[ -z "${NODE_IPV4}" ]] || ENROLL_ARGS+=(--ipv4 "${NODE_IPV4}")
[[ -z "${NODE_NETWORK_EXPOSURE}" ]] || ENROLL_ARGS+=(--network-exposure "${NODE_NETWORK_EXPOSURE}")
[[ -z "${NODE_PUBLIC_IPV4}" ]] || ENROLL_ARGS+=(--public-ipv4 "${NODE_PUBLIC_IPV4}")
[[ -z "${CA_CERT_SRC}" ]] || ENROLL_ARGS+=(--ca-cert "${CA_CERT_SRC}")
[[ -z "${CA_CERT_SHA256}" ]] || ENROLL_ARGS+=(--ca-sha256 "${CA_CERT_SHA256}")

if ((DRY_RUN)); then
  plan "would execute enroll-worker.sh --control-plane-url ${CONTROL_PLANE_URL} (token via HP_ENROLLMENT_TOKEN env)${NODE_NETWORK_EXPOSURE:+ --network-exposure ${NODE_NETWORK_EXPOSURE}}${NODE_PUBLIC_IPV4:+ --public-ipv4 ${NODE_PUBLIC_IPV4}}${CA_CERT_SRC:+ --ca-cert <pinned>}"
  emit_step "enroll_tls" "succeeded" "Dry-run: Control Plane enrollment planned"
else
  HP_ENROLLMENT_TOKEN="${ENROLLMENT_TOKEN}" bash "${ROOT}/current/infra/linux/enroll-worker.sh" "${ENROLL_ARGS[@]}"
  unset ENROLLMENT_TOKEN ENROLL_ARGS
  emit_step "enroll_tls" "succeeded" "Worker enrolled with Ed25519 identity and outbound node.env"
fi

# ==============================================================================
# STEP 6: WireGuard mesh (non-blocking)
# ==============================================================================
CURRENT_STEP="wireguard"
emit_step "wireguard" "running" "Configuring WireGuard mesh interface hp-wg0"

if ((DRY_RUN)); then
  if [[ "${EFFECTIVE_NETWORK_EXPOSURE}" == "nat-outbound" ]]; then
    plan "would install /etc/wireguard/hp-wg0.conf and activate wg-quick@hp-wg0 (outbound-only WireGuard with PersistentKeepalive=25)"
  else
    plan "would install /etc/wireguard/hp-wg0.conf and activate wg-quick@hp-wg0 (non-blocking if UDP ${WG_PORT} is closed)"
  fi
  printf '[HP-WG-STATUS skipped]\n'
  emit_step "wireguard" "succeeded" "Dry-run: WireGuard mesh planned"
else
  if [[ -r "${STATE_DIR}/node.env" ]]; then
    NFT_NEEDS_UPDATE=0
    ENROLLED_WG_PORT="$(sed -n 's/^HP_WIREGUARD_PORT=//p' "${STATE_DIR}/node.env" | head -n1 || true)"
    if [[ "${ENROLLED_WG_PORT}" =~ ^[1-9][0-9]*$ ]] && (( ENROLLED_WG_PORT >= 1024 && ENROLLED_WG_PORT <= 65535 )) && [[ "${ENROLLED_WG_PORT}" != "${WG_PORT}" ]]; then
      WG_PORT="${ENROLLED_WG_PORT}"
      NFT_NEEDS_UPDATE=1
    fi
    ENROLLED_EXPOSURE="$(sed -n 's/^HP_NETWORK_EXPOSURE=//p' "${STATE_DIR}/node.env" | head -n1 || true)"
    case "${ENROLLED_EXPOSURE}" in
      public-direct|nat-outbound|nat-port-forwarded)
        if [[ "${ENROLLED_EXPOSURE}" != "${EFFECTIVE_NETWORK_EXPOSURE}" ]]; then
          EFFECTIVE_NETWORK_EXPOSURE="${ENROLLED_EXPOSURE}"
          NFT_NEEDS_UPDATE=1
        fi
        ;;
    esac
    ENROLLED_ROLES="$(sed -n 's/^HP_NODE_ROLES=//p' "${STATE_DIR}/node.env" | head -n1 || true)"
    if [[ -n "${ENROLLED_ROLES}" ]]; then
      validate_roles_csv "${ENROLLED_ROLES}" "node.env HP_NODE_ROLES" 1
      if ((PARSED_HAS_EDGE != HAS_EDGE_ROLE)); then
        HAS_EDGE_ROLE="${PARSED_HAS_EDGE}"
        NFT_NEEDS_UPDATE=1
      fi
    fi
    if ((HAS_EDGE_ROLE)) && [[ "${EFFECTIVE_NETWORK_EXPOSURE}" == "nat-outbound" ]]; then
      die 1 "NAT-outbound nodes cannot serve as public Edge nodes (HP_NODE_ROLES=${ENROLLED_ROLES:-${NODE_ROLES}}, HP_NETWORK_EXPOSURE=${EFFECTIVE_NETWORK_EXPOSURE})"
    fi
    if ((SKIP_FIREWALL == 0 && NFT_NEEDS_UPDATE == 1)); then
      EDGE_HTTP_ENABLED=0
      if ((HAS_EDGE_ROLE)) && [[ "${EFFECTIVE_NETWORK_EXPOSURE}" != "nat-outbound" ]]; then
        EDGE_HTTP_ENABLED=1
      fi
      NFT_DST="/etc/nftables.d/hosting-panel-worker.nft"
      render_worker_nftables "${SSH_PORTS_CSV}" "${HAS_EDGE_ROLE}" "${WG_PORT}" "${EFFECTIVE_NETWORK_EXPOSURE}" > "${WORK_DIR}/worker.nft"
      nft -f "${WORK_DIR}/worker.nft"
      install -m 0644 -o root -g root "${WORK_DIR}/worker.nft" "${NFT_DST}"
      info "Updated worker nftables (WireGuard UDP ${WG_PORT}, exposure=${EFFECTIVE_NETWORK_EXPOSURE}, edge 80/443=${EDGE_HTTP_ENABLED})"
    fi
  fi
  WG_SRC="${STATE_DIR}/wireguard-hp-wg0.conf"
  if [[ -s "${WG_SRC}" ]]; then
    install -d -m 0700 /etc/wireguard
    install -m 0600 -o root -g root "${WG_SRC}" /etc/wireguard/hp-wg0.conf
    if systemctl enable --now wg-quick@hp-wg0 >/dev/null 2>&1 || systemctl restart wg-quick@hp-wg0 >/dev/null 2>&1; then
      # Check if a peer endpoint exists and handshake succeeds (non-blocking)
      if grep -q '^Endpoint =' /etc/wireguard/hp-wg0.conf && wg show hp-wg0 latest-handshakes 2>/dev/null | awk '$2 > 0 { found=1 } END { exit(found ? 0 : 1) }'; then
        printf '[HP-WG-STATUS connected]\n'
        emit_step "wireguard" "succeeded" "WireGuard hp-wg0 active and peered"
      else
        printf '[HP-WG-STATUS configured_pending_udp]\n'
        emit_step "wireguard" "warning" "WireGuard hp-wg0 configured; open UDP ${WG_PORT} on provider firewalls to complete data-plane mesh"
      fi
    else
      printf '[HP-WG-STATUS configured_pending_udp]\n'
      emit_step "wireguard" "warning" "WireGuard config written to /etc/wireguard/hp-wg0.conf (interface activation pending kernel/UDP ${WG_PORT})"
    fi
  else
    printf '[HP-WG-STATUS configured_pending_udp]\n'
    emit_step "wireguard" "warning" "Control Plane has no WireGuard peer key yet; outbound HTTPS control channel remains active"
  fi
fi

# ==============================================================================
# STEP 7: Start worker daemons & verify local readiness
# ==============================================================================
CURRENT_STEP="start_verify"
emit_step "start_verify" "running" "Starting hp-host-agent and hp-docker-executor in outbound tunnel mode"

if ((DRY_RUN)); then
  plan "would systemctl enable + restart hp-host-agent hp-docker-executor and verify both units active"
  emit_step "start_verify" "succeeded" "Dry-run: worker daemons start planned"
  CURRENT_STEP=""
  printf '\nDry run complete: nothing was changed.\n'
  exit 0
fi

systemctl enable hp-host-agent hp-docker-executor >/dev/null 2>&1
systemctl restart hp-host-agent hp-docker-executor

READY=0
for _i in $(seq 1 30); do
  if systemctl is-active --quiet hp-host-agent && systemctl is-active --quiet hp-docker-executor; then
    READY=1
    break
  fi
  sleep 1
done

if ((READY == 0)); then
  die 5 "Worker daemons failed to stay active (inspect: journalctl -u hp-host-agent -u hp-docker-executor -n 100)"
fi

emit_step "start_verify" "succeeded" "hp-host-agent and hp-docker-executor are active and connecting to Control Plane"
CURRENT_STEP=""
printf '\nWorker node bootstrap completed successfully.\n'
