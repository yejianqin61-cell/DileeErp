#!/usr/bin/env bash
set -euo pipefail
umask 077

SOURCE="/opt/dilee/agent/tickets"
DEST="/opt/dilee/ticket-backups"
KEEP_DAYS=7
LOG_FILE="${TICKET_BACKUP_LOG:-/var/log/dilee-ticket-backup.log}"
LOGGED_ERROR=0
WORK_DIR=""
TMP_ARCHIVE=""

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

fail() {
  local msg="$1"
  local code="${2:-1}"
  LOGGED_ERROR=1
  log "ERROR $msg"
  echo "$msg" >&2
  exit "$code"
}

on_err() {
  local rc=$?
  local line="${1:-unknown}"
  local cmd="${2:-unknown}"
  if [ "$LOGGED_ERROR" -eq 0 ]; then
    LOGGED_ERROR=1
    log "ERROR command failed (line $line, exit $rc): $cmd"
  fi
}

cleanup() {
  if [ -n "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
  if [ -n "$TMP_ARCHIVE" ]; then
    rm -f "$TMP_ARCHIVE"
  fi
}

trap 'on_err "$LINENO" "$BASH_COMMAND"' ERR
trap cleanup EXIT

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
      [ $# -ge 2 ] || fail "missing value for --source" 2
      SOURCE="$2"
      shift 2
      ;;
    --source=*)
      SOURCE="${1#*=}"
      shift
      ;;
    --dest)
      [ $# -ge 2 ] || fail "missing value for --dest" 2
      DEST="$2"
      shift 2
      ;;
    --dest=*)
      DEST="${1#*=}"
      shift
      ;;
    --keep-days)
      [ $# -ge 2 ] || fail "missing value for --keep-days" 2
      KEEP_DAYS="$2"
      shift 2
      ;;
    --keep-days=*)
      KEEP_DAYS="${1#*=}"
      shift
      ;;
    *)
      fail "unknown argument: $1" 2
      ;;
  esac
done

case "$KEEP_DAYS" in
  ''|*[!0-9]*)
    fail "invalid --keep-days: $KEEP_DAYS" 2
    ;;
esac

while [ "${#SOURCE}" -gt 1 ] && [ "${SOURCE%/}" != "$SOURCE" ]; do
  SOURCE="${SOURCE%/}"
done

if [ ! -d "$SOURCE" ]; then
  fail "source directory not found: $SOURCE" 1
fi

while IFS= read -r -d '' entry; do
  rel="${entry#"$SOURCE"/}"
  if [ -L "$entry" ]; then
    fail "source contains symlink: $rel" 1
  fi
  case "$rel" in
    *\\*)
      fail "source contains unsupported filename with backslash: $rel" 1
      ;;
  esac
  if [[ "$rel" == *$'\n'* ]]; then
    fail "source contains unsupported filename with newline: $rel" 1
  fi
done < <(find "$SOURCE" -mindepth 1 -print0)

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  fail "找不到 node" 1
fi

mkdir -p "$DEST"
chmod 700 "$DEST"

WORK_DIR="$(mktemp -d)"

copy_and_validate() {
  local stage_data="$1"
  rm -rf "$stage_data"
  mkdir -p "$stage_data"
  cp -a "$SOURCE"/. "$stage_data/"
  find "$stage_data" -type f -name '*.tmp-*' -delete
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
  ' "$stage_data"
}

STAGE_DIR="$WORK_DIR/stage"
STAGE_DATA="$STAGE_DIR/data"
mkdir -p "$STAGE_DIR"

if ! copy_and_validate "$STAGE_DATA"; then
  log "WARN json validation failed on first attempt, retrying"
  if ! copy_and_validate "$STAGE_DATA"; then
    fail "json validation failed after retry" 1
  fi
fi

MANIFEST="$STAGE_DIR/MANIFEST.sha256"
: > "$MANIFEST"
while IFS= read -r rel; do
  (cd "$STAGE_DATA" && sha256sum "$rel") >> "$MANIFEST"
done < <(cd "$STAGE_DATA" && find . -type f | LC_ALL=C sort)

TMP_ARCHIVE="$(mktemp "$DEST/.tickets-XXXXXX.tar.gz.tmp")"
tar -czf "$TMP_ARCHIVE" -C "$STAGE_DIR" MANIFEST.sha256 data

VERIFY_DIR="$WORK_DIR/verify"
mkdir -p "$VERIFY_DIR"
tar -xzf "$TMP_ARCHIVE" -C "$VERIFY_DIR"

if [ ! -f "$VERIFY_DIR/MANIFEST.sha256" ] || [ ! -d "$VERIFY_DIR/data" ]; then
  fail "archive verification failed: missing manifest or data" 1
fi

if [ -s "$VERIFY_DIR/MANIFEST.sha256" ]; then
  (cd "$VERIFY_DIR/data" && sha256sum -c "$VERIFY_DIR/MANIFEST.sha256" >/dev/null)
fi

actual_files="$(cd "$VERIFY_DIR/data" && find . -type f | LC_ALL=C sort)"
manifest_files="$(sed 's/^[0-9a-fA-F]\{64\} [ *]//' "$VERIFY_DIR/MANIFEST.sha256" | LC_ALL=C sort)"
if [ "$actual_files" != "$manifest_files" ]; then
  fail "archive manifest file list mismatch" 1
fi

TS="$(date +%Y%m%d-%H%M%S)"
chmod 600 "$TMP_ARCHIVE"
ARCHIVE_PATH="$DEST/tickets-${TS}.tar.gz"
suffix=0
while true; do
  if ln "$TMP_ARCHIVE" "$ARCHIVE_PATH" 2>/dev/null; then
    break
  fi
  if [ ! -e "$ARCHIVE_PATH" ]; then
    fail "failed to create archive: $ARCHIVE_PATH" 1
  fi
  suffix=$((suffix + 1))
  ARCHIVE_PATH="$DEST/tickets-${TS}-${suffix}.tar.gz"
done
rm -f "$TMP_ARCHIVE"
TMP_ARCHIVE=""
chmod 700 "$DEST"

find "$DEST" -maxdepth 1 -type f \
  -regextype posix-extended \
  -regex '.*/tickets-[0-9]{8}-[0-9]{6}(-[0-9]+)?\.tar\.gz' \
  -mtime "+$KEEP_DAYS" -delete

log "OK backup created: $ARCHIVE_PATH"
