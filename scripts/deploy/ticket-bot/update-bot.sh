#!/usr/bin/env bash
set -euo pipefail
umask 077

SOURCE=""
TARGET="/opt/dilee/agent/ticket-agent"
TICKETS=""
PM2_NAME="dilee-ticket-bot"
HEALTH_WAIT_SEC="${UPDATE_BOT_HEALTH_WAIT_SEC:-30}"
POLL_SEC="${UPDATE_BOT_POLL_SEC:-1}"

STAGE_DIR=""
PREVIOUS=""
OLD_PREV_BAK=""
FAILED_DIR=""
STOPPED=0
MOVED_OLD=0
MOVED_NEW=0
COMMITTED=0
ROLLING_BACK=0

fail() {
  echo "$1" >&2
  exit "${2:-1}"
}

find_bin() {
  local name="$1"
  command -v "$name" 2>/dev/null || return 1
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
    --target)
      [ $# -ge 2 ] || fail "missing value for --target" 2
      TARGET="$2"
      shift 2
      ;;
    --target=*)
      TARGET="${1#*=}"
      shift
      ;;
    --tickets)
      [ $# -ge 2 ] || fail "missing value for --tickets" 2
      TICKETS="$2"
      shift 2
      ;;
    --tickets=*)
      TICKETS="${1#*=}"
      shift
      ;;
    --pm2-name)
      [ $# -ge 2 ] || fail "missing value for --pm2-name" 2
      PM2_NAME="$2"
      shift 2
      ;;
    --pm2-name=*)
      PM2_NAME="${1#*=}"
      shift
      ;;
    *)
      fail "unknown argument: $1" 2
      ;;
  esac
done

[ -n "$SOURCE" ] || fail "missing required --source" 2
[ -n "$TARGET" ] || fail "missing required --target" 2
[ -n "$TICKETS" ] || fail "missing required --tickets" 2
[ -n "$PM2_NAME" ] || fail "missing required --pm2-name" 2

while [ "${#SOURCE}" -gt 1 ] && [ "${SOURCE%/}" != "$SOURCE" ]; do SOURCE="${SOURCE%/}"; done
while [ "${#TARGET}" -gt 1 ] && [ "${TARGET%/}" != "$TARGET" ]; do TARGET="${TARGET%/}"; done
while [ "${#TICKETS}" -gt 1 ] && [ "${TICKETS%/}" != "$TICKETS" ]; do TICKETS="${TICKETS%/}"; done

[ -d "$SOURCE" ] || fail "source directory not found: $SOURCE" 1
[ -d "$TARGET" ] || fail "target directory not found: $TARGET" 1
[ -d "$TICKETS" ] || fail "tickets directory not found: $TICKETS" 1

NODE_BIN="$(find_bin node || true)"
[ -n "$NODE_BIN" ] || fail "node not found in PATH" 1
NPM_BIN="$(find_bin npm || true)"
[ -n "$NPM_BIN" ] || fail "npm not found in PATH" 1
PM2_BIN="$(find_bin pm2 || true)"
[ -n "$PM2_BIN" ] || fail "pm2 not found in PATH" 1

"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const target = fs.realpathSync(process.argv[1]);
  const tickets = fs.realpathSync(process.argv[2]);
  if (tickets === target || tickets.startsWith(target + path.sep)) {
    console.error("tickets directory must not be inside target directory");
    process.exit(1);
  }
' "$TARGET" "$TICKETS"

check_tickets_idle() {
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const dir = process.argv[1];
    const busyStates = new Set(["received", "queued", "building", "gated", "deploying"]);
    const entries = fs.readdirSync(dir).sort();
    const busy = [];
    for (const name of entries) {
      if (!name.startsWith("tk_") || !name.endsWith(".json")) continue;
      const full = path.join(dir, name);
      let data;
      try {
        data = JSON.parse(fs.readFileSync(full, "utf8"));
      } catch {
        busy.push(name + ":corrupt");
        continue;
      }
      if (typeof data !== "object" || data === null || Array.isArray(data) || typeof data.state !== "string") {
        busy.push(name + ":corrupt");
        continue;
      }
      if (data.state === "gated" && data.deploy && data.deploy.ok === false) {
        continue;
      }
      if (busyStates.has(data.state)) {
        busy.push((data.no || name) + ":" + data.state);
      }
    }
    if (busy.length > 0) {
      console.error("tickets busy: " + busy.join(", "));
      process.exit(1);
    }
  ' "$TICKETS"
}

check_tickets_idle

