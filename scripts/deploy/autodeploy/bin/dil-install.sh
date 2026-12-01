#!/usr/bin/env bash
# 安装/升级部署引擎。默认 --observe（只准备，不动线上进程）；--cutover 才切到新布局。
#
# 为什么要做成「幂等 + 两种模式」：这套东西第一次上线时线上仍是 /opt/dilee/app 的旧布局，
# 一步到位的自动切换意味着「装错一次就把生产弄坏」。--observe 先把镜像、密钥、引擎、
# 定时器全部准备好但不碰 PM2，人工用它跑若干轮确认规划正确，再用 --cutover 切一次。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_SRC="$(dirname "$HERE")"

MODE_INSTALL="observe"
WITH_SYSTEMD=1
ENGINE_ONLY=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --observe) MODE_INSTALL="observe"; shift ;;
    --cutover) MODE_INSTALL="cutover"; shift ;;
    --no-systemd) WITH_SYSTEMD=0; shift ;;
    --engine-only) ENGINE_ONLY=1; shift ;;
    -h|--help)
      cat <<'USAGE'
用法：dil-install.sh [--observe|--cutover] [--no-systemd] [--engine-only]
  --observe      （默认）建目录/镜像/密钥/引擎/systemd，不动 PM2，MODE=observe
  --cutover      额外：用现有 /opt/dilee/app 生成基线 release、建 current 软链、
                 按新布局重启两个服务并核验，成功后 MODE=auto；失败回退旧布局
  --no-systemd   不安装定时器
  --engine-only  只更新 engine/ 与两个 shim（改脚本后热更新用）
USAGE
      exit 0
      ;;
    *) printf '未知参数：%s\n' "$1" >&2; exit 2 ;;
  esac
done

DILEE_ROOT="${DILEE_ROOT:-/opt/dilee}"
DIL_ROOT="$DILEE_ROOT"
DIL_ENGINE="$DIL_ROOT/deploy/engine"
DIL_BIN="$DIL_ROOT/deploy/bin"
DIL_MIRROR="$DIL_ROOT/deploy/mirror.git"
DIL_CONFIG_DIR="$DIL_ROOT/config"
DIL_STATE_DIR="$DIL_ROOT/state"
DIL_LOG_DIR="$DIL_ROOT/logs"
DIL_WORK="$DIL_ROOT/deploy/work"
RELEASES_DIR="$DIL_ROOT/releases"
CURRENT_DIR="$DIL_ROOT/current"
DIL_ARTIFACTS="$DIL_ROOT/artifacts/attachments"
LEGACY_APP="$DIL_ROOT/app"
PRODUCTION_ENV="$DIL_CONFIG_DIR/production.env"
ENGINE_CONF="$DIL_CONFIG_DIR/engine.conf"
IMPACT_MAP="$ENGINE_SRC/impact-map.json"
STATE_FILE="$DIL_STATE_DIR/deploy-state.json"
export DIL_ROOT DIL_ENGINE DIL_MIRROR RELEASES_DIR CURRENT_DIR

dil_log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
dil_fail() { printf '[%s] FAIL: %s\n' "$(date '+%F %T')" "$*" >&2; exit 1; }

# 引入公共库：cutover 阶段要用 impact_field / pm2_name_of / log（verify.sh 的 wait_ready
# 内部就调 log），而这些只有公共库里有。放在这里是因为下面的目录变量必须先定好，
# 公共库要靠它们算路径。
# shellcheck disable=SC1091
. "$ENGINE_SRC/lib/common.sh"

# ---------------------------------------------------------------- 目录
prepare_dirs() {
  mkdir -p "$DIL_ENGINE" "$DIL_BIN" "$DIL_CONFIG_DIR" "$DIL_STATE_DIR" "$DIL_LOG_DIR" \
    "$DIL_WORK" "$RELEASES_DIR" "$CURRENT_DIR" "$DIL_ARTIFACTS"
  chmod 700 "$DIL_STATE_DIR"
  chmod 755 "$RELEASES_DIR" "$CURRENT_DIR"
  dil_log "目录就绪：$DIL_ROOT"
}

