#!/usr/bin/env bash
# ==============================================================================
# Hosting Panel — fresh-server installer (Ubuntu 24.04/26.04, Debian 12/13, x86_64).
# Every step is idempotent: rerunning on an installed server never regenerates keys,
# secrets or the DB password and never recreates the administrator.
# ==============================================================================

usage() {
  cat <<'EOF'
Usage: sudo bash install.sh --hostname <fqdn> --admin-email <email> --admin-name "<name>"
                            [--acme-email <email>] [--ipv4 <addr>] [--ipv6 <addr> | --ipv6 none]
                            [--version <v> | --archive <path>] [--acme-staging]
                            [--skip-firewall] [--dry-run] [--allow-other-linux]

  --acme-email   Let's Encrypt contact email (default: --admin-email). Must be a real address:
                 Let's Encrypt rejects example.com, *.test and similar reserved domains.
  --ipv4         Public IPv4 of this server; once the panel has recorded one, only this flag
                 changes it (default: the one the last run used, else the source address of the
                 default route, recorded only if the panel has none yet).
  --ipv6         Public IPv6 of this server, never detected; none removes the recorded one
                 (default: the recorded IPv6, if any, stays as it is).
  --version      Release to install (default: latest GitHub release).
  --archive      Local hosting-panel-<v>-linux-x64.tar.gz (its .sha256 must sit next to it).
  --skip-firewall  Do not install the panel nftables ruleset (you manage the firewall yourself).
  --dry-run      Print the plan; changes nothing, needs neither root nor network.

The admin password is prompted (hidden, twice, >= 12 chars). For automation only, HP_ADMIN_PASSWORD
is read instead; never put it on a command line (shell history, ps).

Exit codes: 0 ok, 1 step failed, 2 bad arguments (or archive VERSION differs from its file
name, or the release is older or newer than the installed one), 3 unsupported OS/architecture or no
docker-ce/postgresql-18 for this release or Docker older than 28, 4 checksum failure, 5 health check timeout,
6 docker0 has no IPv4, 7 SSH is not on port 22 (use --skip-firewall).
EOF
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/os.sh
. "${SCRIPT_DIR}/lib/os.sh"
# shellcheck source=lib/release.sh
. "${SCRIPT_DIR}/lib/release.sh"
# shellcheck source=lib/common.sh
. "${SCRIPT_DIR}/lib/common.sh"

STATE_DIR="${HP_INSTALL_STATE_DIR:-/etc/hosting-panel}"
ROOT="${HP_INSTALL_ROOT:-/opt/hosting-panel}"
STEP=0
STEP_NAME=""
TOTAL=12

die() { # die <code> <message>
  printf '[ERROR] %s\n' "$2" >&2
  exit "$1"
}

step() {
  STEP="$1"
  STEP_NAME="$2"
  printf '\n[STEP %s/%s] %s\n' "$STEP" "$TOTAL" "$STEP_NAME"
}

plan() { printf '  [DRY-RUN] %s\n' "$*"; }
info() { printf '  %s\n' "$*"; }
is_private_ipv4() { # is_private_ipv4 <addr>: RFC1918, CGNAT, loopback, link-local
  local a b
  IFS=. read -r a b _ <<<"$1"
  case "${a}.${b}" in
    10.* | 127.* | 192.168 | 169.254 | 100.6[4-9] | 100.[7-9][0-9] | 100.1[01][0-9] | 100.12[0-7]) return 0 ;;
    172.1[6-9] | 172.2[0-9] | 172.3[01]) return 0 ;;
  esac
  return 1
}
# recorded_ipv4_warning <hp-accounts setup output> <IPv4 of this run>: a rerun of an older installer could leave
# executor.env and the panel with different addresses. Only --ipv4 changes the recorded one, so this only tells.
recorded_ipv4_warning() {
  local recorded
  # Whatever sits between the quotes, as JSON printed it: [^"]* would stop at an escaped quote and stay silent.
  # An empty value stays silent too (setup always writes one; an empty row needs a hand edit).
  recorded="$(sed -n 's/^{"recordedIpv4":"\(.*\)"}$/\1/p' <<<"$1")"
  [[ -n "${recorded}" && "${recorded}" != "$2" ]] || return 0
  info "WARNING: the panel has ${recorded} recorded as this server's public IPv4, but this run uses $2. Run the installer again with --ipv4 <address> to record the right one."
}

# Rewrites KEY=VALUE lines in an env file atomically (0400 root:root); other lines are kept
# byte for byte, missing keys are appended. Values are never printed.
set_env_keys() {
  local file="$1" kv line key tmp
  shift
  local -A want=() seen=()
  for kv in "$@"; do want["${kv%%=*}"]="${kv#*=}"; done
  tmp="$(mktemp "$(dirname -- "${file}")/.env.XXXXXX")" || return 1
  {
    while IFS= read -r line || [[ -n "${line}" ]]; do
      key="${line%%=*}"
      # ${arr[$k]+x}, not -v: -v re-expands the subscript.
      if [[ "${line}" == *=* && -n "${key}" && -n "${want[${key}]+x}" ]]; then
        printf '%s=%s\n' "${key}" "${want[${key}]}"
        seen["${key}"]=1
      else
        printf '%s\n' "${line}"
      fi
    done <"${file}"
    for kv in "$@"; do # argument order, so appended lines are deterministic
      key="${kv%%=*}"
      [[ -n "${seen[${key}]+x}" ]] || printf '%s=%s\n' "${key}" "${want[${key}]}"
    done
  } >"${tmp}" || { rm -f -- "${tmp}"; return 1; }
  if ! install -m 0400 -o root -g root "${tmp}" "${file}.new" || ! mv -f -- "${file}.new" "${file}"; then
    rm -f -- "${tmp}" "${file}.new"
    return 1
  fi
  rm -f -- "${tmp}"
}

