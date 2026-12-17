#!/usr/bin/env bash
# 只读状态：模式、远端与线上版本、每服务当前 release、探针实测结果、磁盘、最近一次计划。
#
# 为什么这里一律不建目录、不写状态、不取锁：运维通常在故障中跑它，
# 一个「顺手把 state 目录建出来」的只读命令会在磁盘满的时候以更难懂的方式失败。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_DIR="${DIL_ENGINE:-$(dirname "$HERE")}"
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/common.sh"
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/switch.sh"
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/verify.sh"

AS_JSON=0
for arg in "$@"; do
  case "$arg" in
    --json) AS_JSON=1 ;;
    -h|--help)
      printf '%s\n' "用法：dil-status.sh [--json]"
      exit 0
      ;;
    *) printf '未知参数：%s\n' "$arg" >&2; exit 2 ;;
  esac
done

load_engine_conf

STATE_JSON="$(state_show)"
MODE_EFFECTIVE="${DIL_MODE:-${MODE:-observe}}"
OBSERVED="$(printf '%s' "$STATE_JSON" | json_get observed_commit)"
LAST_PROCESSED="$(printf '%s' "$STATE_JSON" | json_get last_processed)"
LAST_DEPLOYED="$(printf '%s' "$STATE_JSON" | json_get last_deployed)"
LAST_SUCCESS="$(printf '%s' "$STATE_JSON" | json_get last_success_at)"
LAST_ERROR="$(printf '%s' "$STATE_JSON" | json_get last_error)"
FAILED_COMMIT="$(printf '%s' "$STATE_JSON" | json_get failed_commit)"
RETRY_AFTER="$(printf '%s' "$STATE_JSON" | json_get retry_after)"
PENDING_TX="$(printf '%s' "$STATE_JSON" | json_get pending_transaction)"
LAST_PLAN="$(printf '%s' "$STATE_JSON" | json_get last_plan)"

SERVICES="$(node -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(Object.keys(m.services||{}).join(" "))' "$IMPACT_MAP" 2>/dev/null || printf 'api web')"

# 实测探针而不是只回显状态文件：状态说「已部署」而进程已经挂了，正是需要 status 来回答的问题。
probe_report() {
  local svc="$1"
  case "$svc" in
    api)
      curl -fsS -m 5 "http://127.0.0.1:${API_PORT}/api/v1/health" 2>/dev/null |
        node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(0,"utf8"))}catch{}const d=j.data||{};process.stdout.write(`${d.status||"unreachable"} build=${d.build||"-"}`)' ||
        printf 'unreachable'
      ;;
    web)
      curl -fsS -m 5 "http://127.0.0.1:${WEB_PORT}/version.json" 2>/dev/null |
        node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(0,"utf8"))}catch{}process.stdout.write(`sha=${j.sha||"-"}`)' ||
        printf 'unreachable'
      ;;
    *) printf '-' ;;
  esac
}

current_of() { readlink "$CURRENT_DIR/$1" 2>/dev/null || printf '(未建立)'; }
pm2_cwd_of() { pm2_cwd "$(pm2_name_of "$1")" 2>/dev/null || printf '(无此进程)'; }

# 磁盘用「读不到就说读不到」，不在这里做闸门判断：status 的职责是报告，不是拦截。
disk_available() {
  local gb
  gb="$(df -BG --output=avail "$DIL_ROOT" 2>/dev/null | tail -1 | tr -dc '0-9')"
  if [ -n "$gb" ]; then printf '%sG 可用' "$gb"; else printf '(读不到)'; fi
}

# 用 flock 试探一次而不是看文件是否存在：锁文件是一直存在的，存在不代表有人在跑。
lock_held() {
  if [ ! -f "$LOCK_FILE" ]; then printf '0'; return 0; fi
  if flock -n "$LOCK_FILE" true 2>/dev/null; then printf '0'; else printf '1'; fi
}

releases_list() {
  find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' 2>/dev/null |
    sort -rn | awk '{printf "%s|", $2}'
}

if [ "$AS_JSON" = 1 ]; then
  SERVICES_JSON="$(node -e '