# ---------------------------------------------------------------- 引擎自身
install_engine() {
  local src="$ENGINE_SRC/"
  # 用 rsync -a --delete 而不是 cp -a：被重命名/删掉的 lib 必须真的从服务器消失，
  # 否则磁盘上留着一个上一版的文件被别的脚本 source 到，行为会与仓库不一致。
  rsync -a --delete \
    --exclude '.git' --exclude 'node_modules' --exclude '*.tmp' \
    "$src" "$DIL_ENGINE/" || dil_fail "复制引擎失败"
  find "$DIL_ENGINE" -name '*.sh' -exec chmod 755 {} +
  dil_log "引擎已更新：$DIL_ENGINE"
}

write_shims() {
  cat >"$DIL_BIN/dilee-autodeploy" <<SHIM
#!/usr/bin/env bash
# 稳定入口（由 dil-install.sh 生成，不要手改）：systemd 的 ExecStart 指向这里，
# 而不是 engine/bin 里的具体文件 —— 引擎重命名内部脚本时不必改 systemd。
set -euo pipefail
exec bash "$DIL_ENGINE/bin/dil-poll.sh" "\$@"
SHIM
  chmod 755 "$DIL_BIN/dilee-autodeploy"

  cat >"$DIL_BIN/dilee-deployctl" <<SHIM
#!/usr/bin/env bash
# 运维总入口（由 dil-install.sh 生成）：status / deploy / rollback / poll 四个子命令。
set -euo pipefail
ENGINE="${DIL_ENGINE:-/opt/dilee/deploy/engine}"
cmd="\${1:-status}"
[ "\$#" -gt 0 ] && shift
case "\$cmd" in
  status)   exec bash "\$ENGINE/bin/dil-status.sh" "\$@" ;;
  deploy)   exec bash "\$ENGINE/bin/dil-deploy-now.sh" "\$@" ;;
  rollback) exec bash "\$ENGINE/bin/dil-rollback.sh" "\$@" ;;
  poll)     exec bash "\$ENGINE/bin/dil-poll.sh" "\$@" ;;
  install)  exec bash "\$ENGINE/bin/dil-install.sh" "\$@" ;;
  *)
    printf '用法：dilee-deployctl <status|deploy|rollback|poll|install> [...]\n' >&2
    exit 2
    ;;
esac
SHIM
  chmod 755 "$DIL_BIN/dilee-deployctl"
  dil_log "shim 已写入：$DIL_BIN/{dilee-autodeploy,dilee-deployctl}"
}

# ---------------------------------------------------------------- 裸镜像
install_mirror() {
  local url
  url="$(node -e 'const fs=require("fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).repository)' "$IMPACT_MAP")"
  [ -n "$url" ] || dil_fail "impact-map.json 里没有 repository"
  if [ -d "$DIL_MIRROR" ]; then
    # 已存在时只对齐 remote + 拉一次：重装不能把镜像删了重建（离线时那等于自断后路）。
    git --git-dir="$DIL_MIRROR" remote set-url origin "git@github.com:${url}.git"
    dil_log "镜像已存在，仅更新 remote"
  else
    git clone --bare --filter=blob:none "git@github.com:${url}.git" "$DIL_MIRROR" ||
      dil_fail "clone 裸镜像失败（确认 ubuntu 用户的 deploy key 可用）"
    dil_log "裸镜像已创建：$DIL_MIRROR"
  fi
  git --git-dir="$DIL_MIRROR" config remote.origin.tagOpt --no-tags
  git --git-dir="$DIL_MIRROR" fetch --prune --quiet origin "+refs/heads/main:refs/heads/main" ||
    dil_fail "fetch main 失败"
  dil_log "main = $(git --git-dir="$DIL_MIRROR" rev-parse refs/heads/main)"
}

# ---------------------------------------------------------------- 生产环境变量
# 只播种一次：这是密钥的唯一真源，重装时覆盖它等于把线上正在用的密钥换掉，
# 而那一刻之后的每次重启都可能起不来（且 .env 与 production.env 会分叉）。
seed_production_env() {
  if [ -f "$PRODUCTION_ENV" ]; then
    dil_log "已存在 $PRODUCTION_ENV，保持不动"
    return 0
  fi
  [ -f "$LEGACY_APP/.env" ] || dil_fail "缺少 $LEGACY_APP/.env，无法播种生产环境变量"
  install -m 600 "$LEGACY_APP/.env" "$PRODUCTION_ENV" || dil_fail "播种 production.env 失败"
  chmod 600 "$PRODUCTION_ENV"
  # 只打印键名，永不打印值：日志要能进工单，值不能进工单。
  dil_log "已播种 $PRODUCTION_ENV（600）。包含的键：$(sed -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' -e 's/=.*//' "$PRODUCTION_ENV" | tr '\n' ' ')"
}