# The panel database may hold a restored copy: ask it as hosting_panel, never as a superuser.
panel_has_admin() { # <api.env>: prints 1 when an administrator exists; a failed query means none
  [[ "$(env_value "$1" DATABASE_URL)" =~ ^postgresql://hosting_panel:([A-Za-z0-9._~-]+)@127\.0\.0\.1:5432/hosting_panel$ ]] || return 0
  PGPASSWORD="${BASH_REMATCH[1]}" psql -X -qtA -h 127.0.0.1 -U hosting_panel -d hosting_panel \
    -c "select 1 from public.users where platform_role = 'infrastructure_admin' limit 1" 2>/dev/null || true
}

ufw_active() { command -v ufw >/dev/null 2>&1 && LC_ALL=C ufw status 2>/dev/null | grep -q '^Status: active'; }
docker0_ipv4() { { ip -4 -o addr show docker0 2>/dev/null || true; } | awk '{split($4, a, "/"); print a[1]; exit}'; }

# Prints the docker0 IPv4 the web console binds to; exit 6 rather than binding to all interfaces.
panel_bind_address() {
  local b
  b="$(docker0_ipv4)"
  [[ -n "${b}" ]] || die 6 "docker0 has no IPv4 address; is Docker running with its default bridge? (refusing to bind the web console to all interfaces)"
  printf '%s\n' "${b}"
}

# The proxy keeps its default route through GwPriority (O2), which needs Docker Engine API >= 1.48.
require_docker_api() {
  local api
  api="$(docker version --format '{{.Server.APIVersion}}' 2>/dev/null || true)"
  [[ "$(printf '%s\n1.48\n' "${api:-0}" | sort -V | head -n1)" == "1.48" ]] ||
    die 3 "Docker Engine API ${api:-unknown} is older than 1.48 (Docker 28); upgrade it: apt-get install --only-upgrade docker-ce docker-ce-cli"
}

ports_only() { { grep -E '^[0-9]+$' || true; } | sort -un; }

# Ports SSH listens on, one per line (empty if unknown), from the FIRST source that yields any:
# live listeners owned by sshd (`ss -ltnpH`, $1); else an active ssh.socket's Listen= entries
# (`addr:port (Stream)`, [v6]:port too, $2); else `sshd -T` ($3), where ListenAddress overrides
# Port. Never merged, and generic "systemd" ss lines are ignored (unrelated socket units).
sshd_ports_from() { # <ss -ltnpH output> <ssh.socket Listen output> <sshd -T output>
  local p
  p="$(awk '/"sshd"/ {n = split($4, a, ":"); print a[n]}' <<<"$1" | ports_only)"
  [[ -n "${p}" ]] || p="$(awk '{for (i = 2; i <= NF; i++) if ($i == "(Stream)") {n = split($(i - 1), a, ":"); print a[n]}}' <<<"$2" | ports_only)"
  if [[ -z "${p}" ]]; then
    p="$(awk '$1 == "listenaddress" {n = split($2, a, ":"); print a[n]}' <<<"$3" | ports_only)"
    [[ -n "${p}" ]] || p="$(awk '$1 == "port" {print $2}' <<<"$3" | ports_only)"
  fi
  [[ -z "${p}" ]] || printf '%s\n' "${p}"
}

sshd_ports() {
  local unit listen=""
  for unit in ssh.socket sshd.socket; do # Debian/Ubuntu name it ssh, others sshd
    if systemctl is-active --quiet "${unit}" 2>/dev/null; then
      listen="$(systemctl show -p Listen --value "${unit}" 2>/dev/null || true)"
      break
    fi
  done
  sshd_ports_from "$(ss -ltnpH 2>/dev/null || true)" "${listen}" "$(sshd -T 2>/dev/null || true)"
}

# Adds an apt repo and checks the package has a candidate; on any failure removes what it added
# (a broken .list would break every later apt run) and exits 3.
add_apt_repo() { # <keyring name> <key url> <list name> <repo line> <package> <message>
  local key="/etc/apt/keyrings/$1.asc" list="/etc/apt/sources.list.d/$3.list" new_key=0 candidate="" updated=0
  [[ -e "${key}" ]] || new_key=1
  if ! curl -fsSL --retry 3 --connect-timeout 15 "$2" -o "${key}"; then
    ((new_key == 0)) || rm -f -- "${key}"
    die 1 "Cannot download the $1 apt key from $2"
  fi
  chmod 0644 "${key}"
  printf '%s\n' "$4" >"${list}"
  chmod 0644 "${list}"
  if apt_get update -q; then
    updated=1
    candidate="$(LC_ALL=C apt-cache policy "$5" | awk '/Candidate:/ {print $2}')"
  fi
  if [[ -z "${candidate}" || "${candidate}" == "(none)" ]]; then
    rm -f -- "${list}"
    ((new_key == 0)) || rm -f -- "${key}"
    # A failed update has nothing to refresh, and asking again would wait for a busy lock a second time.
    if ((updated)); then
      apt_get update -q >/dev/null 2>&1 || true
      die 3 "$6"
    fi
    die 3 "apt-get update failed (the package manager was busy, the network, or this repository has nothing for this system yet); see the lines above, then rerun the installer."
  fi
}

DOWNLOAD_DIR=""

on_exit() {
  local rc=$?
  [[ -z "${DOWNLOAD_DIR}" ]] || rm -rf -- "${DOWNLOAD_DIR}"
  if ((rc != 0 && STEP > 0)); then
    printf '\n[ERROR] Step %s/%s (%s) failed with exit code %s.\n' "${STEP}" "${TOTAL}" "${STEP_NAME}" "${rc}" >&2
    printf '[ERROR] Fix the cause above, then rerun (it is safe to rerun):\n  sudo bash %q' "${SCRIPT_DIR}/install.sh" >&2
    printf ' %q' "${ORIG_ARGS[@]}" >&2
    printf '\n' >&2
  fi
}

main() {
  set -euo pipefail
  umask 027
  ORIG_ARGS=("$@")

  local hostname="" admin_email="" admin_name="" acme_email="" ipv4="" ipv6="" version="" archive=""
  local acme_staging=false dry_run=0 allow_other=0 skip_firewall=0 ipv6_given=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --hostname | --admin-email | --admin-name | --acme-email | --ipv4 | --ipv6 | --version | --archive)
        [[ $# -ge 2 ]] || { usage >&2; die 2 "$1 needs a value"; }
        case "$1" in
          --hostname) hostname="${2,,}" ;;
          --admin-email) admin_email="$2" ;;
          --admin-name) admin_name="$2" ;;
          --acme-email) acme_email="$2" ;;
          --ipv4) ipv4="$2" ;;
          --ipv6) ipv6="$2"; ipv6_given=1 ;;
          --version) version="$2" ;;
          --archive) archive="$2" ;;
        esac
        shift 2
        ;;
      --acme-staging) acme_staging=true; shift ;;
      --dry-run) dry_run=1; shift ;;
      --skip-firewall) skip_firewall=1; shift ;;
      --allow-other-linux) allow_other=1; shift ;;
      --help | -h) usage; exit 0 ;;
      *) usage >&2; die 2 "Unknown argument: $1" ;;
    esac
  done

  # Validation at the trust boundary: these values end up in env files and DB rows.
  local fqdn_re='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
  local email_re='^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  local ipv6_re='^[0-9A-Fa-f.:]+$'
  [[ -n "${hostname}" ]] || { usage >&2; die 2 "--hostname is required"; }
  [[ "${hostname}" =~ ${fqdn_re} ]] || die 2 "Invalid --hostname: ${hostname}"
  [[ "${admin_email}" =~ ${email_re} ]] || die 2 "Missing or invalid --admin-email"
  [[ -n "${admin_name}" && "${admin_name}" != *$'\n'* ]] || die 2 "Missing or invalid --admin-name"
  acme_email="${acme_email:-${admin_email}}"
  [[ "${acme_email}" =~ ${email_re} ]] || die 2 "Invalid --acme-email"
  local acme_domain="${acme_email##*@}"
  case "${acme_domain}" in
    example.com | example.net | example.org | *.example | *.test | *.invalid | *.localhost)
      die 2 "Use a real --acme-email: Let's Encrypt rejects ${acme_domain}" ;;
  esac
  [[ -z "${ipv4}" || "${ipv4}" =~ ${_hp_ipv4_re} ]] || die 2 "Invalid --ipv4: ${ipv4}"
  # Only the shape: hp-accounts setup parses the address, and refuses one that cannot be public, before storing it.
  if ((ipv6_given)) && [[ "${ipv6}" != none ]] && ! [[ "${ipv6}" =~ ${ipv6_re} && "${ipv6}" == *:*:* ]]; then
    die 2 "Invalid --ipv6: ${ipv6} (an IPv6 address without brackets, zone or prefix length, or none)"
  fi
  [[ -z "${version}" || -z "${archive}" ]] || die 2 "--version and --archive are mutually exclusive"
  [[ -z "${version}" || "${version}" == latest || "${version}" =~ ${_hp_semver_re} ]] || die 2 "Invalid --version: ${version}"
  version="${version:-latest}"
  if [[ -n "${archive}" ]]; then
    [[ "$(basename -- "${archive}")" =~ ^hosting-panel-([0-9]+\.[0-9]+\.[0-9]+)-linux-x64\.tar\.gz$ ]] ||
      die 2 "--archive must be named hosting-panel-<version>-linux-x64.tar.gz"
    version="${BASH_REMATCH[1]}"
    archive="$(cd "$(dirname -- "${archive}")" 2>/dev/null && pwd)/$(basename -- "${archive}")" || die 2 "--archive directory not found"
  fi

  local admin_done=0 admin_password="${HP_ADMIN_PASSWORD:-}"
  unset HP_ADMIN_PASSWORD # keep it out of every child's environment; only hp-accounts gets it
  [[ -e "${STATE_DIR}/admin-created" ]] && admin_done=1
  if [[ -n "${admin_password}" && ${#admin_password} -lt 12 ]]; then
    die 2 "HP_ADMIN_PASSWORD must be at least 12 characters"
  fi

  if ((dry_run == 0)); then
    [[ -z "${HP_NFT_SIGN_FILE:-}" ]] || die 2 "HP_NFT_SIGN_FILE is only for --dry-run tests"
    [[ "${ROOT}" == /opt/hosting-panel ]] || die 2 "HP_INSTALL_ROOT is only for --dry-run tests"
    [[ "${EUID}" -eq 0 ]] || die 1 "Run as root (sudo), or pass --dry-run."
    [[ "${STATE_DIR}" == /etc/hosting-panel ]] || die 2 "HP_INSTALL_STATE_DIR is only for --dry-run tests"
    if ((admin_done == 0)) && [[ -z "${admin_password}" ]]; then
      local again
      read -rsp "Password for the first administrator (min 12 chars): " admin_password </dev/tty ||
        die 2 "No terminal for the password prompt: set HP_ADMIN_PASSWORD"
      echo
      read -rsp "Repeat the password: " again </dev/tty; echo
      [[ "${admin_password}" == "${again}" ]] || die 2 "Passwords do not match"
      [[ ${#admin_password} -ge 12 ]] || die 2 "Password must be at least 12 characters"
    fi
  fi
  trap on_exit EXIT
  export DEBIAN_FRONTEND=noninteractive

  # ---------------------------------------------------------------- 1
  step 1 "Operating system check"
  local os os_id codename
  export HP_ALLOW_OTHER_LINUX="${allow_other}"
  os="$(detect_supported_os)" || die 3 "Unsupported operating system."
  read -r os_id codename <<<"${os}"
  ((dry_run)) || [[ "$(uname -m)" == x86_64 ]] || die 3 "Only x86_64 is supported (release archives are linux-x64)."
  info "Detected ${os_id} ${codename}"
  # A "2 GB" VPS often reports 1.85-1.95 M kB, hence the 1,800,000 kB threshold; never blocks.
  local mem_kb
  mem_kb="$(awk '/^MemTotal:/ {print $2; exit}' "${HP_MEMINFO_FILE:-/proc/meminfo}" 2>/dev/null || true)"
  if [[ "${mem_kb}" =~ ^[0-9]+$ ]] && ((mem_kb < 1800000)); then
    info "WARNING: this server has $((mem_kb / 1024)) MB of RAM; at least 2 GB is required for WordPress sites and the database. Continuing."
  fi
  # SSH preflight (R9), done here so a lockout risk stops the install before anything changes.
  if ((skip_firewall)); then
    info "--skip-firewall: the panel firewall will not be installed"
  else
    local ports stubbed=0
    if ((dry_run)) && [[ -n "${HP_SS_OUTPUT+x}${HP_SSH_SOCKET_LISTEN+x}${HP_SSHD_T_OUTPUT+x}" ]]; then
      stubbed=1 # raw per-source outputs, test override
      ports="$(sshd_ports_from "${HP_SS_OUTPUT:-}" "${HP_SSH_SOCKET_LISTEN:-}" "${HP_SSHD_T_OUTPUT:-}")"
    elif ((dry_run)) && [[ -n "${HP_SSHD_PORTS+x}" ]]; then
      ports="$(tr ' ' '\n' <<<"${HP_SSHD_PORTS}" | grep . || true)"
    else
      ports="$(sshd_ports)"
    fi
    if [[ -z "${ports}" ]]; then
      if ((dry_run && !stubbed)); then
        info "SSH ports unknown (sshd -T needs root); the live run checks them"
      else
        die 7 "Cannot detect which port SSH listens on; the panel firewall only allows 22/80/443. Rerun with --skip-firewall and manage the firewall yourself."
      fi
    elif ! grep -qx 22 <<<"${ports}"; then
      die 7 "SSH listens on port $(paste -sd, <<<"${ports}"); the panel firewall only allows 22/80/443. Move SSH to 22 or rerun with --skip-firewall and manage the firewall yourself."
    else
      info "SSH listens on port 22"
    fi
  fi
  # The release is obtained and verified here, before any package is installed or changed.
  # Fresh 0700 dir: a predictable shared path would let a local user plant an archive root installs.
  if [[ -n "${archive}" ]] || ((dry_run == 0)); then
    DOWNLOAD_DIR="$(mktemp -d)" || die 1 "Cannot create a private download directory."
  fi
  if [[ -n "${archive}" ]]; then
    # Only the private copy is read from now on: the original could be swapped after the check.
    archive="$(stage_release_archive "${archive}" "${DOWNLOAD_DIR}")" || die 1 "Cannot copy --archive into ${DOWNLOAD_DIR}."
  elif ((dry_run)); then
    plan "would download release ${version} from github.com/${HP_RELEASE_REPO} and verify its .sha256"
  else
    command -v curl >/dev/null || die 1 "curl is required to download the release; install it or pass --archive."
    if [[ "${version}" == latest ]]; then
      version="$(latest_release_version)" || die 1 "Could not determine the latest release; pass --version."
      ORIG_ARGS+=(--version "${version}") # a rerun installs the same version
      info "Latest release: ${version}"
    fi
    archive="$(fetch_release "${version}" "${DOWNLOAD_DIR}")" || die 1 "Download of release ${version} failed."
  fi
  # Older over newer would run old code on a database the newer one migrated; newer over older is
  # an update, which hp-update does with its health check and rollback.
  local installed
  installed="$(current_version "${ROOT}")"
  if [[ "${version}" == latest ]]; then
    plan "would refuse the latest release unless it is the installed one (exit 2)"
  elif [[ -n "${installed}" ]] && version_gt "${installed}" "${version}"; then
    die 2 "${version} is older than the installed ${installed}; rerun the installer with --version ${installed}, or install an older release with hp-update --allow-downgrade."
  elif [[ -n "${installed}" && "${version}" != "${installed}" ]]; then
    die 2 "${version} is newer than the installed ${installed}; update with sudo hp-update --version ${version} (it checks health and rolls back), or rerun the installer with --version ${installed}."
  fi
  if [[ -n "${archive}" ]]; then
    verify_release_archive "${archive}" || die 4 "Release archive checksum verification failed: ${archive}"
    archive_has_version "${archive}" "${version}" ||
      die 2 "The archive does not contain hosting-panel-${version}/VERSION = ${version}; refusing a mislabelled archive."
    info "Release ${version} verified (${archive})"
  fi

  # ---------------------------------------------------------------- 2
  step 2 "apt prerequisites"
  if ((dry_run)); then
    plan "apt-get install -y ${HP_OS_PACKAGES[*]}"
  else
    apt_get update -q
    apt_get install -y -q --no-install-recommends "${HP_OS_PACKAGES[@]}"
    install -d -m 0755 /etc/apt/keyrings
  fi
  local ipv4_from="given with --ipv4" ipv4_flag=--ipv4 saved_ipv4
  # Behind NAT the default route leaves from a private address: a rerun keeps what the last run recorded.
  saved_ipv4="$(env_value "${STATE_DIR}/executor.env" HP_PANEL_IPV4)"
  [[ -n "${ipv4}" ]] || ipv4_flag=--ipv4-default
  if [[ -z "${ipv4}" && "${saved_ipv4}" =~ ${_hp_ipv4_re} ]]; then
    ipv4="${saved_ipv4}"
    ipv4_from="kept from the last run, HP_PANEL_IPV4 in ${STATE_DIR}/executor.env; pass --ipv4 to change it"
  elif [[ -z "${ipv4}" ]]; then
    ipv4_from="source address of the default route; pass --ipv4 to choose another"
    [[ -z "${saved_ipv4}" ]] ||
      ipv4_from="source address of the default route, since HP_PANEL_IPV4 in ${STATE_DIR}/executor.env is not a valid IPv4; pass --ipv4 to choose another"
    ipv4="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}')" || ipv4=""
    if [[ -z "${ipv4}" ]]; then
      ((dry_run)) && ipv4="<default-route-ipv4>" || die 2 "Cannot detect the server IPv4; pass --ipv4."
    fi
  fi
  info "Panel IPv4: ${ipv4} (${ipv4_from})"
  if ((ipv6_given == 0)); then
    info "Panel IPv6: not changed (pass --ipv6 <address> to record the server's public IPv6, --ipv6 none to remove it)"
  elif [[ "${ipv6}" == none ]]; then
    info "Panel IPv6: none (given with --ipv6: the recorded IPv6 is removed)"
  else
    info "Panel IPv6: ${ipv6} (given with --ipv6)"
  fi
  if is_private_ipv4 "${ipv4}"; then
    info "WARNING: ${ipv4} is a private address. Customers' A records must point to this server's public IPv4; if the server is behind NAT, rerun with --ipv4 <public address>."
  fi
  if ((dry_run == 0)) && ! { getent ahostsv4 "${hostname}" 2>/dev/null || true; } | awk '{print $1}' | grep -qxF "${ipv4}"; then
    info "WARNING: ${hostname} does not resolve to ${ipv4} yet. Create its A record now: until it resolves, the panel uses a temporary certificate and Let's Encrypt attempts for it fail."
  fi

  # ---------------------------------------------------------------- 3
  step 3 "Docker CE"
  local docker_repo="deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${os_id} ${codename} stable"
  info "repo: ${docker_repo}"
  if ((dry_run)); then
    if pkg_installed docker-ce; then plan "skip: docker-ce already installed"; else plan "would add the repo above and install docker-ce (removing docker.io/podman-docker/containerd/runc if present)"; fi
    plan "systemctl enable --now docker; require Docker Engine API >= 1.48"
  else
    if ! pkg_installed docker-ce; then
      local p remove=()
      for p in docker.io docker-compose docker-doc podman-docker containerd runc; do
        pkg_installed "${p}" && remove+=("${p}")
      done
      ((${#remove[@]} == 0)) || apt_get remove -y -q "${remove[@]}"
      add_apt_repo docker "https://download.docker.com/linux/${os_id}/gpg" docker "${docker_repo}" docker-ce \
        "Docker's apt repository has no docker-ce package for ${os_id} ${codename} (yet). See https://docs.docker.com/engine/install/ — the installer never falls back to the distro docker.io package."
      apt_get install -y -q docker-ce docker-ce-cli containerd.io
    else
      info "docker-ce already installed"
    fi
    systemctl enable --now docker
    require_docker_api
  fi

  # ---------------------------------------------------------------- 4
  step 4 "Node.js (exact version from the release)"
  # RELEASE.json (in the archive verified in step 1) names the Node version.
  local node_version="<RELEASE.json node>"
  if ((dry_run)); then
    plan "would install Node ${node_version} from https://nodejs.org/dist/v<v>/node-v<v>-linux-x64.tar.xz (verified against SHASUMS256.txt) into /opt/node-v<v>, symlink /usr/bin/node (skip if node --version matches)"
  else
    node_version="$(tar -xzOf "${archive}" "hosting-panel-${version}/RELEASE.json" |
      sed -n 's/.*"node": *"\([0-9.]*\)".*/\1/p' | head -n1)" || node_version=""
    [[ "${node_version}" =~ ${_hp_semver_re} ]] || die 1 "RELEASE.json has no valid node version"
    if [[ "$(/usr/bin/node --version 2>/dev/null || true)" == "v${node_version}" ]]; then
      info "Node v${node_version} already installed"
    else
      local nd tarball="node-v${node_version}-linux-x64.tar.xz"
      nd="$(mktemp -d)"
      curl -fsSL --retry 3 --connect-timeout 15 -o "${nd}/${tarball}" "https://nodejs.org/dist/v${node_version}/${tarball}"
      curl -fsSL --retry 3 --connect-timeout 15 -o "${nd}/SHASUMS256.txt" "https://nodejs.org/dist/v${node_version}/SHASUMS256.txt"
      if ! (cd "${nd}" && grep "  ${tarball}\$" SHASUMS256.txt | sha256sum -c --status); then
        rm -rf -- "${nd}"
        die 4 "Node tarball checksum mismatch (${tarball})"
      fi
      rm -rf -- "/opt/node-v${node_version}.tmp"
      mkdir -p "/opt/node-v${node_version}.tmp"
      tar -xJf "${nd}/${tarball}" --strip-components=1 --no-same-owner -C "/opt/node-v${node_version}.tmp"
      rm -rf -- "/opt/node-v${node_version}" "${nd}"
      mv -T "/opt/node-v${node_version}.tmp" "/opt/node-v${node_version}"
      chmod -R go+rX "/opt/node-v${node_version}"
      ln -sfn "/opt/node-v${node_version}/bin/node" /usr/bin/node
      info "Installed Node v${node_version}"
    fi
    # Fail here, not at step 11, if the binary cannot run (e.g. a missing shared library).
    local node_ran
    node_ran="$(/usr/bin/node --version 2>&1)" || node_ran="${node_ran:-exit $?}"
    [[ "${node_ran}" == "v${node_version}" ]] ||
      die 1 "/usr/bin/node does not run as v${node_version}: ${node_ran}"
  fi

  # ---------------------------------------------------------------- 5
  step 5 "PostgreSQL 18 (PGDG)"
  local pg_repo="deb [signed-by=/etc/apt/keyrings/postgresql.asc] https://apt.postgresql.org/pub/repos/apt ${codename}-pgdg main"
  info "repo: ${pg_repo}"
  if ((dry_run)); then
    plan "would pin o=apt.postgresql.org (priority 600) in /etc/apt/preferences.d/pgdg.pref"
    plan "would install postgresql-18 if missing; systemctl enable --now postgresql"
  else
    printf 'Package: *\nPin: release o=apt.postgresql.org\nPin-Priority: 600\n' >/etc/apt/preferences.d/pgdg.pref
    chmod 0644 /etc/apt/preferences.d/pgdg.pref
    if ! pkg_installed postgresql-18; then
      add_apt_repo postgresql https://www.postgresql.org/media/keys/ACCC4CF8.asc pgdg "${pg_repo}" postgresql-18 \
        "The PGDG apt repository has no postgresql-18 package for ${os_id} ${codename}. See https://www.postgresql.org/download/linux/"
      apt_get install -y -q postgresql-18
    else
      info "postgresql-18 already installed"
    fi
    systemctl enable --now postgresql
  fi

  # ---------------------------------------------------------------- 6
  step 6 "Install the release"
  if ((dry_run)); then
    plan "would install the verified archive into ${ROOT}/releases/<version> and point ${ROOT}/current at it"
  else
    if [[ -d "${ROOT}/releases/${version}" ]]; then
      info "release ${version} already present"
    else
      install_release "${archive}" "${ROOT}" >/dev/null
    fi
    swap_current "${ROOT}" "${version}"
    info "current -> releases/${version}"
  fi

  # ---------------------------------------------------------------- 7
  step 7 "Bootstrap users, keys, directories and systemd units"
  local k keys_present=1
  for k in ipc.key secrets-master.key breakglass-jwt.key jwt-signing.pem; do
    [[ -s "${STATE_DIR}/${k}" ]] || keys_present=0
  done
  local bootstrap_args=()
  ((allow_other)) && bootstrap_args+=(--allow-other-linux)
  if ((dry_run)); then
    if ((keys_present)); then plan "skip key generation: keys already present in ${STATE_DIR}"; else plan "would generate keys in ${STATE_DIR} (ipc, secrets-master, breakglass-jwt, jwt-signing)"; fi
    plan "would run ${ROOT}/current/infra/linux/bootstrap-dedicated.sh; the plan of this release's bootstrap:"
    bash "${SCRIPT_DIR}/bootstrap-dedicated.sh" --dry-run "${bootstrap_args[@]}" | sed 's/^/    /'
  else
    bash "${ROOT}/current/infra/linux/bootstrap-dedicated.sh" "${bootstrap_args[@]}"
  fi

  # ---------------------------------------------------------------- 8
  step 8 "Database role and database"
  local api_env="${STATE_DIR}/api.env"
  if ((dry_run)); then
    if [[ -n "$(env_value "${api_env}" DATABASE_URL)" ]]; then
      plan "skip: role hosting_panel already provisioned (DATABASE_URL is set in api.env)"
    else
      plan "would create role and database hosting_panel with a random password and write DATABASE_URL to api.env (value not shown)"
    fi
  else
    local i role_exists
    for i in $(seq 30); do
      (cd / && runuser -u postgres -- psql -X -qtAc 'select 1' >/dev/null 2>&1) && break
      ((i < 30)) || die 1 "PostgreSQL is not accepting connections"
      sleep 1
    done
    local pg_port
    pg_port="$(pg_lsclusters -h 2>/dev/null | awk '$1 == "18" {print $3; exit}')" || pg_port=""
    [[ "${pg_port}" == 5432 ]] ||
      die 1 "The PostgreSQL 18 cluster listens on port '${pg_port:-none}', not 5432 (another PostgreSQL owns 5432?). Fix it (pg_lsclusters) and rerun."
    role_exists="$(cd / && runuser -u postgres -- psql -X -qtAc "select 1 from pg_roles where rolname = 'hosting_panel'")"
    if [[ -n "$(env_value "${api_env}" DATABASE_URL)" && "${role_exists}" == 1 ]]; then
      info "skip: role hosting_panel already provisioned"
    else
      local pw
      pw="$(openssl rand -hex 32)"
      # The password reaches psql through stdin (\set), never argv; :'pw' quotes it as a literal.
      {
        printf '\\set pw %s\n' "${pw}"
        cat <<'SQL'
SELECT 'CREATE ROLE hosting_panel LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hosting_panel') \gexec
ALTER ROLE hosting_panel LOGIN PASSWORD :'pw';
SELECT 'CREATE DATABASE hosting_panel OWNER hosting_panel' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'hosting_panel') \gexec
SQL
      } | (cd / && runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 -d postgres >/dev/null)
      # PGDG's default pg_hba allows scram-sha-256 password logins on 127.0.0.1.
      set_env_keys "${api_env}" "DATABASE_URL=postgresql://hosting_panel:${pw}@127.0.0.1:5432/hosting_panel"
      unset pw
      info "Created role/database hosting_panel and wrote DATABASE_URL to api.env"
    fi
  fi

  # ---------------------------------------------------------------- 9
  step 9 "Panel settings in web.env and executor.env"
  local bind
  if ((dry_run)); then
    if [[ -n "${HP_DOCKER0_IPV4+x}" ]]; then bind="${HP_DOCKER0_IPV4}"; else bind="$(docker0_ipv4)"; fi
    plan "would set web.env HP_WEB_BIND_ADDRESS=${bind:-<docker0 IPv4>}"
    plan "would set executor.env HP_PANEL_HOSTNAME=${hostname} HP_PANEL_IPV4=${ipv4} HP_ACME_EMAIL=${acme_email} HP_ACME_STAGING=${acme_staging}"
  else
    bind="$(panel_bind_address)"
    set_env_keys "${STATE_DIR}/web.env" "HP_WEB_BIND_ADDRESS=${bind}"
    set_env_keys "${STATE_DIR}/executor.env" "HP_PANEL_HOSTNAME=${hostname}" "HP_PANEL_IPV4=${ipv4}" \
      "HP_ACME_EMAIL=${acme_email}" "HP_ACME_STAGING=${acme_staging}"
    info "web console binds to ${bind}:3000"
  fi

  # ---------------------------------------------------------------- 10
  step 10 "Firewall (nftables)"
  local nft_src="${ROOT}/current/infra/linux/nftables-dedicated.conf" nft_dst="${HP_NFT_SIGN_FILE:-/etc/nftables.d/hosting-panel.nft}"
  local include_line="include \"${nft_dst}\""
  if ((skip_firewall)) && [[ -e "${nft_dst}" ]]; then
    info "warning: --skip-firewall given, but ${nft_dst} is there from an earlier install: the panel still manages the firewall and its base rules stay loaded. To manage it yourself, delete ${nft_dst} and its include line in /etc/nftables.conf, then run: nft delete table inet hp_dedicated_filter"
  elif ((skip_firewall)); then
    info "skip: --skip-firewall given; manage the firewall yourself (allow 22/80/443/2222, and 3000 from docker bridges only)"
  elif ((dry_run)); then
    plan "would apply nft -f ${nft_src}, install it as ${nft_dst}, add '${include_line}' to /etc/nftables.conf if missing, enable nftables.service"
    local ufw_on="${HP_UFW_ACTIVE-}"
    [[ -n "${ufw_on}" ]] || { ufw_active && ufw_on=1 || ufw_on=0; }
    if ((ufw_on)); then plan "would run ufw allow from 172.16.0.0/12 to ${bind:-<docker0 IPv4>} port 3000 proto tcp (ufw is active)"; fi
  else
    # Our file deletes/recreates only table inet hp_dedicated_filter; we never flush the ruleset
    # (that would drop Docker's iptables-nft NAT/filter tables, which Docker recreates only on restart).
    nft -f "${nft_src}"
    install -d -m 0755 /etc/nftables.d
    install -m 0644 -o root -g root "${nft_src}" "${nft_dst}"
    [[ -e /etc/nftables.conf ]] || printf '#!/usr/sbin/nft -f\n' >/etc/nftables.conf
    grep -qxF "${include_line}" /etc/nftables.conf || printf '%s\n' "${include_line}" >>/etc/nftables.conf
    # Enable for boot only, never start/restart now: the distro nftables.conf starts with
    # "flush ruleset", which at boot runs before Docker, but now would wipe Docker's live tables.
    systemctl enable nftables
    # ufw's own INPUT chain (policy drop) also sees proxy -> panel traffic; our table alone is not enough.
    if ufw_active; then
      ufw allow from 172.16.0.0/12 to "${bind}" port 3000 proto tcp comment 'hosting-panel: proxy -> panel' >/dev/null
      info "ufw is active: allowed TCP 3000 from the Docker bridges (172.16.0.0/12) to ${bind}"
    fi
  fi

  # ---------------------------------------------------------------- 11
  step 11 "Server addresses and first administrator"
  local totp_secret="" totp_uri=""
  local setup_args=(--name "${hostname}" --hostname "${hostname}" "${ipv4_flag}" "${ipv4}")
  if ((ipv6_given)); then setup_args+=(--ipv6 "${ipv6}"); fi
  if ((dry_run)); then
    local setup_note=""
    [[ "${ipv4_flag}" == --ipv4 ]] || setup_note="the recorded IPv4, if any, stays as it is; "
    if ((ipv6_given == 0)); then
      setup_note+="the recorded IPv6 stays as it is"
    elif [[ "${ipv6}" == none ]]; then
      setup_note+="removes the recorded IPv6"
    fi
    setup_note="${setup_note%; }"
    plan "would run hp-accounts setup ${setup_args[*]}${setup_note:+ (${setup_note})}"
    if ((admin_done)); then
      plan "skip: administrator already created (${STATE_DIR}/admin-created)"
    else
      plan "would create the first administrator ${admin_email} (password via env, not shown) and print the TOTP enrolment once"
    fi
  else
    # Every run, so --ipv4 and --ipv6 given on a rerun reach the panel. An IPv4 the installer kept or detected
    # (--ipv4-default) is recorded only if the panel has none: behind NAT it would replace the public one.
    local setup_out
    setup_out="$(/usr/local/sbin/hp-accounts setup "${setup_args[@]}")"
    recorded_ipv4_warning "${setup_out}" "${ipv4}"
    if ((admin_done == 0)); then
      local has_admin
      has_admin="$(panel_has_admin "${api_env}")"
      [[ "${has_admin}" == 1 ]] && admin_done=1
    fi
    if ((admin_done)); then
      info "skip: administrator already created"
    else
      local out
      out="$(HP_NEW_PASSWORD="${admin_password}" /usr/local/sbin/hp-accounts create-admin --email "${admin_email}" --name "${admin_name}")"
      totp_secret="$(sed -n 's/.*"totpSecretBase32":"\([^"]*\)".*/\1/p' <<<"${out}")"
      totp_uri="$(sed -n 's/.*"otpauthUri":"\([^"]*\)".*/\1/p' <<<"${out}")"
      unset out
      [[ -n "${totp_secret}" ]] ||
        die 1 "hp-accounts create-admin returned no TOTP secret for ${admin_email}; the administrator may not exist. Check with: sudo hp-accounts reset-totp --email ${admin_email} (it fails if there is no such user), then rerun."
      info "Created administrator ${admin_email}"
      # Printed now, not only in the summary: if a later step fails the secret would be lost.
      cat <<EOF

  ************************************************************************
   Two-factor enrolment for ${admin_email} (shown ONCE, add it now):
     secret: ${totp_secret}
     URI:    ${totp_uri}
  ************************************************************************
EOF
    fi
    install -m 0400 -o root -g root /dev/null "${STATE_DIR}/admin-created"
  fi
  unset admin_password

  # ---------------------------------------------------------------- 12
  step 12 "Start services and wait for health"
  local units=(hp-host-agent hp-docker-executor hp-api hp-web)
  if ((dry_run)); then
    plan "would systemctl enable + restart ${units[*]}"
    plan "would wait up to 90 s for http://127.0.0.1:4000/health/ready, http://<docker0 IPv4>:3000/login and hp_ingress_proxy running"
    plan "would wait up to 300 s for hp_mariadb running (first start downloads the database image)"
  else
    systemctl enable "${units[@]}"
    # restart (not just --now) so a rerun picks up the new release and env values.
    systemctl restart "${units[@]}"
    panel_health_check "${bind}" 90 "${STATE_DIR}/executor.env" || die 5 "Health check failed (timeout 90 s). Inspect: journalctl -u hp-host-agent -u hp-docker-executor -u hp-api -u hp-web -n 100"
    info "All panel services (API, web console, host agent, executor, ingress proxy) are healthy"
    container_running_within hp_mariadb 300 || die 5 "The shared database (hp_mariadb) is not running after 300 s. Inspect: journalctl -u hp-docker-executor -n 100 and docker logs hp_mariadb"
    info "Shared database (hp_mariadb) is running"
  fi

  STEP=0
  if ((dry_run)); then
    printf '\nDry run complete: nothing was changed.\n'
    return 0
  fi
  cat <<EOF

==============================================================================
 Hosting Panel is installed.

 Panel:  https://${hostname}
         https://${ipv4}   (self-signed certificate until DNS points here)

 DNS:    create an A record   ${hostname}.  A  ${ipv4}
         The Let's Encrypt certificate is obtained automatically once it resolves.

 SFTP:   SFTP for sites listens on TCP 2222; open it in your provider firewall if you use one.
EOF
  if [[ -n "${totp_secret}" ]]; then
    cat <<EOF

 Reminder: two-factor enrolment for ${admin_email} (also printed in step 11):
   secret: ${totp_secret}
   URI:    ${totp_uri}
EOF
  fi
  if ((skip_firewall)); then
    cat <<'EOF'

 !!! WARNING: --skip-firewall was given. The panel firewall is NOT installed.
 !!! Allow only TCP 22 (or your SSH port), 80 and 443 inbound, and port 3000
 !!! only from Docker bridges, or the web console's internal port may be exposed.
EOF
  fi
  cat <<'EOF'
==============================================================================

##############################################################################
#  !!! IT: Fai SUBITO un backup di /etc/hosting-panel (chiavi) — senza di    #
#      esse i dati cifrati e i backup non sono recuperabili.                 #
#  !!! EN: Back up /etc/hosting-panel (keys) now — without them encrypted    #
#      data and backups cannot be recovered.                                 #
#      ipc.key, secrets-master.key, breakglass-jwt.key, jwt-signing.pem,     #
#      mariadb-root.key, backup.key                                          #
#  !!! IT: backup.key cifra i backup dei siti: se va perso, nessun           #
#      backup potrà più essere letto. Copialo subito fuori dal server.       #
#  !!! EN: backup.key encrypts the site backups: if it is lost, no           #
#      backup can ever be read again. Copy it off this server now.           #
##############################################################################
EOF
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
