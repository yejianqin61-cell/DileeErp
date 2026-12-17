#!/usr/bin/env bash
# 就绪探针：api 用 health 的 build 字段，web 用 version.json 的 sha 字段。
#
# 为什么要给 web 专门造一个 version.json 探针：Next standalone 的 index.html 是缓存过的
# 静态产物，`/login` 返回 200 只证明「有个 web 在跑」，证明不了「跑的是这一代 release」。
# 而「切换成功但仍是旧代码」正是这套选择性部署最需要防的那类错误 —— 未选中的服务本来就
# 跑在旧 release 上，光看端口通不通分不清是「没切」还是「切了没生效」。
set -euo pipefail

API_PORT="${API_PORT:-3001}"
WEB_PORT="${WEB_PORT:-3000}"

# 冷启动期第一次探测基本必失败（实测 API 起来后约 13 秒才返回 build），
# 所以「探一次算一次」的做法会把慢判成坏；这里统一成有上限的轮询。
READY_INTERVAL="${READY_INTERVAL:-3}"
READY_TIMEOUT_API="${READY_TIMEOUT_API:-120}"
READY_TIMEOUT_WEB="${READY_TIMEOUT_WEB:-60}"

probe_api() {
  local expected="$1" body
  body="$(curl -fsS -m 10 "http://127.0.0.1:${API_PORT}/api/v1/health" 2>/dev/null || true)"
  [ -n "$body" ] || return 1
  printf '%s' "$body" | node -e '
const fs = require("fs");
const expected = process.argv[1];
let payload;
try { payload = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
const data = payload && payload.data ? payload.data : {};
// status 与 build 都要对：只比 build 时，数据库挂掉的实例也会被判成就绪。
process.exit(data.status === "ok" && data.build === expected ? 0 : 1);
' "$expected"
}

probe_web() {
  local expected="$1" body
  body="$(curl -fsS -m 10 "http://127.0.0.1:${WEB_PORT}/version.json" 2>/dev/null || true)"
  [ -n "$body" ] || return 1
  printf '%s' "$body" | node -e '
const fs = require("fs");
const expected = process.argv[1];
let payload;
try { payload = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
process.exit(payload && payload.sha === expected ? 0 : 1);
' "$expected"
}

probe_service() {
  case "$1" in
    api) probe_api "$2" ;;
    web) probe_web "$2" ;;
    *) return 1 ;;
  esac
}

ready_timeout_of() {
  case "$1" in
    api) printf '%s' "$READY_TIMEOUT_API" ;;
    web) printf '%s' "$READY_TIMEOUT_WEB" ;;
    *) printf '%s' "60" ;;
  esac
}

# 轮询直到探针通过或超时。返回 0 = 就绪，1 = 超时。
# 每一轮都写一行日志：事后只看得到一个「失败」时，无法区分是根本没起来还是起来晚了。
wait_ready() {
  local svc="$1" expected="$2" timeout deadline attempt=0
  timeout="$(ready_timeout_of "$svc")"
  deadline=$(( $(date -u '+%s') + timeout ))
  while :; do
    attempt=$(( attempt + 1 ))
    if probe_service "$svc" "$expected"; then
      log "就绪：$svc build=$expected（第 ${attempt} 次探测）"
      return 0
    fi
    if [ "$(date -u '+%s')" -ge "$deadline" ]; then
      log "未就绪：$svc 期望 build=$expected，已探测 ${attempt} 次 / ${timeout}s"
      return 1
    fi
    sleep "$READY_INTERVAL"
  done
}

# 切换前探敏感路径：任何一个返回 200 就不上线；全部探不到说明探针本身失效，同样不上线。
SENSITIVE_PROBE_PATHS="/api/.env /api/.git/config /api/mcp /api/datasources /api/postman.json /api/v1/targets /api/v1/status/flags /api/requestlogs /api/frontend/settings /api/v1/status/config /api/v1/canal/config/1/1 /api/v1/version"

probe_sensitive_paths() {
  local path code seen=0 leaked=0
  for path in $SENSITIVE_PROBE_PATHS; do
    code="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${API_PORT}${path}" 2>/dev/null || true)"
    case "$code" in
      200) log "敏感路径可访问：$path 返回 200"; leaked=1; seen=$((seen + 1)) ;;
      [1-5][0-9][0-9]) seen=$((seen + 1)) ;;
      *) log "敏感路径未探测到：$path" ;;
    esac
  done
  [ "$seen" -gt 0 ] || { log "敏感路径全部未探测到，探针失效"; return 1; }
  [ "$leaked" = 0 ] || return 1
  return 0
}

# 边缘探针只用于 dil-status 的人工核验，不参与切换判定：
# nginx 已经把 /api 与 / 转发到同两个端口，切换期拿它当门禁只会让一次
# nginx 抖动变成一次「部署失败并回滚」。
probe_edge() {
  local code
  code="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1/login" 2>/dev/null || true)"
  [ "$code" = "200" ] || return 1
  code="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1/api/v1/health" 2>/dev/null || true)"
  [ "$code" = "200" ] || return 1
  return 0
}