# ---------------------------------------------------------------- engine.conf
write_engine_conf() {
  if [ -f "$ENGINE_CONF" ]; then
    # 已存在就只补缺失项：重装引擎不能把运维已经调到 auto 的线上开关按回 observe。
    local key
    for key in MODE KEEP_RELEASES RETRY_MINUTES MIN_FREE_GB; do
      grep -q "^${key}=" "$ENGINE_CONF" || printf '%s\n' "$(conf_default "$key")" >>"$ENGINE_CONF"
    done
    dil_log "engine.conf 已存在，补齐缺失项（当前 MODE=$(sed -n 's/^MODE=//p' "$ENGINE_CONF" | head -1)）"
    return 0
  fi
  {
    printf '# 自动部署引擎配置（dil-install.sh 生成；手工改完不必重装）\n'
    printf 'MODE=observe\n'
    printf 'KEEP_RELEASES=3\n'
    printf 'RETRY_MINUTES=30\n'
    printf 'MIN_FREE_GB=6\n'
  } >"$ENGINE_CONF"
  chmod 644 "$ENGINE_CONF"
  dil_log "engine.conf 已写入（MODE=observe）"
}

conf_default() {
  case "$1" in
    MODE) printf 'MODE=observe' ;;
    KEEP_RELEASES) printf 'KEEP_RELEASES=3' ;;
    RETRY_MINUTES) printf 'RETRY_MINUTES=30' ;;
    MIN_FREE_GB) printf 'MIN_FREE_GB=6' ;;
    *) printf '%s=' "$1" ;;
  esac
}

set_mode() {
  local mode="$1"
  if grep -q '^MODE=' "$ENGINE_CONF"; then
    sed -i "s/^MODE=.*/MODE=${mode}/" "$ENGINE_CONF"
  else
    printf 'MODE=%s\n' "$mode" >>"$ENGINE_CONF"
  fi
  dil_log "engine.conf MODE=${mode}"
}

# ---------------------------------------------------------------- 初始状态
seed_state() {
  local app_version
  if [ -f "$STATE_FILE" ]; then
    dil_log "已存在 $STATE_FILE，保持不动"
    return 0
  fi
  app_version="$(test -f "$LEGACY_APP/RELEASE_VERSION" && tr -d '\r\n' <"$LEGACY_APP/RELEASE_VERSION" || true)"
  if [ -z "$app_version" ]; then
    dil_log "WARN: 没有 $LEGACY_APP/RELEASE_VERSION，初始状态留空"
    DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set 'mode="observe"'
    return 0
  fi
  # 用线上版本播种：这样第一轮只处理「线上之后」的提交，不会一上线就重发全量。
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "last_deployed=$app_version"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "last_processed=$app_version"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "services.api.release=$app_version"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "services.web.release=$app_version"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "last_success_at=\"$(date -u '+%Y-%m-%dT%H:%M:%SZ')\""
  dil_log "初始状态已播种：last_deployed=$app_version"
}

# ---------------------------------------------------------------- systemd
install_systemd() {
  command -v systemctl >/dev/null 2>&1 || { dil_log "WARN: 没有 systemctl，跳过 systemd"; return 0; }
  sudo -n install -m 0644 "$ENGINE_SRC/systemd/dilee-autodeploy.service" /etc/systemd/system/dilee-autodeploy.service ||
    dil_fail "安装 service 失败（需要 sudo -n 免密）"
  sudo -n install -m 0644 "$ENGINE_SRC/systemd/dilee-autodeploy.timer" /etc/systemd/system/dilee-autodeploy.timer ||
    dil_fail "安装 timer 失败"
  sudo -n systemctl daemon-reload || dil_fail "daemon-reload 失败"
  # enable --now 幂等：已启用/已在运行时不会报错。
  sudo -n systemctl enable --now dilee-autodeploy.timer || dil_fail "启用 timer 失败"
  dil_log "systemd 已安装并启用：dilee-autodeploy.timer"
}

