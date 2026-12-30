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
STAGE_MARKER=""
LOCK_FILE=""
LOCK_DIR=""
IN_CRITICAL=0
COMMITTED=0
ROLLING_BACK=0
SIGNAL_RECEIVED=0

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

acquire_lock() {
  LOCK_FILE="${TARGET}.update.lock"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$LOCK_FILE"
    if ! flock -n 9; then
      fail "another update is already running (lock: $LOCK_FILE)" 1
    fi
    return 0
  fi
  LOCK_DIR="${TARGET}.update.lock.d"
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    local existing_pid=""
    if [ -f "$LOCK_DIR/pid" ]; then
      existing_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    fi
    if [ -n "$existing_pid" ] && ! kill -0 "$existing_pid" 2>/dev/null; then
      rm -rf "$LOCK_DIR" 2>/dev/null || true
      mkdir "$LOCK_DIR" 2>/dev/null || fail "another update is already running (lock: $LOCK_DIR)" 1
    else
      fail "another update is already running (lock: $LOCK_DIR)" 1
    fi
  fi
  echo "$$" > "$LOCK_DIR/pid"
}

release_lock_dir() {
  if [ -n "$LOCK_DIR" ] && [ -d "$LOCK_DIR" ]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    LOCK_DIR=""
  fi
}

describe_path() {
  local p="$1"
  if [ -z "$p" ]; then
    echo "(未设置)"
  elif [ -L "$p" ]; then
    echo "$p (符号链接)"
  elif [ -e "$p" ]; then
    echo "$p (存在)"
  else
    echo "$p (不存在)"
  fi
}

report_rollback_failure() {
  {
    echo "自动回滚失败，需要人工处理"
    echo "当前目录状态："
    echo "  target: $(describe_path "$TARGET")"
    echo "  previous: $(describe_path "$PREVIOUS")"
    echo "  old_previous_bak: $(describe_path "$OLD_PREV_BAK")"
    echo "  stage: $(describe_path "$STAGE_DIR")"
    echo "  failed: $(describe_path "$FAILED_DIR")"
    echo "建议恢复命令："
    if [ -n "$STAGE_MARKER" ] && [ -e "$TARGET/$STAGE_MARKER" ]; then
      echo "  mv \"$TARGET\" \"$FAILED_DIR\""
    fi
    if [ -n "$PREVIOUS" ] && [ -d "$PREVIOUS" ] && [ ! -L "$PREVIOUS" ] && [ ! -e "$TARGET" ]; then
      echo "  mv \"$PREVIOUS\" \"$TARGET\""
    fi
    if [ -n "$OLD_PREV_BAK" ] && { [ -e "$OLD_PREV_BAK" ] || [ -L "$OLD_PREV_BAK" ]; } && [ ! -e "$PREVIOUS" ] && [ ! -L "$PREVIOUS" ]; then
      echo "  mv \"$OLD_PREV_BAK\" \"$PREVIOUS\""
    fi
    echo "  pm2 restart $PM2_NAME --update-env"
    echo "  pm2 status $PM2_NAME"
  } >&2
}

rollback() {
  if [ "$ROLLING_BACK" -eq 1 ]; then
    return 0
  fi
  ROLLING_BACK=1
  trap '' INT TERM HUP

  local rb_failed=0
  if [ -n "$STAGE_MARKER" ] && [ -e "$TARGET/$STAGE_MARKER" ]; then
    if ! mv "$TARGET" "$FAILED_DIR" 2>/dev/null; then
      rb_failed=1
    fi
  fi
  if [ ! -e "$TARGET" ] && [ ! -L "$TARGET" ]; then
    if [ -n "$PREVIOUS" ] && [ -d "$PREVIOUS" ] && [ ! -L "$PREVIOUS" ]; then
      if ! mv "$PREVIOUS" "$TARGET" 2>/dev/null; then
        rb_failed=1
      fi
    elif [ "$IN_CRITICAL" -eq 1 ]; then
      rb_failed=1
    fi
  fi
  if [ -n "$OLD_PREV_BAK" ] && { [ -e "$OLD_PREV_BAK" ] || [ -L "$OLD_PREV_BAK" ]; }; then
    if [ ! -e "$PREVIOUS" ] && [ ! -L "$PREVIOUS" ]; then
      if ! mv "$OLD_PREV_BAK" "$PREVIOUS" 2>/dev/null; then
        rb_failed=1
      fi
    fi
  fi
  if [ "$IN_CRITICAL" -eq 1 ]; then
    if ! "$PM2_BIN" restart "$PM2_NAME" --update-env >/dev/null 2>&1 9>&-; then
      rb_failed=1
    fi
  fi
  if [ -n "$FAILED_DIR" ] && { [ -e "$FAILED_DIR" ] || [ -L "$FAILED_DIR" ]; }; then
    if ! rm -rf "$FAILED_DIR" 2>/dev/null; then
      rb_failed=1
    fi
  fi
  if [ -n "$STAGE_DIR" ] && { [ -e "$STAGE_DIR" ] || [ -L "$STAGE_DIR" ]; }; then
    if ! rm -rf "$STAGE_DIR" 2>/dev/null; then
      rb_failed=1
    fi
  fi
  if [ "$rb_failed" -ne 0 ]; then
    report_rollback_failure
    return 3
  fi
  return 0
}

