#!/usr/bin/env bash
# ==============================================================================
# Hosting Panel — updater with health check and automatic rollback.
# Installed as /usr/local/sbin/hp-update (a wrapper that runs the current release's copy).
# Never touches docker.service, containers or the ingress proxy; on live Control Plane upgrades
# refreshes the isolated hp_dedicated_filter table without touching Docker's tables.
# The new release's bootstrap (step 5) installs the OS packages that release needs and the server lacks.
# Step 4 installs the Node.js the new release names (RELEASE.json "node") next to the release; step 6 points
# /usr/bin/node at it together with `current`, and a rollback points it back.
# ==============================================================================

usage() {
  cat <<'EOF'
Usage: sudo hp-update [--version <v> | --archive <path>] [--allow-downgrade] [--dry-run]
                      [--allow-other-linux] [--allow-feature-loss]

  --version          Release to install (default: latest GitHub release).
  --archive          Local hosting-panel-<v>-linux-x64.tar.gz (its .sha256 must sit next to it).
  --allow-downgrade  Allow installing a version older than the current one.
  --allow-feature-loss  With --allow-downgrade: install a release that lacks a feature still in use
                     (manual-tls, backup-targets, site-templates, app-stacks, app-format-v2, app-routing-options,
                     app-stack-backups, app-stack-links, notifications, app-tasks, app-backup-schedule, app-backup-targets, app-health-exec, app-address-values); that data stays unreachable until
                     you upgrade again, and a password-protected application address answers without its password.
  --allow-other-linux  Pass through to bootstrap-dedicated.sh (lab hosts installed with it).
  --dry-run          Print the plan; changes nothing, needs neither root nor network.

Exit codes: 0 ok (or already up to date), 1 step failed or another update is running,
2 bad arguments, downgrade refused or archive VERSION differs from its file name,
4 checksum failure (of the release or of its Node.js), 6 new release unhealthy: rolled back, 7 rollback unhealthy too,
8 downgrade refused: the target release lacks a feature in use (or it cannot be checked).
EOF
}

# Resolved through symlinks so the libraries come from the same release as this script.
SCRIPT_DIR="$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")"
# shellcheck source=lib/release.sh
. "${SCRIPT_DIR}/lib/release.sh"
# shellcheck source=lib/common.sh
. "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=lib/node.sh
. "${SCRIPT_DIR}/lib/node.sh"

UNITS=(hp-host-agent hp-docker-executor hp-api hp-web)
WORKER_UNITS=(hp-host-agent hp-docker-executor)
WORKER_MODE=0
STATE_DIR="/etc/hosting-panel"
DOWNLOAD_DIR="" # private mktemp -d dir (0700), removed on every exit
STEP=0
STEP_NAME=""
TOTAL=9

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

on_exit() {
  local rc=$?
  [[ -z "${DOWNLOAD_DIR}" ]] || rm -rf -- "${DOWNLOAD_DIR}"
  if ((rc != 0 && STEP > 0)); then
    printf '\n[ERROR] Step %s/%s (%s) ended with exit code %s.\n' "${STEP}" "${TOTAL}" "${STEP_NAME}" "${rc}" >&2
  fi
}