# ---------------------------------------------------------------- cutover 基线
baseline_release() {
  local sha="$1" target="$RELEASES_DIR/$sha"
  # 日志一律走 stderr：函数用 stdout 回传路径。
  # 观察轮次可能留下同一 sha 的半成品。基线必须来自正在跑的那份代码，所以没被引用的
  # 同名目录先改名挪开（留给常规清理），再从现网重做。
  if [ -d "$target" ]; then
    if [ "$(readlink "$CURRENT_DIR/api" 2>/dev/null || true)" = "$target" ] ||
      [ "$(readlink "$CURRENT_DIR/web" 2>/dev/null || true)" = "$target" ]; then
      dil_log "同名 release 正在被 current 引用，拒绝覆盖：$target" >&2
      return 1
    fi
    dil_log "挪开未被引用的同名 release：$target.stale" >&2
    mv -T "$target" "$target.stale-$(date +%s)" || return 1
  fi
  mkdir -p "$target"
  # 硬链优先：2.7G 的现网目录真复制要几十秒并把盘吃掉一半；
  # 旧布局从此只读（引擎在 auto 模式下不改 app/），所以硬链共享 inode 是安全的。
  cp -al "$LEGACY_APP/." "$target/" 2>/dev/null || {
    dil_log "硬链失败（可能跨文件系统），退回真复制" >&2
    cp -a "$LEGACY_APP/." "$target/" || { dil_log "复制基线失败" >&2; return 1; }
  }
  printf '%s' "$sha" >"$target/RELEASE_VERSION"
  # .env 必须换成指向共享密钥文件的软链，否则每个 release 都会带一份密钥副本。
  rm -f "$target/.env"
  ln -sfn "$PRODUCTION_ENV" "$target/.env"
  # web 的就绪探针靠这个文件；旧布局里没有它，cutover 时补上。
  mkdir -p "$target/apps/web/.next/standalone/apps/web/public"
  printf '{"sha":"%s"}' "$sha" >"$target/apps/web/.next/standalone/apps/web/public/version.json"
  printf 'api web\n' >"$target/.dil-complete"
  dil_log "基线 release 就绪：$target（$(du -sh "$target" 2>/dev/null | cut -f1)）" >&2
  printf '%s' "$target"
}

# 旧布局重启：不传 DIL_CURRENT，让 app/ 里那份旧 ecosystem 按 cwd=__dirname 起进程。
restart_legacy() {
  local svc="$1" name
  name="$2"
  ( cd "$LEGACY_APP" && env -u DIL_CURRENT pm2 delete "$name" >/dev/null 2>&1 || true )
  ( cd "$LEGACY_APP" && env -u DIL_CURRENT pm2 start ecosystem.config.cjs --only "$name" ) ||
    dil_fail "回退旧布局：启动 $name 失败"
}

revert_to_legacy() {
  dil_log "回退到旧布局：$LEGACY_APP"
  # current 软链留着只会让 status 显示「已切换」，而进程其实跑在旧目录上 —— 直接摘掉更不容易误判。
  rm -f "$CURRENT_DIR/api" "$CURRENT_DIR/web"
  local svc name
  for svc in api web; do
    name="$(node -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(m.services[process.argv[2]].pm2)' "$IMPACT_MAP" "$svc")"
    restart_legacy "$svc" "$name"
  done
  pm2 save >/dev/null 2>&1 || true
  set_mode observe
  dil_log "已回退旧布局，$LEGACY_APP 原样保留（未删除、未改名）"
}

