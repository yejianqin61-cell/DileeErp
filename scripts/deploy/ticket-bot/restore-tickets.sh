#!/usr/bin/env bash
set -euo pipefail
umask 077

SOURCE=""
DEST="/opt/dilee/agent/tickets"

while [ $# -gt 0 ]; do
  case "$1" in
    --source)
      [ $# -ge 2 ] || { echo "missing value for --source" >&2; exit 2; }
      SOURCE="$2"
      shift 2
      ;;
    --source=*)
      SOURCE="${1#*=}"
      shift
      ;;
    --dest)
      [ $# -ge 2 ] || { echo "missing value for --dest" >&2; exit 2; }
      DEST="$2"
      shift 2
      ;;
    --dest=*)
      DEST="${1#*=}"
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [ -z "$SOURCE" ] || [ ! -f "$SOURCE" ]; then
  echo "backup archive not found: $SOURCE" >&2
  exit 1
fi

if [ -z "$DEST" ]; then
  echo "invalid --dest" >&2
  exit 1
fi

check_dest_empty_or_absent() {
  if [ -e "$DEST" ]; then
    if [ ! -d "$DEST" ]; then
      echo "destination exists and is not a directory: $DEST" >&2
      exit 1
    fi
    if [ -n "$(ls -A "$DEST")" ]; then
      echo "destination directory is not empty: $DEST" >&2
      exit 1
    fi
  fi
}

check_dest_empty_or_absent

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

tar -xzf "$SOURCE" -C "$WORK_DIR"

if [ ! -f "$WORK_DIR/MANIFEST.sha256" ] || [ ! -d "$WORK_DIR/data" ]; then
  echo "invalid backup archive: missing MANIFEST.sha256 or data" >&2
  exit 1
fi

if [ -s "$WORK_DIR/MANIFEST.sha256" ]; then
  (cd "$WORK_DIR/data" && sha256sum -c "$WORK_DIR/MANIFEST.sha256" >/dev/null)
fi

actual_files="$(cd "$WORK_DIR/data" && find . -type f | LC_ALL=C sort)"
manifest_files="$(sed 's/^[0-9a-fA-F]\{64\} [ *]//' "$WORK_DIR/MANIFEST.sha256" | LC_ALL=C sort)"
if [ "$actual_files" != "$manifest_files" ]; then
  echo "manifest file list mismatch" >&2
  exit 1
fi

node -e '
  const fs = require("fs");
  const path = require("path");
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        JSON.parse(fs.readFileSync(full, "utf8"));
      }
    }
  }
  walk(process.argv[1]);
' "$WORK_DIR/data"

check_dest_empty_or_absent

if [ ! -e "$DEST" ]; then
  mkdir -p "$(dirname "$DEST")"
  mv "$WORK_DIR/data" "$DEST"
else
  find "$WORK_DIR/data" -mindepth 1 -maxdepth 1 -exec mv {} "$DEST/" \;
fi

find "$DEST" -type d -exec chmod 700 {} +
find "$DEST" -type f -exec chmod 600 {} +
