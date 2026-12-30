#!/usr/bin/env bash
set -euo pipefail
umask 077

SOURCE=""
DEST="/opt/dilee/agent/tickets"

find_node() {
  if [ -n "${TICKET_BACKUP_NODE:-}" ] && [ -x "$TICKET_BACKUP_NODE" ]; then
    printf '%s\n' "$TICKET_BACKUP_NODE"
    return 0
  fi
  local from_path=""
  if from_path="$(command -v node 2>/dev/null)"; then
    printf '%s\n' "$from_path"
    return 0
  fi
  local candidate
  for candidate in /usr/bin/node /usr/local/bin/node /opt/node24/bin/node; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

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
  if [ -L "$DEST" ]; then
    echo "destination is a symlink (possibly dangling): $DEST" >&2
    exit 1
  fi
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

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "找不到 node" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

LC_ALL=C tar -tvzf "$SOURCE" > "$WORK_DIR/tar.verbose"
while IFS= read -r line; do
  entry_type="${line:0:1}"
  if [ "$entry_type" != "-" ] && [ "$entry_type" != "d" ]; then
    echo "archive contains disallowed entry type: $line" >&2
    exit 1
  fi
done < "$WORK_DIR/tar.verbose"

LC_ALL=C tar -tzf "$SOURCE" > "$WORK_DIR/tar.list"
while IFS= read -r entry; do
  case "$entry" in
    /*|..|../*|*/../*|*/..)
      echo "archive contains disallowed path: $entry" >&2
      exit 1
      ;;
  esac
done < "$WORK_DIR/tar.list"

tar -xzf "$SOURCE" -C "$WORK_DIR"

if [ -L "$WORK_DIR/MANIFEST.sha256" ] || [ -L "$WORK_DIR/data" ] || [ ! -f "$WORK_DIR/MANIFEST.sha256" ] || [ ! -d "$WORK_DIR/data" ]; then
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

"$NODE_BIN" -e '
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
