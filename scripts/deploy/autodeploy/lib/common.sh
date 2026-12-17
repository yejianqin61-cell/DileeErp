#!/usr/bin/env bash
# 自动部署引擎的公共底座：根路径、日志、状态读写、影响映射取值、磁盘闸门。
#
# 为什么日志同时写 stdout 与按天文件：systemd 只留 journal，按天 grep 很难受；
# 反过来只写文件时 `systemctl status` 看不到上一轮的结论，排查第一步就断了。
# 为什么状态读写一律走 node lib/state.mjs：原子替换与嵌套路径只有一处实现，
# bash 里再拼一份 JSON 就等于多养一个「写坏状态文件」的故障源。
set -euo pipefail

DIL_ROOT="${DILEE_ROOT:-/opt/dilee}"
DIL_ENGINE="${DIL_ENGINE:-$DIL_ROOT/deploy/engine}"
DIL_MIRROR="${DIL_MIRROR:-$DIL_ROOT/deploy/mirror.git}"
DIL_CONFIG_DIR="$DIL_ROOT/config"
DIL_STATE_DIR="$DIL_ROOT/state"
DIL_LOG_DIR="$DIL_ROOT/logs"
RELEASES_DIR="$DIL_ROOT/releases"
CURRENT_DIR="$DIL_ROOT/current"
DIL_ARTIFACTS="${DIL_ARTIFACTS:-$DIL_ROOT/artifacts/attachments}"
DIL_WORK="${DIL_WORK:-$DIL_ROOT/deploy/work}"

STATE_FILE="${DIL_STATE:-$DIL_STATE_DIR/deploy-state.json}"
# 必须 export：state.mjs 只认环境变量 DIL_STATE，它不知道 bash 这边的 STATE_FILE。
# 少了这行，DILEE_ROOT 被覆盖时（测试、演练、临时根目录）状态仍会写到默认的
# /opt/dilee/state/deploy-state.json —— 即「在假根目录里跑一轮，却写脏了生产状态」。
export DIL_STATE="$STATE_FILE"
LOCK_FILE="$DIL_STATE_DIR/deploy.lock"
ENGINE_CONF="$DIL_CONFIG_DIR/engine.conf"
PRODUCTION_ENV="$DIL_CONFIG_DIR/production.env"
IMPACT_MAP="$DIL_ENGINE/impact-map.json"

API_PORT="${API_PORT:-3001}"
WEB_PORT="${WEB_PORT:-3000}"
PG_CONTAINER="${PG_CONTAINER:-app-postgres-1}"
PM2_BIN="${PM2_BIN:-pm2}"

MIN_FREE_GB="${MIN_FREE_GB:-6}"
KEEP_RELEASES="${KEEP_RELEASES:-3}"
RETRY_MINUTES="${RETRY_MINUTES:-30}"
MODE="${MODE:-observe}"

DIL_LOG_FILE=""

dil_init_log() {
  mkdir -p "$DIL_LOG_DIR"
  DIL_LOG_FILE="$DIL_LOG_DIR/autodeploy-$(date '+%F').log"
}

# 为什么末尾显式 `return 0`：函数体最后一条命令若是 `[ ... ] && ...`，
# 判断为假时函数返回 1，在 `set -e` 的调用方里会变成「写日志把脚本写死」。
log() {
  local line
  line="$(date '+%F %T')	$*"
  printf '%s\n' "$line"
  if [ -n "$DIL_LOG_FILE" ]; then printf '%s\n' "$line" >>"$DIL_LOG_FILE"; fi
  return 0
}

warn() {
  log "WARN: $*"
  return 0
}

die() {
  local code="$1"
  shift
  log "FAIL[$code]: $*"
  exit "$code"
}

# engine.conf 用逐行 KEY=VALUE 解析而不是 `source`：这个文件允许运维手改，
# `source` 等于把「谁能写这个文件」升级成「谁能以部署引擎身份执行任意命令」。
load_engine_conf() {
  [ -f "$ENGINE_CONF" ] || return 0
  local key value line_raw conf_dil_token="" conf_gh_token=""
  local env_dil_token="${DIL_GITHUB_TOKEN:-}"
  while IFS= read -r line_raw; do
    line_raw="${line_raw%%#*}"
    case "$line_raw" in
      *=*) ;;
      *) continue ;;
    esac
    key="$(printf '%s' "${line_raw%%=*}" | tr -d '[:space:]')"
    value="$(printf '%s' "${line_raw#*=}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//')"
    case "$key" in
      MODE) MODE="$value" ;;
      KEEP_RELEASES) KEEP_RELEASES="$value" ;;
      RETRY_MINUTES) RETRY_MINUTES="$value" ;;
      MIN_FREE_GB) MIN_FREE_GB="$value" ;;
      DIL_GITHUB_TOKEN)
        [ -n "$value" ] && conf_dil_token="$value"
        ;;
      GITHUB_TOKEN)
        [ -n "$value" ] && conf_gh_token="$value"
        ;;
      *) ;;
    esac
  done <"$ENGINE_CONF"
  if [ -z "$env_dil_token" ]; then
    local resolved_token="${conf_dil_token:-$conf_gh_token}"
    if [ -n "$resolved_token" ]; then
      export DIL_GITHUB_TOKEN="$resolved_token"
    fi
  fi
  return 0
}