# Test overrides (stubs). Only honoured as non-root, where they cannot touch the real system.
run_bootstrap() { # <release dir>
  if [[ -n "${HP_BOOTSTRAP_CMD:-}" ]]; then
    "${HP_BOOTSTRAP_CMD}" "$1"
  elif ((WORKER_MODE)); then
    # Older releases predate exclusive archives.
    if [[ -f "$1/infra/linux/lib/age.sh" ]]; then
      install -d -m 2700 -o hp-executor -g hp-executor /var/lib/hosting-panel/backups/transfers || return 1
      bash -ec '. "$1/infra/linux/lib/age.sh"; install_age' -- "$1" || return 1
    fi
    local u
    for u in hp-docker-executor.service hp-host-agent.service hp-unit-restart@.path hp-unit-restart@.service hp-panel-update.path hp-panel-update.service hp-os-refresh.path hp-os-refresh.service hp-os-upgrade.path hp-os-upgrade.service hp-worker-decommission.path hp-worker-decommission.service; do
      if [[ "${u}" == hp-worker-decommission.* && ! -e "$1/infra/systemd/${u}" ]]; then
        continue
      fi
      install -m 0644 -o root -g root "$1/infra/systemd/${u}" "/etc/systemd/system/${u}" || return 1
    done
    install -m 0644 -o root -g root "$1/infra/systemd/hosting-panel-tmpfiles.conf" /etc/tmpfiles.d/hosting-panel.conf || return 1
    install -m 0750 -o root -g root "$1/infra/linux/hp-update" /usr/local/sbin/hp-update || return 1
    if [[ -e "$1/infra/linux/hp-decommission-worker" ]]; then
      install -m 0750 -o root -g root "$1/infra/linux/hp-decommission-worker" /usr/local/sbin/hp-decommission-worker || return 1
    fi
    install -m 0640 -o root -g hp-ipc "$1/infra/linux/nftables-dedicated.conf" "${STATE_DIR}/nftables-dedicated.conf" || return 1
  else
    HP_BOOTSTRAP_QUIET=1 bash "$1/infra/linux/bootstrap-dedicated.sh" "${BOOTSTRAP_ARGS[@]}"
  fi
}
health() {
  if [[ -n "${HP_HEALTH_CMD:-}" ]]; then
    "${HP_HEALTH_CMD}"
  elif ((WORKER_MODE)); then
    local i
    for i in $(seq 30); do
      if "${SYSTEMCTL}" is-active --quiet hp-host-agent && "${SYSTEMCTL}" is-active --quiet hp-docker-executor; then
        return 0
      fi
      sleep 1
    done
    return 1
  else
    local bind
    bind="$(env_value "${STATE_DIR}/web.env" HP_WEB_BIND_ADDRESS)"
    panel_health_check "${bind:-127.0.0.1}" 90
  fi
}
append_env_key_if_missing() { # <file> <key> <value>
  local file="$1" key="$2" value="$3" tmp
  [[ -r "${file}" && -n "${value}" ]] || return 0
  [[ -z "$(env_value "${file}" "${key}")" ]] || return 0
  tmp="$(mktemp "$(dirname -- "${file}")/.env.XXXXXX")" || return 1
  cat "${file}" >"${tmp}"
  # Ensure trailing newline before appending so the previous last line is never corrupted
  if [[ -s "${tmp}" ]] && [[ "$(tail -c 1 "${tmp}" | wc -l)" -eq 0 ]]; then
    printf '\n' >>"${tmp}"
  fi
  printf '%s=%s\n' "${key}" "${value}" >>"${tmp}"
  install -m 0400 -o root -g root "${tmp}" "${file}.new" && mv -f -- "${file}.new" "${file}"
  rm -f -- "${tmp}"
}
migrate_control_plane_node_ingress() {
  # Only on live root Control Plane upgrades (ADR-0054): enable docker0:4000 bridge listener
  # and refresh the isolated hp_dedicated_filter nftables table without touching Docker's tables.
  ((WORKER_MODE == 0 && EUID == 0)) || return 0
  [[ -r "${STATE_DIR}/api.env" ]] || return 0
  local bind hostname
  bind="$(env_value "${STATE_DIR}/web.env" HP_WEB_BIND_ADDRESS)"
  if [[ -z "${bind}" ]]; then
    bind="$({ ip -4 -o addr show docker0 2>/dev/null || true; } | awk '{split($4, a, "/"); print a[1]; exit}')"
  fi
  if [[ -n "${bind}" ]]; then
    append_env_key_if_missing "${STATE_DIR}/api.env" "HP_API_INTERNAL_BIND_ADDRESS" "${bind}" || true
  fi
  hostname="$(env_value "${STATE_DIR}/executor.env" HP_PANEL_HOSTNAME)"
  if [[ -n "${hostname}" ]]; then
    append_env_key_if_missing "${STATE_DIR}/api.env" "HP_CONTROL_PLANE_PUBLIC_URL" "https://${hostname}" || true
  fi
  if [[ -r /etc/nftables.d/hosting-panel.nft ]] && command -v nft >/dev/null 2>&1; then
    nft -f /etc/nftables.d/hosting-panel.nft >/dev/null 2>&1 || true
  fi
  if [[ -n "${bind}" ]] && command -v ufw >/dev/null 2>&1 && LC_ALL=C ufw status 2>/dev/null | grep -q '^Status: active'; then
    ufw allow from 172.16.0.0/12 to "${bind}" port 4000 proto tcp comment 'hosting-panel: proxy -> node api' >/dev/null 2>&1 || true
  fi
}
features_in_use() { # prints the in-use gated features; non-zero = cannot tell
  if [[ -n "${HP_FEATURES_CMD:-}" ]]; then
    "${HP_FEATURES_CMD}"
  else
    panel_features_in_use /etc/hosting-panel/api.env
  fi
}
# <prev release dir> <archive> <version>: prints the features in use that the current release has and the
# target lacks; non-zero = cannot tell. Reads the database only when a feature is lacking.
rollback_blockers() {
  local cur tgt f lacking="" in_use hit=""
  [[ -r "$1/RELEASE.json" ]] || return 0
  cur="$(release_features <"$1/RELEASE.json")"
  [[ -n "${cur}" ]] || return 0
  tgt="$(tar -xzOf "$2" "hosting-panel-$3/RELEASE.json" 2>/dev/null | release_features)" || tgt=""
  # Every 0.9 release lists app-stacks but has the applications switched off on every backend (issue #169).
  if version_gt 0.10.0 "$3"; then tgt=" ${tgt} "; tgt="${tgt// app-stacks / }"; fi
  for f in ${cur}; do [[ " ${tgt} " == *" ${f} "* ]] || lacking+="${f} "; done
  [[ -n "${lacking}" ]] || return 0
  in_use="$(features_in_use)" || return 1
  for f in ${lacking}; do ! grep -qx -- "${f}" <<<"${in_use}" || hit+="${f} "; done
  printf '%s' "${hit% }"
}
restart_units() { "${SYSTEMCTL}" restart "${UNITS[@]}"; }
restore_prev_units() { # <prev release dir>: put the previous release's units and wrappers back (best effort)
  run_bootstrap "$1" || printf '[WARN] bootstrap of %s failed while restoring it\n' "$1" >&2
  "${SYSTEMCTL}" daemon-reload || true
}