const fs = require("fs");
const svc = process.argv[1].split(" ").filter(Boolean);
const rel = process.argv[2].split("|");
const cur = process.argv[3].split("|");
const prb = process.argv[4].split("|");
const out = svc.map((name, i) => ({ service: name, release: rel[i] || null, current: cur[i] || null, probe: prb[i] || null }));
process.stdout.write(JSON.stringify(out));
' "$SERVICES" \
    "$(for svc in $SERVICES; do printf '%s|' "$(printf '%s' "$STATE_JSON" | json_get "services.$svc.release")"; done)" \
    "$(for svc in $SERVICES; do printf '%s|' "$(current_of "$svc")"; done)" \
    "$(for svc in $SERVICES; do printf '%s|' "$(probe_report "$svc")"; done)")"

  node -e '
const fs = require("fs");
const a = process.argv.slice(1);
const payload = {
  mode: a[0],
  modeConfigured: a[1],
  root: a[2],
  observed_commit: a[3] || null,
  last_processed: a[4] || null,
  last_deployed: a[5] || null,
  last_success_at: a[6] || null,
  failed_commit: a[7] || null,
  retry_after: a[8] || null,
  last_error: a[9] || null,
  pending_transaction: a[10] || null,
  last_plan: (() => { try { return JSON.parse(a[11]); } catch { return null; } })(),
  services: JSON.parse(a[12]),
  disk: { root: a[2], available: a[13] || null },
  releases: (a[14] || "").split("|").filter(Boolean),
  lock_held: a[15] === "1",
};
process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
' "$MODE_EFFECTIVE" "${MODE:-observe}" "$DIL_ROOT" "$OBSERVED" "$LAST_PROCESSED" "$LAST_DEPLOYED" \
    "$LAST_SUCCESS" "$FAILED_COMMIT" "$RETRY_AFTER" "$LAST_ERROR" "$PENDING_TX" "${LAST_PLAN:-null}" \
    "$SERVICES_JSON" "$(disk_available)" "$(releases_list)" "$(lock_held)"
  exit 0
fi

printf '== 自动部署状态 ==\n'
printf '模式：            %s（engine.conf: %s）\n' "$MODE_EFFECTIVE" "${MODE:-observe}"
printf '根目录：          %s\n' "$DIL_ROOT"
printf 'observed（远端）：%s\n' "${OBSERVED:-(未记录)}"
printf 'last_processed：  %s\n' "${LAST_PROCESSED:-(未记录)}"
printf 'last_deployed：   %s\n' "${LAST_DEPLOYED:-(未记录)}"
printf 'last_success_at： %s\n' "${LAST_SUCCESS:-(未记录)}"
printf '磁盘剩余：        %s\n' "$(disk_available)"
printf '锁：              %s\n' "$(if [ "$(lock_held)" = 1 ]; then printf '被占用（有轮次正在跑）'; else printf '空闲'; fi)"
printf '\n-- 服务 --\n'
for svc in $SERVICES; do
  printf '%-4s release=%-42s current=%s\n' "$svc" "$(printf '%s' "$STATE_JSON" | json_get "services.$svc.release")" "$(current_of "$svc")"
  printf '     pm2 cwd=%s\n' "$(pm2_cwd_of "$svc")"
  printf '     探针   =%s\n' "$(probe_report "$svc")"
done
printf '\n-- 最近一次计划 --\n'
if [ -n "$LAST_PLAN" ]; then
  printf '%s\n' "$LAST_PLAN"
else
  printf '(无)\n'
fi
printf '\n-- 失败与事务 --\n'
printf 'failed_commit：   %s\n' "${FAILED_COMMIT:-(无)}"
printf 'retry_after：     %s\n' "${RETRY_AFTER:-(无)}"
printf 'pending_tx：      %s\n' "${PENDING_TX:-(无)}"
printf 'last_error：      %s\n' "${LAST_ERROR:-(无)}"
printf '\n-- releases --\n%s\n' "$(releases_list | tr '|' '\n' | sed '/^$/d')"
exit 0