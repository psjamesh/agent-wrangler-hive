#!/usr/bin/env bash
# Install a Beads (bd) release binary, checked against its checksums.txt.
# Usage: install-bd.sh <version|latest> <dest-dir>
# Prints the installed version on the last line of stdout.
set -euo pipefail

want=${1:?version or latest}
dest=${2:?destination directory}
repo=gastownhall/beads

if [ "$want" = latest ]; then
  tag=$(gh api "repos/$repo/releases/latest" --jq .tag_name)
else
  tag="v${want#v}"
fi
version=${tag#v}

case $(uname -m) in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "Unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
os=$(uname -s | tr '[:upper:]' '[:lower:]')
asset="beads_${version}_${os}_${arch}.tar.gz"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
gh release download "$tag" --repo "$repo" --pattern "$asset" --pattern checksums.txt --dir "$tmp" >&2
(cd "$tmp" && grep -E "[[:space:]]\*?${asset}\$" checksums.txt | sha256sum --check --strict - >&2)

mkdir -p "$dest"
tar -xzf "$tmp/$asset" -C "$dest" bd
"$dest/bd" --version >&2
echo "$version"
