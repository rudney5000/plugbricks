#!/usr/bin/env bash
# Publishes one workspace package to npm, unless that exact version is already there. A release goes out under the
# "latest" dist-tag, which is what `npm create plugbricks` and `npm install plugbricks` read; a pre-release version
# (0.2.0-rc.1) goes out under "next", so that nobody gets it without asking.
#
# The release workflow publishes two packages one after the other. If the second publish fails (the network, a rate
# limit), running the workflow again must finish the job instead of failing on the package that is already out:
# `npm publish` of an existing version is an error. Only "this version does not exist" (E404) means "publish";
# any other failure of the lookup stops the run, so a registry that cannot be reached is never taken for a free version.
#
# Usage: scripts/publish-if-new.sh <workspace name>      (NODE_AUTH_TOKEN is read by npm, from the workflow)
set -euo pipefail

name=${1:?usage: publish-if-new.sh <workspace name>}
version=$(node -p "require('./packages/$name/package.json').version")

if found=$(npm view "$name@$version" version 2>&1); then
  echo "$name@$version is already on npm: nothing to publish"
  exit 0
fi
if ! grep -q "E404" <<<"$found"; then
  echo "could not tell whether $name@$version is on npm:" >&2
  echo "$found" >&2
  exit 1
fi

case "$version" in
  *-*) tag=next ;;
  *) tag=latest ;;
esac

echo "publishing $name@$version under $tag"
npm publish -w "$name" --tag "$tag"
