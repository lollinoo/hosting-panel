#!/usr/bin/env bash
# Supported OS detection. Source this file; never exits, only returns.
# Reads HP_OS_RELEASE_FILE (default /etc/os-release); HP_ALLOW_OTHER_LINUX=1 accepts other distros.

HP_SUPPORTED_OS="ubuntu:noble (24.04) ubuntu:resolute (26.04) debian:bookworm (12) debian:trixie (13)"

# Prints "ID VERSION_CODENAME" on success.
detect_supported_os() {
  local file="${HP_OS_RELEASE_FILE:-/etc/os-release}"
  if [[ ! -r "${file}" ]]; then
    printf '[ERROR] Missing %s; cannot verify Linux distribution.\n' "${file}" >&2
    return 1
  fi
  local id codename
  id="$(. "${file}" && printf '%s' "${ID:-unknown}")"
  codename="$(. "${file}" && printf '%s' "${VERSION_CODENAME:-unknown}")"
  case "${id}:${codename}" in
    ubuntu:noble | ubuntu:resolute | debian:bookworm | debian:trixie) ;;
    *)
      if [[ "${HP_ALLOW_OTHER_LINUX:-0}" != "1" ]]; then
        printf '[ERROR] Unsupported distribution %s %s. Supported: %s (use --allow-other-linux for lab hosts).\n' \
          "${id}" "${codename}" "${HP_SUPPORTED_OS}" >&2
        return 1
      fi
      ;;
  esac
  printf '%s %s\n' "${id}" "${codename}"
}

# OS packages the panel needs: install.sh installs them all, the bootstrap adds the missing ones on an update.
# libatomic1: the official Node 26 linux-x64 binary links against it; minimal images lack it.
HP_OS_PACKAGES=(curl ca-certificates gnupg nftables openssl tar xz-utils iproute2 libatomic1 unattended-upgrades)

pkg_installed() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'; }

# Prints the packages of HP_OS_PACKAGES that are not installed, space separated (empty when none).
missing_os_packages() {
  local p missing=()
  for p in "${HP_OS_PACKAGES[@]}"; do pkg_installed "${p}" || missing+=("${p}"); done
  printf '%s' "${missing[*]}"
}

# apt-get with a wait for the locks other apt runs hold (the system's automatic updates right after a boot).
# Seconds, not read from the environment: DPkg::Lock::Timeout of every call; how long an update may keep finding
# the package lists locked, in all; the pause between two tries.
HP_APT_LOCK_WAIT=300
HP_APT_BUSY_BOUND=300
HP_APT_BUSY_STEP=5

# apt_get <apt-get arguments>: every call waits for the dpkg lock. DPkg::Lock::Timeout does not cover the lock of the
# package lists, which `update` fails on at once, so an update that fails with that lock's own message is tried
# again until HP_APT_BUSY_BOUND has passed; any other failure of it ends at once. Returns apt-get's exit code.
apt_get() {
  local err rc waited=0
  if [[ "${1:-}" != update ]]; then
    apt-get -o "DPkg::Lock::Timeout=${HP_APT_LOCK_WAIT}" "$@"
    return $?
  fi
  while :; do
    rc=0
    # stdout goes straight to the caller's; stderr, where apt prints its E: lines, is kept to read and then printed.
    { err="$(LC_ALL=C apt-get -o "DPkg::Lock::Timeout=${HP_APT_LOCK_WAIT}" "$@" 2>&1 1>&3 3>&-)"; } 3>&1 || rc=$?
    [[ -z "${err}" ]] || printf '%s\n' "${err}" >&2
    if ((rc == 0)); then return 0; fi
    case "${err}" in
      *"Could not get lock"* | *"Unable to lock directory"*) ;;
      *) return "${rc}" ;;
    esac
    if ((waited >= HP_APT_BUSY_BOUND)); then
      printf '[ERROR] The package manager was busy for %s minutes: another apt, or the automatic updates, held its lock. Run this again in a few minutes.\n' "$((waited / 60))" >&2
      return "${rc}"
    fi
    sleep "${HP_APT_BUSY_STEP}"
    waited=$((waited + HP_APT_BUSY_STEP))
  done
}
