#!/bin/bash
set -euo pipefail

# Works on GitHub Actions and locally (defaults to the repo root).
WORKSPACE="${GITHUB_WORKSPACE:-$(cd "$(dirname "$0")/../.." && pwd)}"
RCLONE_CONFIG="$WORKSPACE/.rclone/rclone.conf"
REPLAYS_ROOT="$WORKSPACE/docs/replays"
MANIFEST="$REPLAYS_ROOT/.sync-manifest.json"

# Source Drive folder and where it lands under docs/replays/.
# To add another Drive folder, add a remote to rclone.conf/setup_rclone.sh
# and a second sync+manifest line here.
REMOTE="lwg_replays_by_ce:"
PREFIX="ce_replay_folder/CE Replay Folder"

TARGET="$REPLAYS_ROOT/$PREFIX"
mkdir -p "$TARGET"
GZ_STORE="$WORKSPACE/.github/gha_scripts/gz_store.py"

LISTING=$(mktemp)
NEED=$(mktemp)
STAGING=$(mktemp -d)
trap 'rm -rf "$LISTING" "$NEED" "$STAGING"' EXIT

# Replays are stored gzipped (X.json.gz) while Drive holds X.json, so a plain
# `rclone copy` would re-download everything every run. List Drive first
# (metadata only), then fetch just the files that are new or changed.
echo "=== Listing $REMOTE ==="
rclone --config="$RCLONE_CONFIG" lsjson -R --files-only \
    --exclude ".DS_Store" "$REMOTE" > "$LISTING"

python3 "$GZ_STORE" plan "$REPLAYS_ROOT" "$PREFIX" "$LISTING" > "$NEED"
echo "=== $(wc -l < "$NEED" | tr -d ' ') new or changed files on Drive ==="

# copy, never sync: the collection is append-only. Replays deleted from the
# Drive folder stay on the site (their dates live on in the manifest).
if [ -s "$NEED" ]; then
    rclone --config="$RCLONE_CONFIG" copy "$REMOTE" "$STAGING" \
        --files-from-raw "$NEED" --no-traverse --verbose
    python3 "$GZ_STORE" store "$STAGING" "$TARGET"
fi
# Anything committed or copied in plain (e.g. by hand) gets gzipped too.
python3 "$GZ_STORE" inplace "$TARGET"

echo "=== Building sync manifest ==="
python3 "$WORKSPACE/.github/gha_scripts/build_manifest.py" \
    "$MANIFEST" "$REPLAYS_ROOT" "$REMOTE" "$PREFIX" "$LISTING"

echo "Synced $(find "$TARGET" -type f | wc -l) files"
