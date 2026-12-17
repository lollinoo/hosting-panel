#!/usr/bin/env bash
# The Node.js of a release: the exact version its RELEASE.json names ("node"), unpacked from nodejs.org into
# <dir>/node-v<version> and reached through /usr/bin/node, which all four panel units start.
# Source this file (after lib/release.sh, for _hp_semver_re); functions return non-zero, never exit.
# Fallback keeps standalone sourcing safe under `set -u`.
_hp_semver_re="${_hp_semver_re:-^[0-9]+\.[0-9]+\.[0-9]+$}"

# The link, the folder of the unpacked versions and the download address. Tests (stubs) override them; as root
# they cannot, so a variable left in the environment never moves the real system.
_hp_node_setting() { # <override variable> <default>
  local v="${!1:-}"
  if [[ "${EUID}" -ne 0 && -n "${v}" ]]; then printf '%s\n' "${v}"; else printf '%s\n' "$2"; fi
}
node_link() { _hp_node_setting HP_NODE_LINK /usr/bin/node; }
node_base() { _hp_node_setting HP_NODE_DIR /opt; }
node_dist() { _hp_node_setting HP_NODE_DIST https://nodejs.org/dist; }

# <RELEASE.json on stdin>: prints its "node" version. 2 = it names none, 1 = it names something that is not x.y.z.
release_node_version() {
  local v
  v="$(sed -n 's/.*"node": *"\([^"]*\)".*/\1/p' | head -n1)" || v=""
  [[ -n "${v}" ]] || return 2
  [[ "${v}" =~ ${_hp_semver_re} ]] || return 1
  printf '%s\n' "${v}"
}

node_runs() { # <binary> <version>: the binary answers --version with v<version>
  [[ "$("$1" --version 2>/dev/null || true)" == "v$2" ]]
}
node_installed() { node_runs "$(node_link)" "$1"; } # <version>: /usr/bin/node already runs it

# Prints where the link points (nothing when there is no link). Non-zero when the path is a file that is not a link:
# it is not ours to replace, and a rollback could not put it back.
node_link_target() {
  local link
  link="$(node_link)"
  if [[ -e "${link}" && ! -L "${link}" ]]; then return 1; fi
  readlink -- "${link}" 2>/dev/null || true
}

# node_fetch <version>: nothing when /usr/bin/node already runs it. Otherwise downloads the tarball and SHASUMS256.txt
# of nodejs.org, checks the one against the other and unpacks it into <dir>/node-v<version>. The link stays as it is.
# 0 done, 4 checksum mismatch, 1 any other failure.
node_fetch() {
  local v="$1" base dist tarball nd
  node_installed "${v}" && return 0
  base="$(node_base)"
  dist="$(node_dist)"
  tarball="node-v${v}-linux-x64.tar.xz"
  nd="$(mktemp -d)" || return 1
  if ! curl -fsSL --retry 3 --connect-timeout 15 -o "${nd}/${tarball}" "${dist}/v${v}/${tarball}" ||
    ! curl -fsSL --retry 3 --connect-timeout 15 -o "${nd}/SHASUMS256.txt" "${dist}/v${v}/SHASUMS256.txt"; then
    printf '[ERROR] Download of Node.js v%s from %s failed\n' "${v}" "${dist}" >&2
    rm -rf -- "${nd}"
    return 1
  fi
  if ! (cd "${nd}" && grep "  ${tarball}\$" SHASUMS256.txt | sha256sum -c --status); then
    printf '[ERROR] Node tarball checksum mismatch (%s)\n' "${tarball}" >&2
    rm -rf -- "${nd}"
    return 4
  fi
  rm -rf -- "${base}/node-v${v}.tmp"
  if ! mkdir -p "${base}/node-v${v}.tmp" ||
    ! tar -xJf "${nd}/${tarball}" --strip-components=1 --no-same-owner -C "${base}/node-v${v}.tmp" ||
    ! rm -rf -- "${base}/node-v${v}" ||
    ! mv -T "${base}/node-v${v}.tmp" "${base}/node-v${v}" ||
    ! chmod -R go+rX "${base}/node-v${v}"; then
    printf '[ERROR] Could not unpack Node.js v%s into %s/node-v%s\n' "${v}" "${base}" "${v}" >&2
    rm -rf -- "${nd}" "${base}/node-v${v}.tmp"
    return 1
  fi
  rm -rf -- "${nd}"
}

node_set_link() { # <target>: points /usr/bin/node at <target>, in one step
  local link
  link="$(node_link)"
  ln -sfn -- "$1" "${link}.new" && mv -T -- "${link}.new" "${link}"
}

# node_activate <version>: checks that the unpacked binary runs, then points /usr/bin/node at it and checks that it
# runs through the link. Nothing when /usr/bin/node already runs it. A fault in either check leaves the link as it was.
node_activate() {
  local v="$1" bin ran
  node_installed "${v}" && return 0
  bin="$(node_base)/node-v${v}/bin/node"
  # Fail here, not when the services start, if the binary cannot run (for example a missing shared library).
  ran="$("${bin}" --version 2>&1)" || ran="${ran:-exit $?}"
  if [[ "${ran}" != "v${v}" ]]; then
    printf '[ERROR] %s does not run as v%s: %s\n' "${bin}" "${v}" "${ran}" >&2
    return 1
  fi
  node_set_link "${bin}" || return 1
  node_installed "${v}" || { printf '[ERROR] %s does not run as v%s\n' "$(node_link)" "${v}" >&2; return 1; }
}

# node_prune <root>: removes the unpacked versions that neither /usr/bin/node points into nor the RELEASE.json of a
# release under <root>/releases names, so a Node.js stays while a kept release can still be rolled back to.
node_prune() {
  local root="$1" base link target keep=" " f v d rc=0
  base="$(node_base)"
  link="$(node_link)"
  target="$(readlink -- "${link}" 2>/dev/null || true)"
  for f in "${root}"/releases/*/RELEASE.json; do
    [[ -f "${f}" ]] || continue
    v="$(release_node_version <"${f}")" || continue
    keep+="${v} "
  done
  for d in "${base}"/node-v*; do
    [[ -d "${d}" && ! -L "${d}" ]] || continue
    v="${d##*/}"
    v="${v#node-v}"
    [[ "${v}" =~ ${_hp_semver_re} ]] || continue
    [[ "${keep}" == *" ${v} "* || "${target}" == "${base}/node-v${v}/"* ]] && continue
    rm -rf -- "${d}" || rc=1
  done
  return "${rc}"
}
