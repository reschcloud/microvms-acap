#!/bin/sh
# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Create a release:  ./scripts/release.sh X.Y.Z
#
# Checks that the tree is clean and on main, that docs/release-notes/vX.Y.Z.md exists with
# a "## Beim Update beachten" (or "## Upgrade notes") section, sets the version in
# app/manifest.json, commits "Release vX.Y.Z", creates the tag and pushes after
# confirmation. The tag starts .github/workflows/release.yml.
set -eu

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ $# -eq 1 ] || die "usage: $0 X.Y.Z"
version="${1#v}"
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "not a version: $1"
tag="v$version"
notes="docs/release-notes/$tag.md"

cd "$(git rev-parse --show-toplevel)"
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || die "not on main"
[ -z "$(git status --porcelain --untracked-files=no -- . ":!$notes")" ] || die "working tree has uncommitted changes"
git fetch --quiet --tags origin
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && die "tag $tag exists already"
[ "$(git rev-list --count HEAD..origin/main)" -eq 0 ] || die "main is behind origin/main – pull first"

[ -f "$notes" ] || die "$notes is missing (template: docs/release-notes/vX.Y.Z.md.template)"
grep -Eq '^## (Upgrade notes|Beim Update beachten)' "$notes" || die "$notes has no '## Beim Update beachten' section"
grep -q '{{' "$notes" && die "$notes still contains placeholders"

last=$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | head -n 1)
printf 'Release %s (previous: %s)\n\n' "$tag" "${last:-none}"
sed -n '/^## \(Upgrade notes\|Beim Update beachten\)/,$p' "$notes" | sed '/^<!--/,/-->/d'
printf '\nCommit, tag and push %s? [y/N] ' "$tag"
read -r answer </dev/tty
case "$answer" in [yY]*) ;; *) echo "aborted"; exit 1 ;; esac

sed -i "s/^\( *\)\"version\": \"[0-9.]*\"/\1\"version\": \"$version\"/" app/manifest.json
[ "$(sed -n 's/.*"version": "\([0-9.]*\)".*/\1/p' app/manifest.json | head -1)" = "$version" ] \
  || die "could not set the version in app/manifest.json"

git add app/manifest.json "$notes"
git commit -m "Release $tag"
git tag -a "$tag" -m "Micro VMS ACAP $tag"
git push origin main "$tag"
printf '\nPushed %s. The release workflow builds and publishes it:\n' "$tag"
printf '  https://github.com/reschcloud/microvms-acap/actions\n'