do_cutover() {
  local sha target svc name
  [ -f "$PRODUCTION_ENV" ] || dil_fail "先跑 --observe 播种 $PRODUCTION_ENV"
  [ -d "$LEGACY_APP" ] || dil_fail "没有旧布局 $LEGACY_APP，无法生成基线 release"
  sha="$(tr -d '\r\n' <"$LEGACY_APP/RELEASE_VERSION" 2>/dev/null || true)"
  [ -n "$sha" ] || dil_fail "$LEGACY_APP/RELEASE_VERSION 为空，无法确定基线版本"

  # 与轮询/手工部署互斥：切布局期间不能有另一轮在换软链。
  exec 200>"$DIL_STATE_DIR/deploy.lock"
  flock -w 1800 200 || dil_fail "等不到部署锁，稍后再试"

  # 硬前置：线上那份 ecosystem.config.cjs 必须已经支持 DIL_CURRENT。
  #
  # 为什么卡在这里而不是「顺手替它写一份」（2026-11-30 实测发现）：基线 release 是从
  # $LEGACY_APP 硬链出来的，它带着**线上当时那一版** ecosystem。若那版还是旧的
  # （cwd: __dirname），`pm2 start <release>/ecosystem.config.cjs` 会把 cwd 落成
  # releases/<sha>，而不是 current/<svc> —— 于是软链形同虚设、assert_pm2_on_current 后续必拒，
  # 而 cutover 那一刻两边日志都像成功（这正是「半切状态」的由来）。
  # 不加副本而是加断言：让 install 自带一份 ecosystem 会与仓库里的那份形成两个定义，
  # 漂移是必然的。正确顺序是「先把新代码人工部署上线（线上 app 里就带新版 ecosystem），
  # 再执行 --cutover」。
  grep -q 'DIL_CURRENT' "$LEGACY_APP/ecosystem.config.cjs" 2>/dev/null ||
    dil_fail "$LEGACY_APP/ecosystem.config.cjs 还不支持 DIL_CURRENT。先按老流程把本仓库这次的改动部署上线（线上 app 里会带上新版 ecosystem），再跑 --cutover。否则切换后 cwd 不会跟着软链走。"
  # 提醒：本机布局里 .env 是密文真源，附件目录要挪到跨 release 的位置。
  if [ -d "$LEGACY_APP/var/attachments" ] && [ -z "$(ls -A "$DIL_ARTIFACTS" 2>/dev/null)" ]; then
    cp -a "$LEGACY_APP/var/attachments/." "$DIL_ARTIFACTS/" 2>/dev/null || dil_log "WARN: 附件迁移失败，可手工 cp"
    dil_log "已把现有附件复制到 $DIL_ARTIFACTS"
  fi

  target="$(baseline_release "$sha")" || dil_fail "生成基线 release 失败"

  # shellcheck disable=SC1091
  . "$DIL_ENGINE/lib/switch.sh"
  # shellcheck disable=SC1091
  . "$DIL_ENGINE/lib/verify.sh"

  export DIL_CURRENT="$CURRENT_DIR"
  if ! link_current api "$target" || ! link_current web "$target"; then
    revert_to_legacy
    dil_fail "建立 current 软链失败，已回退旧布局"
  fi
  dil_log "current/{api,web} → $target"

  for svc in api web; do
    name="$(node -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(m.services[process.argv[2]].pm2)' "$IMPACT_MAP" "$svc")"
    if ! restart_service "$svc" "$target"; then
      revert_to_legacy
      dil_fail "按新布局重启 $name 失败，已回退旧布局"
    fi
    dil_log "$name 已按新布局重启（cwd=$(pm2_cwd "$name")）"
  done
  pm2 save >/dev/null 2>&1 || true

  for svc in api web; do
    if ! wait_ready "$svc" "$sha"; then
      revert_to_legacy
      dil_fail "cutover 后 $svc 就绪检查失败，已回退旧布局"
    fi
  done

  # 状态：两个服务的 release 都更新到基线版本，previous 留空（没有更早的 release 可回）。
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "services.api.release=$sha"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "services.web.release=$sha"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "last_deployed=$sha"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "last_success_at=\"$(date -u '+%Y-%m-%dT%H:%M:%SZ')\""
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set 'pending_transaction=null'
  # observe 期间 last_processed 可能已经越过线上版本：拉回基线，之后的提交才不会被漏掉。
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set "last_processed=$sha"
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" set 'previous={"api":null,"web":null}'
  DIL_STATE="$STATE_FILE" node "$DIL_ENGINE/lib/state.mjs" clear-failure
  set_mode auto
  dil_log "Cutover 完成：新布局生效，MODE=auto。旧目录 $LEGACY_APP 原样保留作为回滚证据。"
}

# ---------------------------------------------------------------- main
prepare_dirs
install_engine
write_shims
if [ "$ENGINE_ONLY" = 1 ]; then
  dil_log "engine-only 完成（未动镜像/密钥/systemd）"
  exit 0
fi
install_mirror
seed_production_env
write_engine_conf
seed_state
if [ "$MODE_INSTALL" = "cutover" ]; then
  do_cutover
fi
if [ "$WITH_SYSTEMD" = 1 ]; then
  install_systemd
else
  dil_log "按 --no-systemd 跳过 systemd 安装"
fi
dil_log "安装完成。下一步：dilee-deployctl status；观察模式先跑 dil-poll.sh 若干轮再 --cutover"