main() {
  set -euo pipefail
  umask 027
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

  local version="" archive="" allow_downgrade=0 allow_feature_loss=0 dry_run=0
  BOOTSTRAP_ARGS=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version | --archive)
        [[ $# -ge 2 ]] || { usage >&2; die 2 "$1 needs a value"; }
        if [[ "$1" == --version ]]; then version="$2"; else archive="$2"; fi
        shift 2
        ;;
      --allow-downgrade) allow_downgrade=1; shift ;;
      --allow-feature-loss) allow_feature_loss=1; shift ;;
      --allow-other-linux) BOOTSTRAP_ARGS+=(--allow-other-linux); shift ;;
      --dry-run) dry_run=1; shift ;;
      --help | -h) usage; exit 0 ;;
      *) usage >&2; die 2 "Unknown argument: $1" ;;
    esac
  done
  [[ -z "${version}" || -z "${archive}" ]] || die 2 "--version and --archive are mutually exclusive"
  [[ -z "${version}" || "${version}" == latest || "${version}" =~ ${_hp_semver_re} ]] || die 2 "Invalid --version: ${version}"
  version="${version:-latest}"
  if [[ -n "${archive}" ]]; then
    [[ "$(basename -- "${archive}")" =~ ^hosting-panel-([0-9]+\.[0-9]+\.[0-9]+)-linux-x64\.tar\.gz$ ]] ||
      die 2 "--archive must be named hosting-panel-<version>-linux-x64.tar.gz"
    version="${BASH_REMATCH[1]}"
    archive="$(cd "$(dirname -- "${archive}")" 2>/dev/null && pwd)/$(basename -- "${archive}")" || die 2 "--archive directory not found"
  fi

  if [[ "${EUID}" -eq 0 ]]; then
    local o
    for o in HP_ROOT HP_STATE_DIR HP_SYSTEMCTL HP_HEALTH_CMD HP_BOOTSTRAP_CMD HP_FEATURES_CMD HP_NODE_LINK HP_NODE_DIR HP_NODE_DIST; do
      [[ -z "${!o:-}" ]] || die 2 "${o} is a test override and is refused when running as root"
    done
  elif ((dry_run == 0)) && [[ -z "${HP_ROOT:-}" ]]; then
    die 1 "Run as root (sudo), or pass --dry-run."
  fi
  local root="${HP_ROOT:-${HP_DEFAULT_ROOT}}"
  STATE_DIR="${HP_STATE_DIR:-/etc/hosting-panel}"
  if [[ -f "${STATE_DIR}/worker-mode" || ( -f "${STATE_DIR}/node.env" && ! -f "${STATE_DIR}/api.env" ) ]]; then
    WORKER_MODE=1
    UNITS=("${WORKER_UNITS[@]}")
  fi
  SYSTEMCTL="${HP_SYSTEMCTL:-systemctl}"
  local prev

  if ((dry_run)); then
    prev="$(current_version "${root}")"
    local staged=""
    if [[ -n "${archive}" ]]; then
      # The archive's bootstrap runs here, so only a verified private copy is read, as in a live update.
      DOWNLOAD_DIR="$(mktemp -d)" || die 1 "Cannot create a private download directory."
      trap on_exit EXIT
      staged="$(stage_release_archive "${archive}" "${DOWNLOAD_DIR}")" || die 1 "Cannot copy the archive into ${DOWNLOAD_DIR}."
      verify_release_archive "${staged}" || die 4 "Release archive checksum verification failed: ${archive}"
      archive_has_version "${staged}" "${version}" ||
        die 2 "The archive does not contain hosting-panel-${version}/VERSION = ${version}; refusing a mislabelled archive."
    fi
    step 1 "Resolve and fetch the release"
    if [[ -n "${archive}" ]]; then plan "use ${archive}"; else plan "would download release ${version} from github.com/${HP_RELEASE_REPO}"; fi
    step 2 "Verify checksum"
    plan "would verify the archive against its .sha256 (exit 4 on mismatch) and that its VERSION is ${version} (exit 2)"
    step 3 "Version check"
    plan "current: ${prev:-<none>}; same version exits 0, older needs --allow-downgrade and, when it lacks a feature in use (manual-tls, backup-targets, site-templates, app-stacks, app-format-v2, app-routing-options, app-stack-backups, app-stack-links, notifications, app-tasks, app-backup-schedule, app-backup-targets, app-health-exec, app-address-values, customer-branding, branding-domains), --allow-feature-loss (exit 8)"
    step 4 "Install the release and its Node.js"
    plan "would extract into ${root}/releases/${version}"
    if [[ -n "${staged}" ]]; then
      local dn="" drc=0
      dn="$(tar -xzOf "${staged}" "hosting-panel-${version}/RELEASE.json" 2>/dev/null | release_node_version)" || drc=$?
      if ((drc == 1)); then
        plan "RELEASE.json names a Node.js version that is not x.y.z: the update would stop here (exit 1)"
      elif ((drc != 0)); then
        plan "the release names no Node.js: $(node_link) stays as it is"
      elif node_installed "${dn}"; then
        plan "Node.js v${dn} is already installed ($(node_link) runs it): nothing to download"
      else
        plan "would install Node.js v${dn} from $(node_dist)/v${dn}/node-v${dn}-linux-x64.tar.xz (checked against SHASUMS256.txt) into $(node_base)/node-v${dn}, before the bootstrap; $(node_link) would point at it with the switch of current and back on a rollback"
      fi
    else
      plan "would install the Node.js that RELEASE.json (node) of the release names, unless $(node_link) already runs it; pass --archive to print its version"
    fi
    step 5 "Bootstrap (units, wrappers, tmpfiles) and daemon-reload"
    if ((WORKER_MODE)); then
      plan "worker-mode: would refresh worker systemd units (hp-docker-executor, hp-host-agent, hp-worker-decommission), tmpfiles, hp-update and hp-decommission-worker; systemctl daemon-reload"
    else
      plan "would run ${root}/releases/${version}/infra/linux/bootstrap-dedicated.sh ${BOOTSTRAP_ARGS[*]}; systemctl daemon-reload"
      if [[ -n "${staged}" ]]; then
        tar -xzf "${staged}" -C "${DOWNLOAD_DIR}" "hosting-panel-${version}/infra" ||
          die 1 "Cannot read hosting-panel-${version}/infra from ${archive}."
        # A release built before the image list has no IMAGES; its bootstrap does not read it either.
        tar -xzf "${staged}" -C "${DOWNLOAD_DIR}" "hosting-panel-${version}/IMAGES" 2>/dev/null || true
        bash "${DOWNLOAD_DIR}/hosting-panel-${version}/infra/linux/bootstrap-dedicated.sh" --dry-run "${BOOTSTRAP_ARGS[@]}" | sed 's/^/    /'
      else
        plan "pass --archive to print the new release's packages, users, keys, directories, units, images and ports"
      fi
    fi
    step 6 "Switch current"
    plan "would point ${root}/current at releases/${version}"
    step 7 "Restart services"
    plan "would systemctl restart ${UNITS[*]}"
    step 8 "Health check"
    if ((WORKER_MODE)); then
      plan "worker-mode: would wait up to 30 s for hp-host-agent and hp-docker-executor active; on failure roll back to ${prev:-<previous>}"
    else
      plan "would wait up to 90 s for http://127.0.0.1:4000/health/ready and http://<HP_WEB_BIND_ADDRESS>:3000/login and hp_ingress_proxy (if the panel ingress is on); on failure roll back to ${prev:-<previous>}"
    fi
    step 9 "Prune old releases"
    plan "would keep the 3 newest releases"
    STEP=0
    printf '\nDry run complete: nothing was changed.\n'
    return 0
  fi

  # One update at a time; the lock is released when the process exits.
  exec 9>"${root}/.update.lock"
  flock -n 9 || die 1 "Another update is running (lock ${root}/.update.lock is held)."
  trap on_exit EXIT
  # Read under the lock: a concurrent update could otherwise change it under us.
  prev="$(current_version "${root}")"
  [[ -n "${prev}" ]] || die 1 "No current release under ${root}; run install.sh first."

  step 1 "Resolve and fetch the release"
  # Fresh 0700 dir: a predictable shared path would let a local user plant an archive root installs.
  DOWNLOAD_DIR="$(mktemp -d)" || die 1 "Cannot create a private download directory."
  local token_file="${STATE_DIR}/release.token"
  if [[ -z "${archive}" && ( -e "${token_file}" || -L "${token_file}" ) ]]; then
    [[ "${HP_RELEASE_REPO}" == lollinoo/hosting-panel ]] || die 1 "Private updates require the panel repository."
    version="$("$(node_link)" "${SCRIPT_DIR}/lib/github-release.mjs" "${token_file}" "${version}" "${DOWNLOAD_DIR}")" ||
      die 1 "Could not download the private release. Check GitHub access and the release assets."
    [[ "${version}" =~ ${_hp_semver_re} ]] || die 1 "Invalid release version."
    archive="${DOWNLOAD_DIR}/hosting-panel-${version}-linux-x64.tar.gz"
    info "Release: ${version}"
  elif [[ -z "${archive}" ]]; then
    if [[ "${version}" == latest ]]; then
      version="$(latest_release_version)" || die 1 "Could not determine the latest release; pass --version."
      info "Latest release: ${version}"
    fi
    archive="$(fetch_release "${version}" "${DOWNLOAD_DIR}")" || die 1 "Download of release ${version} failed."
  else
    info "archive: ${archive}"
    archive="$(stage_release_archive "${archive}" "${DOWNLOAD_DIR}")" || die 1 "Cannot copy the archive into ${DOWNLOAD_DIR}."
  fi

  step 2 "Verify checksum"
  verify_release_archive "${archive}" || die 4 "Release archive checksum verification failed: ${archive}"
  archive_has_version "${archive}" "${version}" ||
    die 2 "The archive does not contain hosting-panel-${version}/VERSION = ${version}; refusing a mislabelled archive."

  step 3 "Version check"
  if [[ "${version}" == "${prev}" ]]; then
    STEP=0
    printf 'already up to date (%s)\n' "${prev}"
    return 0
  fi
  if version_gt "${prev}" "${version}" && ((allow_downgrade == 0)); then
    die 2 "${version} is older than the current ${prev}; pass --allow-downgrade to install it anyway."
  fi
  local prev_dir="${root}/releases/${prev}"
  if version_gt "${prev}" "${version}" && ((WORKER_MODE == 0)); then
    # Operator downgrade only: the automatic rollback (step 8) stays ungated. Fails closed.
    local blockers rc=0
    blockers="$(rollback_blockers "${prev_dir}" "${archive}" "${version}")" || rc=$?
    if ((rc != 0)); then
      ((allow_feature_loss)) || die 8 "Cannot tell whether this panel uses a feature that ${version} lacks (the database check failed); refusing the downgrade. Pass --allow-feature-loss to install it anyway."
      printf '[WARN] could not check the features in use; continuing because of --allow-feature-loss\n' >&2
    elif [[ -n "${blockers}" ]]; then
      ((allow_feature_loss)) || die 8 "${version} does not know ${blockers}, which this panel uses. Restore global branding for each customer, revoke branding permissions, disable dedicated panel domains and wait for route removal before downgrading. Switch manual-certificate domains back to Let's Encrypt, archive the non-legacy backup targets (one that still holds a backup that can be restored keeps blocking: ${version} cannot reach it; the nightly clean-up still removes the copies past retention, but never the panel's own backups or the newest ones of a site that still exists, nor the newest ones of a live application until newer backups replace them, and then you keep this release or pass --allow-feature-loss) and delete or re-create on built-in WordPress version 1 the sites on a custom template or a newer built-in version (a site cannot be moved back), delete the application stacks (their data volumes are kept; below 0.10.0 every stack counts, as the applications are switched off there; when only the extended application format is missing, the stacks installed from a template of that format are enough; the backups of applications go only with the nightly clean-up: those of a deleted application once the retention period is over, those of a live one once newer backups replace them), clear the redirect, the password and the paths of the application addresses (${version} would serve a password-protected address to everyone), disconnect the databases from the applications that use them and delete the database applications (MariaDB, PostgreSQL and Valkey; their data volumes are kept), remove the notification channels (an older release sends no notification), turn off the nightly backup of the applications (an older release never saves an application at night), and turning the switch off alone does not lift this: the nightly backups already made go only with the clean-up, and those of a live application never age out (it keeps its newest ones), so delete the application (its nightly backups age out once the retention period is over), set the backup destinations of every application back to the default ones and wait for a night that saves each application whose last night was skipped for no_destination (an older release does not read the choice and would save each of those applications to the default destinations instead), or turn that application's nightly backup off, or keep ${prev} (an application template that declares tasks, or a component that checks its health by a command, cannot be taken back: ${version} would not read it; nor can a template that reads the address of the application with HP_APP_HOST or HP_APP_URL: ${version} would refuse every change of an application installed from it); --allow-feature-loss installs ${version} anyway (that data stays unreachable until you upgrade again)."
      printf '[WARN] --allow-feature-loss: %s stays unreachable until you upgrade again\n' "${blockers}" >&2
    fi
  fi
  info "${prev} -> ${version}"

  step 4 "Install the release and its Node.js"
  # A leftover dir (e.g. from a failed update) is replaced; install_release refuses the current one.
  HP_FORCE_REINSTALL=1 install_release "${archive}" "${root}" >/dev/null || die 1 "Could not install release ${version}."

  local new_dir="${root}/releases/${version}"
  # The Node.js the release names is unpacked now, before anything is switched or restarted; step 6 points
  # /usr/bin/node at it. A failure stops the update here, like a failed bootstrap: the services still run ${prev}.
  local node_ver="" node_prev="" nrc=2
  if [[ -r "${new_dir}/RELEASE.json" ]]; then
    nrc=0
    node_ver="$(release_node_version <"${new_dir}/RELEASE.json")" || nrc=$?
  fi
  ((nrc != 1)) || die 1 "RELEASE.json of ${version} names a Node.js version that is not x.y.z; services still run ${prev} (not restarted)."
  if [[ -z "${node_ver}" ]]; then
    info "Release ${version} names no Node.js: $(node_link) stays as it is"
  else
    if node_installed "${node_ver}"; then
      info "Node.js v${node_ver} is already installed"
    else
      node_prev="$(node_link_target)" ||
        die 1 "$(node_link) is a file, not a link to a Node.js folder; refusing to replace it. It usually comes from a system package: remove that package (a file removed alone comes back with the next package upgrade), then run hp-update again (services still run ${prev})."
      info "Installing Node.js v${node_ver}"
      nrc=0
      node_fetch "${node_ver}" || nrc=$?
      ((nrc == 0)) || die "$((nrc == 4 ? 4 : 1))" "Node.js v${node_ver} could not be installed; services still run ${prev} (not restarted)."
    fi
  fi
  step 5 "Bootstrap (units, wrappers, tmpfiles) and daemon-reload"
  if ! run_bootstrap "${new_dir}" || ! "${SYSTEMCTL}" daemon-reload; then
    restore_prev_units "${prev_dir}"
    die 1 "Bootstrap of ${version} failed; services still run ${prev} (not restarted)."
  fi
  if ((WORKER_MODE)) && [[ -r "${new_dir}/infra/systemd/hp-worker-decommission.path" ]]; then
    "${SYSTEMCTL}" enable --now hp-worker-decommission.path >/dev/null 2>&1 || true
  fi
  migrate_control_plane_node_ingress

  step 6 "Switch current"
  if [[ -n "${node_ver}" ]] && ! node_activate "${node_ver}"; then
    restore_prev_units "${prev_dir}"
    die 1 "Node.js v${node_ver} cannot be used; services still run ${prev} (not restarted)."
  fi
  if ! swap_current "${root}" "${version}"; then
    [[ -z "${node_ver}" || -z "${node_prev}" ]] || node_set_link "${node_prev}" || printf '[WARN] could not point %s back at %s\n' "$(node_link)" "${node_prev}" >&2
    restore_prev_units "${prev_dir}"
    die 1 "Could not point current at ${version}; services still run ${prev} (not restarted)."
  fi

  step 7 "Restart services"
  local restarted=1
  restart_units || restarted=0

  step 8 "Health check"
  if ((restarted)) && health; then
    info "All panel services are healthy"
  else
    printf '[ERROR] %s is unhealthy; rolling back to %s\n' "${version}" "${prev}" >&2
    swap_current "${root}" "${prev}" || die 7 "Rollback failed: could not point current back at ${prev} (update to ${version} failed)."
    # The Node.js link goes back before ${prev} restarts, so it runs on the Node.js it was built for.
    if [[ -n "${node_ver}" && -n "${node_prev}" ]]; then
      node_set_link "${node_prev}" || die 7 "Rollback failed: could not point $(node_link) back at ${node_prev} (update to ${version} failed)."
    fi
    restore_prev_units "${prev_dir}"
    if restart_units && health; then
      STEP=0
      printf 'rolled back to %s (update to %s failed its health check; %s is kept for inspection)\n' \
        "${prev}" "${version}" "${new_dir}" >&2
      exit 6
    fi
    die 7 "Rollback to ${prev} is unhealthy too (update to ${version} failed). Inspect: journalctl -u hp-host-agent -u hp-docker-executor -u hp-api -u hp-web -n 100"
  fi

  step 9 "Prune old releases"
  prune_releases "${root}" 3 || printf '[WARN] pruning old releases failed\n' >&2
  # A Node.js folder stays while a kept release names it, the one the link points into stays always.
  [[ -z "${node_ver}" ]] || node_prune "${root}" || printf '[WARN] pruning old Node.js folders failed\n' >&2
  STEP=0
  printf '\nupdated %s → %s\n' "${prev}" "${version}"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
