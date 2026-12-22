#!/usr/bin/env bash
# Helpers shared by install.sh, update.sh and restore-panel.sh. Source this file; functions return non-zero, never exit.

# Four numbers from 0 to 255 without leading zeros: the only IPv4 form hp-accounts setup records.
_hp_ipv4_re='^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$'

env_value() { # env_value <file> <KEY>: prints the value (for internal use only, never echoed)
  local line
  [[ -r "$1" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    [[ "${line}" == "$2="* ]] && printf '%s' "${line#"$2="}"
  done <"$1"
  return 0
}

# Prints the latest GitHub release version (x.y.z); non-zero if it cannot be determined.
latest_release_version() {
  local v
  v="$(curl -fsSL --retry 3 --connect-timeout 15 \
    "https://api.github.com/repos/${HP_RELEASE_REPO:-lollinoo/hosting-panel}/releases/latest" |
    sed -n 's/.*"tag_name": *"v\([0-9.]*\)".*/\1/p' | head -n1)" || return 1
  [[ "${v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  printf '%s\n' "${v}"
}

# Features of this release that an older release cannot read (D6). Names match RELEASE.json "features".
# Asks the panel database as hosting_panel (password only in the child's PGPASSWORD, never argv); unlike
# panel_has_admin errors propagate: non-zero = cannot tell. Predicates run only when their migration is recorded.
_hp_features_psql() { # <password> <query>
  PGPASSWORD="$1" psql -X -qtA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U hosting_panel -d hosting_panel -c "$2"
}
panel_features_in_use() { # <api.env>: prints the in-use gated feature names, one per line
  local pw applied out held
  [[ "$(env_value "$1" DATABASE_URL)" =~ ^postgresql://hosting_panel:([A-Za-z0-9._~-]+)@127\.0\.0\.1:5432/hosting_panel$ ]] || return 1
  pw="${BASH_REMATCH[1]}"
  applied="$(_hp_features_psql "${pw}" "select filename from public.schema_migrations where filename in ('0021_manual_tls_certificates.sql', '0022_backup_targets_and_copies.sql', '0024_site_templates.sql', '0025_app_stacks.sql', '0026_app_routing_options.sql', '0027_app_stack_backups.sql', '0028_app_stack_links.sql', '0029_notifications.sql', '0031_app_stack_tasks.sql', '0037_app_stack_backup_schedule.sql', '0040_app_stack_backup_targets.sql', '0042_app_stack_primary_address.sql', '0059_customer_branding.sql', '0060_customer_branding_domains.sql')")" || return 1
  if grep -qx '0021_manual_tls_certificates.sql' <<<"${applied}"; then
    out="$(_hp_features_psql "${pw}" "select 'manual-tls' where exists (select 1 from public.domains where cert_mode = 'manual')")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0022_backup_targets_and_copies.sql' <<<"${applied}"; then
    # A destination that is not the legacy one counts while it is live, and also when archived while a copy on it
    # can still be restored (status succeeded: the panel's own test for a copy it can read; a gone copy turns
    # missing). The older release cannot reach that copy. Copies of applications exist from 0027 on.
    held="exists (select 1 from public.site_backup_copies c where c.target_id = t.id and c.status = 'succeeded') or exists (select 1 from public.panel_backup_copies c where c.target_id = t.id and c.status = 'succeeded')"
    if grep -qx '0027_app_stack_backups.sql' <<<"${applied}"; then
      held+=" or exists (select 1 from public.app_stack_backup_copies c where c.target_id = t.id and c.status = 'succeeded')"
    fi
    out="$(_hp_features_psql "${pw}" "select 'backup-targets' where exists (select 1 from public.backup_targets t where not t.legacy_settings and (t.archived_at is null or ${held}))")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0024_site_templates.sql' <<<"${applied}"; then
    # stv_wordpress_1 = the built-in WordPress version; NULL = legacy site, which an older release handles
    out="$(_hp_features_psql "${pw}" "select 'site-templates' where exists (select 1 from public.sites where template_version_id is not null and template_version_id <> 'stv_wordpress_1')")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0025_app_stacks.sql' <<<"${applied}"; then
    # a stack that is not deleted (draft included): an older release has no code for it
    out="$(_hp_features_psql "${pw}" "select 'app-stacks' where exists (select 1 from public.app_stacks where deleted_at is null)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
    # a stack that is not deleted and is on a template version of the extended format (HCP-STACK/v2), or keeps a
    # revision written in it: a release that knows only the first format cannot read that plan (ADR-0036)
    out="$(_hp_features_psql "${pw}" "select 'app-format-v2' where exists (select 1 from public.app_stacks s where s.deleted_at is null and (exists (select 1 from public.app_template_versions v where v.id = s.template_version_id and v.spec_version >= 2) or exists (select 1 from public.app_stack_revisions r where r.stack_id = s.id and r.plan->>'schemaVersion' <> '1')))")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0026_app_routing_options.sql' <<<"${applied}"; then
    # an address that redirects, asks for a password or has paths: an older release writes its route without them,
    # so a protected address would answer everyone (ADR-0037). Compression alone is not counted. A deleted stack
    # keeps no address.
    out="$(_hp_features_psql "${pw}" "select 'app-routing-options' where exists (select 1 from public.app_stack_domains where redirect_to_domain_id is not null or access_username is not null or path_routes <> '[]'::jsonb)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0027_app_stack_backups.sql' <<<"${applied}"; then
    # any backup of an application, also of a deleted one: an older release neither lists nor removes it
    out="$(_hp_features_psql "${pw}" "select 'app-stack-backups' where exists (select 1 from public.app_stack_backups)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0028_app_stack_links.sql' <<<"${applied}"; then
    # a database attached to another application: an older release would remove that application's network under it.
    # Also a database application that is not deleted, linked or not: an older release has no image row for it and
    # refuses its plan at the next start or restart (ADR-0039 D12)
    out="$(_hp_features_psql "${pw}" "select 'app-stack-links' where exists (select 1 from public.app_stack_links) or exists (select 1 from public.app_stacks s join public.app_template_versions v on v.id = s.template_version_id join public.app_templates t on t.id = v.template_id where s.deleted_at is null and t.category = 'database')")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0029_notifications.sql' <<<"${applied}"; then
    # a channel, on or off: an older release sends nothing, and nobody would be told that the alerts went silent
    out="$(_hp_features_psql "${pw}" "select 'notifications' where exists (select 1 from public.notification_channels)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0031_app_stack_tasks.sql' <<<"${applied}"; then
    # a template version that declares tasks (ADR-0042): an older release refuses its source and cannot show it
    out="$(_hp_features_psql "${pw}" "select 'app-tasks' where exists (select 1 from public.app_template_versions where jsonb_typeof(compiled_schema -> 'tasks') = 'array' and jsonb_array_length(compiled_schema -> 'tasks') > 0)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0037_app_stack_backup_schedule.sql' <<<"${applied}"; then
    # the nightly backup of an application (ADR-0038 K12): a switch that is on for an application that is not deleted,
    # or a backup of the new kind (also of a deleted application). An older release does not know the kind, would
    # count it as a backup before an update, and never saves an application at night, so the switch would stay on
    # with nothing behind it and nobody would be told
    out="$(_hp_features_psql "${pw}" "select 'app-backup-schedule' where exists (select 1 from public.app_stack_backup_schedules z join public.app_stacks s on s.id = z.stack_id where z.enabled and s.deleted_at is null) or exists (select 1 from public.app_stack_backups where kind = 'scheduled')")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0040_app_stack_backup_targets.sql' <<<"${applied}"; then
    # the backup destinations chosen for an application that is not deleted (ADR-0038 K14): an older release does not
    # read the table and would save that application to the default destinations, the ones the administrator left out
    # on purpose, with nothing to say so. The choice of a deleted application is not counted: nothing reads it. A last
    # night skipped for no_destination counts too, even once the choice is dropped: an older release does not know the
    # reason and shows its text as undefined until a later night replaces it
    out="$(_hp_features_psql "${pw}" "select 'app-backup-targets' where exists (select 1 from public.app_stack_backup_targets t join public.app_stacks s on s.id = t.stack_id where s.deleted_at is null) or exists (select 1 from public.app_stack_backup_schedules z join public.app_stacks s on s.id = z.stack_id where z.last_skip = 'no_destination' and s.deleted_at is null)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0025_app_stacks.sql' <<<"${applied}"; then
    # a health check by a command (ADR-0036 2.12): a template version whose spec has a service with healthcheck.kind
    # "exec" (every version counts, as for the tasks: versions are never deleted), or the plan of a revision of a stack
    # that is not deleted with a component of that kind. A release before it lists app-format-v2 and passes the
    # gate of that feature, but its health union and its validator refuse the kind: the stack would lose its observed
    # health, its actions would fail on a plan it cannot read, and the version would turn invalid. Containment (@>)
    # looks in every element of the array, and the JSON is built so that no double quote enters this shell string
    out="$(_hp_features_psql "${pw}" "select 'app-health-exec' where exists (select 1 from public.app_template_versions where compiled_schema @> jsonb_build_object('services', jsonb_build_array(jsonb_build_object('healthcheck', jsonb_build_object('kind', 'exec'))))) or exists (select 1 from public.app_stack_revisions r join public.app_stacks s on s.id = r.stack_id where s.deleted_at is null and r.plan @> jsonb_build_object('components', jsonb_build_array(jsonb_build_object('healthcheck', jsonb_build_object('kind', 'exec')))))")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0042_app_stack_primary_address.sql' <<<"${applied}"; then
    # a template version with an environment value that reads the address of its application (ADR-0036 section 8.13,
    # HP_APP_HOST or HP_APP_URL): an older release refuses those variables at compile, so every change of such an
    # application (a deploy, an upgrade, a new address) would be refused after the downgrade. It reads the stored spec,
    # where the values are decoded, never the source text, which may write a name with an escape
    out="$(_hp_features_psql "${pw}" "select 'app-address-values' where exists (select 1 from public.app_template_versions v cross join lateral jsonb_array_elements(case when jsonb_typeof(v.compiled_schema -> 'services') = 'array' then v.compiled_schema -> 'services' else '[]'::jsonb end) s(service) cross join lateral jsonb_array_elements(case when jsonb_typeof(s.service -> 'environment') = 'array' then s.service -> 'environment' else '[]'::jsonb end) e(entry) where jsonb_typeof(e.entry -> 'value') = 'string' and (strpos(e.entry ->> 'value', 'HP_APP_HOST') > 0 or strpos(e.entry ->> 'value', 'HP_APP_URL') > 0))")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0059_customer_branding.sql' <<<"${applied}"; then
    # Inheriting everything leaves a revision row. Only settings, overrides or unapproved edits need this release.
    out="$(_hp_features_psql "${pw}" "select 'customer-branding' where exists (select 1 from public.customer_branding where identity_delegated or access_delegated or published <> '{}'::jsonb or approved <> '{}'::jsonb or owner_fields <> '[]'::jsonb or images <> '{}'::jsonb)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  if grep -qx '0060_customer_branding_domains.sql' <<<"${applied}"; then
    out="$(_hp_features_psql "${pw}" "select 'branding-domains' where exists (select 1 from public.customer_branding_domains) or exists (select 1 from public.retiring_branding_domains)")" || return 1
    [[ -z "${out}" ]] || printf '%s\n' "${out}"
  fi
  return 0
}

# Reads RELEASE.json on stdin; prints its space-separated "features" value (empty when absent).
release_features() {
  sed -n 's/^[[:space:]]*"features":[[:space:]]*"\([a-z0-9 -]*\)".*/\1/p'
}

HP_PANEL_UNITS=(hp-host-agent hp-docker-executor hp-api hp-web)

# systemctl is-active with several units succeeds if ANY is active, so check one by one.
panel_units_active() {
  local u
  for u in "${HP_PANEL_UNITS[@]}"; do
    "${SYSTEMCTL:-systemctl}" is-active --quiet "${u}" || return 1
  done
}

# Prints the first dead panel unit and succeeds; fails if none is dead. Dead = failed, or
# crash-looping: a unit with Restart= sits in activating/auto-restart and never reaches "failed".
panel_dead_unit() {
  local u state
  for u in "${HP_PANEL_UNITS[@]}"; do
    "${SYSTEMCTL:-systemctl}" is-failed --quiet "${u}" && { printf '%s failed\n' "${u}"; return 0; }
    state="$("${SYSTEMCTL:-systemctl}" show -p ActiveState,SubState --value "${u}" 2>/dev/null | paste -sd' ')" || state=""
    [[ "${state}" == "activating auto-restart" ]] && { printf '%s is crash-looping\n' "${u}"; return 0; }
  done
  return 1
}

# Succeeds when the panel ingress is disabled (executor.env HP_PANEL_HOSTNAME empty, as the
# executor reads it) or the hp_ingress_proxy container is running. ${HP_DOCKER_CMD} replaces
# docker for non-root tests only.
panel_proxy_ready() { # <executor.env>
  local host docker=docker
  host="$(env_value "$1" HP_PANEL_HOSTNAME)"
  [[ -n "${host//[[:space:]]/}" ]] || return 0
  ((EUID == 0)) || docker="${HP_DOCKER_CMD:-docker}"
  [[ "$("${docker}" inspect -f '{{.State.Running}}' hp_ingress_proxy 2>/dev/null || true)" == true ]]
}

# Waits up to <timeout> seconds for container <name> to be running. ${HP_DOCKER_CMD} as above.
container_running_within() { # <name> <timeout seconds>
  local deadline=$((SECONDS + $2)) docker=docker
  ((EUID == 0)) || docker="${HP_DOCKER_CMD:-docker}"
  until [[ "$("${docker}" inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" == true ]]; do
    ((SECONDS < deadline)) || return 1
    sleep 3
  done
}

# Waits up to <timeout> seconds for the API readiness probe, the web login page, all four
# panel units active and (panel ingress enabled) hp_ingress_proxy running; gives up early when a
# unit is dead. ${SYSTEMCTL} (default systemctl) is stubbable in tests.
panel_health_check() { # <web bind address> <timeout seconds> [executor.env]
  local deadline=$((SECONDS + $2)) dead env_file="${3:-/etc/hosting-panel/executor.env}"
  printf '  waiting for health (up to %s s)...\n' "$2"
  until curl -fs -o /dev/null --max-time 5 http://127.0.0.1:4000/health/ready &&
    curl -fs -o /dev/null --max-time 5 "http://$1:3000/login" && panel_units_active &&
    panel_proxy_ready "${env_file}"; do
    ((SECONDS < deadline)) || return 1
    if dead="$(panel_dead_unit)"; then
      printf '  %s\n' "${dead}" >&2
      return 1
    fi
    sleep 3
  done
}