state_show() { node "$DIL_ENGINE/lib/state.mjs" show; }
state_get() { node "$DIL_ENGINE/lib/state.mjs" get "$1"; }
# 写状态失败必须立刻中止：状态是「这一轮做到哪里」的唯一记录，
# 写不进去还继续往下走，会让下一轮从错误的起点重放（最坏情况是重复切换 + 重复迁移）。
state_set() { node "$DIL_ENGINE/lib/state.mjs" set "${1}=${2}" || die 3 "写状态失败（$1）"; }
state_clear_failure() { node "$DIL_ENGINE/lib/state.mjs" clear-failure || die 3 "清失败记录失败"; }

# 从 stdin 的 JSON 里取点分路径；不存在输出空串。用 node 而不是 sed/grep：
# 状态与探针返回都是 JSON，正则抠字段在值里出现引号/换行时会静默出错。
json_get() {
  node -e '
const fs = require("fs");
let data;
try { data = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.stdout.write(""); process.exit(0); }
let cur = data;
for (const key of process.argv[1].split(".")) {
  if (cur === null || typeof cur !== "object") { cur = undefined; break; }
  cur = cur[key];
}
if (cur === undefined || cur === null) process.stdout.write("");
else if (typeof cur === "object") process.stdout.write(JSON.stringify(cur));
else process.stdout.write(String(cur));
' "$1"
}

# 影响映射里取一个点分字段（服务名 → PM2 进程名、探针地址等）。
impact_field() {
  node -e '
const fs = require("fs");
const map = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
let cur = map;
for (const key of process.argv[2].split(".")) {
  if (cur === null || typeof cur !== "object") { cur = undefined; break; }
  cur = cur[key];
}
if (cur === undefined || cur === null) process.stdout.write("");
else if (typeof cur === "object") process.stdout.write(JSON.stringify(cur));
else process.stdout.write(String(cur));
' "$IMPACT_MAP" "$1"
}

# 只允许重启「映射里声明过的服务」对应的 PM2 进程。
# 用「必须在映射里」而不是「不是某个黑名单成员」：新机器上多出来的进程
# 不该因为漏进黑名单就被部署引擎碰一下。
pm2_name_of() {
  local svc="$1" name
  name="$(impact_field "services.$svc.pm2")"
  [ -n "$name" ] || die 3 "影响映射里没有服务 $svc 的 PM2 进程名"
  printf '%s' "$name"
}

# 只用 release 里的本地 prisma CLI，绝不用 `npx prisma`：
# node_modules 缺失时 npx 会去 npm 现场装一个「当前最新版」（实测拉到 prisma@8 后直接报
# CLI.V7_COMMAND），那等于在生产机上执行来路不明的代码，而错误信息还指向别处。
prisma_cli() {
  local dir="$1" bin
  bin="$dir/node_modules/.bin/prisma"
  if [ ! -x "$bin" ]; then
    printf '%s\n' "release 里没有本地 prisma CLI：$bin" >&2
    return 1
  fi
  printf '%s' "$bin"
}

require_free_disk() {
  local available_gb
  available_gb="$(df -BG --output=avail "$DIL_ROOT" 2>/dev/null | tail -1 | tr -dc '0-9')"
  if [ -z "$available_gb" ]; then
    warn "读不到 $DIL_ROOT 的剩余空间，跳过磁盘闸门"
    return 0
  fi
  log "剩余空间 ${available_gb}G（要求 >= ${MIN_FREE_GB}G）"
  # 构建峰值在本机实测约 2.7G/次；宁可在这里拒绝，也不要半路 ENOSPC 留下半成品 release。
  [ "$available_gb" -ge "$MIN_FREE_GB" ] || die 4 "剩余空间不足：${available_gb}G < ${MIN_FREE_GB}G"
  return 0
}

iso_now() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }
epoch_now() { date -u '+%s'; }

# 生产环境变量只从 config/production.env 来，一次性 `set -a` 导出到子进程。
# 绝不 `log` 这份文件的内容；调用方只允许打印键名。
load_production_env() {
  [ -f "$PRODUCTION_ENV" ] || die 3 "缺少 $PRODUCTION_ENV（先跑 dil-install.sh 播种）"
  set -a
  # shellcheck disable=SC1090
  . "$PRODUCTION_ENV"
  set +a
}

# 发布目录里的 .env 指向共享的生产环境文件，而不是复制一份：
# 复制会让「改一次密钥要改 N 个 release」，旧的副本还会在回滚时把旧密钥带回来。
link_production_env() {
  local release_dir="$1"
  ln -sfn "$PRODUCTION_ENV" "$release_dir/.env"
}

assert_dirs() {
  local dir
  for dir in "$RELEASES_DIR" "$CURRENT_DIR" "$DIL_STATE_DIR" "$DIL_LOG_DIR" "$DIL_CONFIG_DIR"; do
    mkdir -p "$dir"
  done
  return 0
}