#!/usr/bin/env bash
# Downloads the React documentation, "Learn" and "Reference" (CC BY 4.0, https://github.com/reactjs/react.dev)
# at a pinned commit into data/react-docs, so retrieval results are reproducible.
set -euo pipefail

COMMIT=3d9862bce9612a3aefb110d6e1f623e907e8bce2
DEST="$(cd "$(dirname "$0")/.." && pwd)/data/react-docs"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git -C "$TMP" init -q
git -C "$TMP" remote add origin https://github.com/reactjs/react.dev.git
git -C "$TMP" sparse-checkout set --no-cone src/content/learn src/content/reference
git -C "$TMP" fetch -q --depth 1 --filter=blob:none origin "$COMMIT"
git -C "$TMP" checkout -q FETCH_HEAD

rm -rf "$DEST"
mkdir -p "$DEST"
cp -R "$TMP/src/content/learn" "$TMP/src/content/reference" "$DEST"
# An internal test page for the site's sandbox, not documentation.
rm "$DEST/learn/rsc-sandbox-test.md"
echo "$(find "$DEST" -name '*.md' | wc -l | tr -d ' ') markdown files in $DEST (reactjs/react.dev@${COMMIT:0:7})"