on_exit() {
  local rc=$?
  if [ "$COMMITTED" -eq 0 ]; then
    if ! rollback; then
      rc=3
    fi
  elif [ -n "$OLD_PREV_BAK" ] && { [ -e "$OLD_PREV_BAK" ] || [ -L "$OLD_PREV_BAK" ]; }; then
    rm -rf "$OLD_PREV_BAK" 2>/dev/null || true
  fi
  release_lock_dir
  exit "$rc"
}

check_signal() {
  if [ "$SIGNAL_RECEIVED" -ne 0 ]; then
    echo "interrupted by signal; rolling back" >&2
    exit 143
  fi
}

pm2_status_json() {
  local raw=""
  raw="$("$PM2_BIN" jlist 2>/dev/null 9>&- || true)"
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

check_stable() {
  local baseline=""
  local deadline_ms=""
  local start_info=""
  if [ "$SIGNAL_RECEIVED" -ne 0 ]; then
    return 1
  fi
  start_info="$(pm2_status_json || true)"
  if [ "$SIGNAL_RECEIVED" -ne 0 ]; then
    return 1
  fi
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
    if [ "$SIGNAL_RECEIVED" -ne 0 ]; then
      return 1
    fi
    local now_ms=""
    now_ms="$("$NODE_BIN" -e 'console.log(Date.now())')"
    if [ "$now_ms" -ge "$deadline_ms" ]; then
      return 0
    fi
    sleep "$POLL_SEC" || true
    if [ "$SIGNAL_RECEIVED" -ne 0 ]; then
      return 1
    fi
    local cur_info=""
    cur_info="$(pm2_status_json || true)"
    if [ "$SIGNAL_RECEIVED" -ne 0 ]; then
      return 1
    fi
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

acquire_lock
trap on_exit EXIT
trap 'SIGNAL_RECEIVED=1' INT TERM HUP

check_tickets_idle

INITIAL_PM2_INFO="$(pm2_status_json 9>&- || true)"
if [ -z "$INITIAL_PM2_INFO" ]; then
  fail "pm2 process not found: $PM2_NAME" 1
fi
INITIAL_PM2_STATUS="${INITIAL_PM2_INFO%% *}"
if [ "$INITIAL_PM2_STATUS" != "online" ]; then
  fail "pm2 process $PM2_NAME is not online (status: $INITIAL_PM2_STATUS)" 1
fi

STAGE_DIR="${TARGET}.new-$$"
PREVIOUS="${TARGET}.previous"
OLD_PREV_BAK="${PREVIOUS}.bak-$$"
FAILED_DIR="${TARGET}.failed-$$"
STAGE_MARKER=".dilee-update-stage-$$"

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
check_signal

shopt -s nullglob dotglob
for env_file in "$TARGET"/.env*; do
  [ -f "$env_file" ] || continue
  cp -a "$env_file" "$STAGE_DIR/"
done
shopt -u nullglob dotglob
check_signal

(
  cd "$STAGE_DIR"
  "$NPM_BIN" ci
  "$NPM_BIN" run typecheck
) 9>&-
check_signal

touch "$STAGE_DIR/$STAGE_MARKER"
IN_CRITICAL=1
check_signal

"$PM2_BIN" stop "$PM2_NAME" >/dev/null 9>&-
check_signal

if ! check_tickets_idle; then
  echo "tickets became busy after stop; aborting switch and restarting old version" >&2
  exit 1
fi
check_signal

if [ -e "$PREVIOUS" ] || [ -L "$PREVIOUS" ]; then
  mv "$PREVIOUS" "$OLD_PREV_BAK"
  check_signal
fi

mv "$TARGET" "$PREVIOUS"
check_signal

mv "$STAGE_DIR" "$TARGET"
check_signal

if ! "$PM2_BIN" restart "$PM2_NAME" --update-env >/dev/null 9>&-; then
  echo "pm2 restart failed for new version; rolling back" >&2
  exit 1
fi
check_signal

if ! check_stable; then
  check_signal
  echo "new version unstable within ${HEALTH_WAIT_SEC}s; rolling back" >&2
  exit 1
fi
check_signal

trap '' INT TERM HUP
rm -f "$TARGET/$STAGE_MARKER"
if [ -e "$OLD_PREV_BAK" ] || [ -L "$OLD_PREV_BAK" ]; then
  rm -rf "$OLD_PREV_BAK" 2>/dev/null || true
fi
COMMITTED=1
echo "OK updated $TARGET (previous at $PREVIOUS)"
