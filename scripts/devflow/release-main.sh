#!/usr/bin/env bash
# Prepare a release locally. Publish only after the caller has validated the archive.
set -euo pipefail
# shellcheck disable=SC1091
. "$(git rev-parse --show-toplevel)/scripts/devflow/lib.sh"
cd "$DF_ROOT"

prepare() {
  local notes=$1 latest base current tag candidate
  df_git_auth fetch -q --tags origin "+refs/heads/$MAIN_BRANCH:refs/remotes/origin/$MAIN_BRANCH"
  current=$(git rev-parse "origin/$MAIN_BRANCH")
  git checkout -q --detach "$current"

  latest=$(gh release view --json tagName --jq .tagName)
  base=$(git rev-parse --verify "refs/tags/$latest^{commit}")
  if ! git merge-base --is-ancestor "$base" "$current"; then
    echo "ERROR: published release $latest is outside $MAIN_BRANCH history." >&2
    return 1
  fi

  # If an earlier run pushed the bump and tag but failed to publish, finish that release first.
  tag=$(df_release_tag)
  if [ "$tag" != "$latest" ] && candidate=$(git rev-parse --verify -q "refs/tags/$tag^{commit}") &&
    git merge-base --is-ancestor "$base" "$candidate" && git merge-base --is-ancestor "$candidate" "$current"; then
    git for-each-ref --format='%(contents)' "refs/tags/$tag" > "$notes"
    if ! grep -Fxq "Commit: \`$candidate\`" "$notes"; then
      echo "ERROR: tag $tag exists without notes from a prepared release." >&2
      return 1
    fi
    git checkout -q --detach "$candidate"
    echo "Resuming publication of $tag ($candidate)."
    current=''
  else
    # A legacy release may have bumped main before its draft was published.
    if [ "$tag" != "$latest" ]; then
      git restore --source="$base" -- CHANGELOG.md
    fi
    bash "$DF_DIR/bump-version.sh" --allow-branch --amend-head --since "$base" --release-notes-out "$notes"
    candidate=$(git rev-parse HEAD)
    if [ "$candidate" = "$current" ]; then
      echo "No releasable changes since $latest."
      return
    fi
    tag=$(df_release_tag)
    printf '\n---\n\nCommit: `%s`\n' "$candidate" >> "$notes"
    printf '\nInstall: see "Installazione su un nuovo server" in the README.\nVerify the download with sha256sum -c.\n' >> "$notes"
  fi

  printf 'release_tag=%s\nexpected_main=%s\n' "$tag" "$current" >> "${DEVFLOW_OUTPUT:-${GITHUB_OUTPUT:-/dev/stdout}}"
}

publish() {
  local tag=$1 expected_main=$2 notes=$3 archive=$4 draft
  test -s "$archive" && test -s "$archive.sha256" || {
    echo 'ERROR: release archive or checksum is missing.' >&2
    return 1
  }
  if [ -n "$expected_main" ]; then
    # Persist the tested commit and its tag together. If main advanced, neither ref changes.
    git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      tag -a "$tag" --cleanup=verbatim -F "$notes"
    if ! df_git_auth push --atomic --force-with-lease="refs/heads/$MAIN_BRANCH:$expected_main" \
      origin "HEAD:refs/heads/$MAIN_BRANCH" "refs/tags/$tag"; then
      echo 'ERROR: release push failed. Start a new manual run to refresh main and its tags.' >&2
      return 1
    fi
  fi

  if draft=$(gh release view "$tag" --json isDraft --jq .isDraft); then
    if [ "$draft" != true ]; then
      echo "Release $tag is already published."
      return
    fi
  else
    gh release create "$tag" --verify-tag --title "$tag" --notes-file "$notes" --draft
  fi
  gh release upload "$tag" "$archive" "$archive.sha256" --clobber
  gh release edit "$tag" --notes-file "$notes" --draft=false --latest
}

case ${1:-} in
  prepare) prepare "${2:?missing notes file}" ;;
  publish) publish "${2:?missing tag}" "${3?missing expected main}" "${4:?missing notes file}" "${5:?missing archive}" ;;
  *) echo 'Usage: release-main.sh prepare <notes-file> | publish <tag> <expected-main> <notes-file> <archive>' >&2; exit 1 ;;
esac
