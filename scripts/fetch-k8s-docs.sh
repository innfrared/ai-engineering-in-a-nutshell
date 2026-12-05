#!/usr/bin/env bash
# Downloads the Kubernetes "Concepts" documentation (CC BY 4.0, https://github.com/kubernetes/website)
# at a pinned commit into data/k8s-docs, so retrieval results are reproducible.
set -euo pipefail

COMMIT=1ca71da6203269e1e553a1c80e9e879a4bc31d29
DEST="$(cd "$(dirname "$0")/.." && pwd)/data/k8s-docs"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git -C "$TMP" init -q
git -C "$TMP" remote add origin https://github.com/kubernetes/website.git
git -C "$TMP" sparse-checkout set --no-cone content/en/docs/concepts
git -C "$TMP" fetch -q --depth 1 --filter=blob:none origin "$COMMIT"
git -C "$TMP" checkout -q FETCH_HEAD

rm -rf "$DEST"
mkdir -p "$(dirname "$DEST")"
cp -R "$TMP/content/en/docs/concepts" "$DEST"
echo "$(find "$DEST" -name '*.md' | wc -l | tr -d ' ') markdown files in $DEST (kubernetes/website@${COMMIT:0:7})"
