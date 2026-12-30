#!/usr/bin/env bash
set -euo pipefail
umask 077

SOURCE="/opt/dilee/agent/tickets"
DEST="/opt/dilee/ticket-backups"
KEEP_DAYS=7
LOG_FILE="${TICKET_BACKUP_LOG:-/var/log/dilee-ticket-backup.log}"

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG_FILE" 2>/dev/null || true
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
    --keep-days)
      [ $# -ge 2 ] || { echo "missing value for --keep-days" >&2; exit 2; }
      KEEP_DAYS="$2"
      shift 2
      ;;
    --keep-days=*)
      KEEP_DAYS="${1#*=}"
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

case "$KEEP_DAYS" in
  ''|*[!0-9]*)
    echo "invalid --keep-days: $KEEP_DAYS" >&2
    exit 2
    ;;
esac

if [ ! -d "$SOURCE" ]; then
  log "ERROR source directory not found: $SOURCE"
  echo "source directory not found: $SOURCE" >&2
  exit 1
fi

mkdir -p "$DEST"
chmod 700 "$DEST"

WORK_DIR="$(mktemp -d)"
TMP_ARCHIVE=""
cleanup() {
  rm -rf "$WORK_DIR"
  if [ -n "$TMP_ARCHIVE" ]; then
    rm -f "$TMP_ARCHIVE"
  fi
}
trap cleanup EXIT

copy_and_validate() {
  local stage_data="$1"
  rm -rf "$stage_data"
  mkdir -p "$stage_data"
  cp -a "$SOURCE"/. "$stage_data/"
  find "$stage_data" -type f -name '*.tmp-*' -delete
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
  ' "$stage_data"
}

STAGE_DIR="$WORK_DIR/stage"
STAGE_DATA="$STAGE_DIR/data"
mkdir -p "$STAGE_DIR"

if ! copy_and_validate "$STAGE_DATA"; then
  log "WARN json validation failed on first attempt, retrying"
  if ! copy_and_validate "$STAGE_DATA"; then
    log "ERROR json validation failed after retry"
    echo "json validation failed after retry" >&2
    exit 1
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
  log "ERROR archive verification missing manifest or data"
  echo "archive verification failed: missing manifest or data" >&2
  exit 1
fi

if [ -s "$VERIFY_DIR/MANIFEST.sha256" ]; then
  (cd "$VERIFY_DIR/data" && sha256sum -c "$VERIFY_DIR/MANIFEST.sha256" >/dev/null)
fi

actual_files="$(cd "$VERIFY_DIR/data" && find . -type f | LC_ALL=C sort)"
manifest_files="$(sed 's/^[0-9a-fA-F]\{64\} [ *]//' "$VERIFY_DIR/MANIFEST.sha256" | LC_ALL=C sort)"
if [ "$actual_files" != "$manifest_files" ]; then
  log "ERROR archive manifest file list mismatch"
  echo "archive manifest file list mismatch" >&2
  exit 1
fi

TS="$(date +%Y%m%d-%H%M%S)"
ARCHIVE_PATH="$DEST/tickets-${TS}.tar.gz"
chmod 600 "$TMP_ARCHIVE"
mv "$TMP_ARCHIVE" "$ARCHIVE_PATH"
TMP_ARCHIVE=""
chmod 700 "$DEST"

find "$DEST" -maxdepth 1 -type f \
  -name 'tickets-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].tar.gz' \
  -mtime "+$KEEP_DAYS" -delete

log "OK backup created: $ARCHIVE_PATH"