rollback() {
  if [ "$ROLLING_BACK" -eq 1 ]; then
    return
  fi
  ROLLING_BACK=1
  if [ "$MOVED_NEW" -eq 1 ]; then
    FAILED_DIR="${TARGET}.failed-$$"
    if [ -e "$TARGET" ]; then
      mv "$TARGET" "$FAILED_DIR" 2>/dev/null || true
    fi
    MOVED_NEW=0
  fi
  if [ "$MOVED_OLD" -eq 1 ]; then
    if [ -d "$PREVIOUS" ] && [ ! -e "$TARGET" ]; then
      mv "$PREVIOUS" "$TARGET" 2>/dev/null || true
    fi
    MOVED_OLD=0
  fi
  if [ -n "$OLD_PREV_BAK" ] && [ -e "$OLD_PREV_BAK" ] && [ ! -e "$PREVIOUS" ]; then
    mv "$OLD_PREV_BAK" "$PREVIOUS" 2>/dev/null || true
    OLD_PREV_BAK=""
  fi
  if [ "$STOPPED" -eq 1 ]; then
    "$PM2_BIN" restart "$PM2_NAME" --update-env >/dev/null 2>&1 || true
    STOPPED=0
  fi
  if [ -n "$FAILED_DIR" ] && [ -e "$FAILED_DIR" ]; then
    rm -rf "$FAILED_DIR" 2>/dev/null || true
    FAILED_DIR=""
  fi
  if [ -n "$STAGE_DIR" ] && [ -e "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR" 2>/dev/null || true
    STAGE_DIR=""
  fi
}

on_exit() {
  local rc=$?
  if [ "$COMMITTED" -eq 0 ]; then
    rollback
  elif [ -n "$OLD_PREV_BAK" ] && [ -e "$OLD_PREV_BAK" ]; then
    rm -rf "$OLD_PREV_BAK" 2>/dev/null || true
  fi
  exit "$rc"
}

on_signal() {
  rollback
  exit 130
}

trap on_exit EXIT
trap on_signal INT TERM HUP

STAGE_DIR="${TARGET}.new-$$"
PREVIOUS="${TARGET}.previous"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"

"$NODE_BIN" -e '
  const fs = require("fs");
  const path = require("path");
  const src = process.argv[1];
  const dst = process.argv[2];
  function copyDir(from, to) {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const name = entry.name;
      if (name === "node_modules" || name === "test" || name.startsWith(".env")) continue;
      if (entry.isFile() && /\.test\.[cm]?[jt]s$/.test(name)) continue;
      const srcPath = path.join(from, name);
      const dstPath = path.join(to, name);
      if (entry.isDirectory()) {
        copyDir(srcPath, dstPath);
      } else if (entry.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(srcPath), dstPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
        const mode = fs.statSync(srcPath).mode;
        fs.chmodSync(dstPath, mode);
      }
    }
  }
  copyDir(src, dst);
' "$SOURCE" "$STAGE_DIR"

shopt -s nullglob dotglob
for env_file in "$TARGET"/.env*; do
  [ -f "$env_file" ] || continue
  cp -a "$env_file" "$STAGE_DIR/"
done
shopt -u nullglob dotglob

(
  cd "$STAGE_DIR"
  "$NPM_BIN" ci
  "$NPM_BIN" run typecheck
)

"$PM2_BIN" stop "$PM2_NAME" >/dev/null
STOPPED=1

if ! check_tickets_idle; then
  echo "tickets became busy after stop; aborting switch and restarting old version" >&2
  exit 1
fi

if [ -e "$PREVIOUS" ]; then
  OLD_PREV_BAK="${PREVIOUS}.bak-$$"
  mv "$PREVIOUS" "$OLD_PREV_BAK"
fi

mv "$TARGET" "$PREVIOUS"
MOVED_OLD=1
mv "$STAGE_DIR" "$TARGET"
MOVED_NEW=1
STAGE_DIR=""

if ! "$PM2_BIN" restart "$PM2_NAME" --update-env >/dev/null; then
  echo "pm2 restart failed for new version; rolling back" >&2
  exit 1
fi

pm2_status_json() {
  local raw=""
  raw="$("$PM2_BIN" jlist 2>/dev/null || true)"
  "$NODE_BIN" -e '
    const name = process.argv[1];
    let list;
    try {
      list = JSON.parse(process.argv[2] || "[]");
    } catch {
      process.exit(1);
    }
    const app = Array.isArray(list) ? list.find((item) => item && item.name === name) : null;
    if (!app || !app.pm2_env) process.exit(1);
    const status = String(app.pm2_env.status || "");
    const restarts = Number(app.pm2_env.restart_time || 0);
    console.log(status + " " + restarts);
  ' "$PM2_NAME" "$raw"
}

check_stable() {
  local baseline=""
  local deadline_ms=""
  local start_info=""
  start_info="$(pm2_status_json || true)"
  if [ -z "$start_info" ]; then
    return 1
  fi
  local start_status="${start_info%% *}"
  local start_restarts="${start_info##* }"
  if [ "$start_status" != "online" ]; then
    return 1
  fi
  baseline="$start_restarts"
  deadline_ms="$("$NODE_BIN" -e 'console.log(Date.now() + Math.max(0, Number(process.argv[1])) * 1000)' "$HEALTH_WAIT_SEC")"
  while true; do
    local now_ms=""
    now_ms="$("$NODE_BIN" -e 'console.log(Date.now())')"
    if [ "$now_ms" -ge "$deadline_ms" ]; then
      return 0
    fi
    sleep "$POLL_SEC"
    local cur_info=""
    cur_info="$(pm2_status_json || true)"
    if [ -z "$cur_info" ]; then
      return 1
    fi
    local cur_status="${cur_info%% *}"
    local cur_restarts="${cur_info##* }"
    if [ "$cur_status" != "online" ] || [ "$cur_restarts" != "$baseline" ]; then
      return 1
    fi
  done
}

if ! check_stable; then
  echo "new version unstable within ${HEALTH_WAIT_SEC}s; rolling back" >&2
  exit 1
fi

COMMITTED=1
STOPPED=0
echo "OK updated $TARGET (previous at $PREVIOUS)"
