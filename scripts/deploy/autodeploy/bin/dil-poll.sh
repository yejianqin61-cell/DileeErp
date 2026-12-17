#!/usr/bin/env bash
# 一轮完整流程：检查远端 → 选服务 → 出产物 → 迁移 → 切换 → 就绪核验 → 清理/回滚。
# 步骤编号严格对应契约 §5 的 1–17 步；改顺序前先回读那一节。
#
# 为什么库文件是分散引入的（公共库在顶部，软链与探针两个库要在各自那一步才引入）：
# 库文件名本身就带着「换软链」「核验」这两个动作的含义，全部提到顶部会让
# 「这一轮到底在第几步做了什么」在读文件时完全失真 —— 而排查入口通常就是从头往下读。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_DIR="${DIL_ENGINE:-$(dirname "$HERE")}"
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/common.sh"

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --once) : ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      printf '%s\n' "用法：dil-poll.sh [--once] [--dry-run]"
      printf '%s\n' "  --dry-run 只做取锁/读状态/取远端/连续性/选服务，不出产物不切换"
      exit 0
      ;;
    *) printf '未知参数：%s\n' "$arg" >&2; exit 2 ;;
  esac
done

dil_init_log
assert_dirs
load_engine_conf
# 环境变量优先于 engine.conf：手工试跑时不必改动线上配置（observe/auto 是生产开关）。
MODE="${DIL_MODE:-$MODE}"

mirror_git() { git --git-dir="$DIL_MIRROR" "$@"; }

service_selected() {
  case " $SELECTED " in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}

# 手工部署历史 sha 时绝不能推进 last_processed：否则下一轮会以为「已处理到那个老提交」，
# 从而静默漏掉主线上的新提交 —— 这是这套引擎里最不容易被发现的一类错误。
advance_last_processed() {
  # 按服务收窄过的轮次只处理了一部分变更，推进会让另一个服务的改动永远不部署。
  if [ -n "${ONLY_SERVICES:-}" ]; then
    log "按服务收窄的轮次，不推进 last_processed"
    return 0
  fi
  if [ "$ADVANCE_LAST_PROCESSED" = 1 ]; then
    state_set last_processed "$1"
  else
    log "手工目标不是主线头，不推进 last_processed"
  fi
  return 0
}

# 只清 releases/ 下既不是 current、也不是 previous 的目录，并在候选里保留最近 N 个。
# 为什么不能直接按时间删旧目录：回滚目标（previous）往往就是较旧的那一代，
# 按时间删会先把「唯一能回滚到的版本」删掉，于是回滚动作本身变成事故。
# $1 = 本轮刚产出、必须保住的那一代。
cleanup_releases() {
  local protect="$1" current_api current_web prev_api prev_web path name kept=0
  current_api="$(readlink "$CURRENT_DIR/api" 2>/dev/null || true)"
  current_web="$(readlink "$CURRENT_DIR/web" 2>/dev/null || true)"
  prev_api="$(state_get previous.api)"
  prev_web="$(state_get previous.web)"
  # 状态里存的是 JSON null 时 get 会原样打印 "null"；当成「没有回滚目标」处理，
  # 否则会拼出 $RELEASES_DIR/null 这种看着像路径的假目标。
  if [ "$prev_api" = "null" ]; then prev_api=""; fi
  if [ "$prev_web" = "null" ]; then prev_web=""; fi
  if [ -n "$prev_api" ]; then prev_api="$RELEASES_DIR/$prev_api"; fi
  if [ -n "$prev_web" ]; then prev_web="$RELEASES_DIR/$prev_web"; fi

  while IFS= read -r path; do
    if [ -z "$path" ]; then continue; fi
    name="$(basename "$path")"
    # 四个豁免：两个 current 目标、两个 previous 目标（回滚目标被删就没法回滚了），
    # 外加本轮刚产出的那一代。写成 if 而不是 `[ ... ] && continue`：
    # 后者在 set -e 下依赖「&& 列表里非末位命令失败不退出」这条细则，读的人得反复确认。
    if [ "$path" = "$current_api" ] || [ "$path" = "$current_web" ] ||
       [ "$path" = "$prev_api" ] || [ "$path" = "$prev_web" ] ||
       [ "$path" = "$protect" ]; then
      continue
    fi
    # 候选按修改时间从新到旧：先到的最近 N 个留下，其余删除。
    kept=$((kept + 1))
    if [ "$kept" -le "$KEEP_RELEASES" ]; then
      log "保留 release：$name"
      continue
    fi
    log "清理 release：$name"
    rm -rf "$RELEASES_DIR/$name"
  done < <(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' 2>/dev/null | sort -rn | awk '{print $2}')
  return 0
}

# 构建/门禁/迁移失败都要记退避：否则定时器每 5 分钟把同一个坏提交重烧一遍。
record_failure() {
  state_set failed_commit "$OBSERVED"
  state_set retry_after "$(date -u -d "+${RETRY_MINUTES} minutes" '+%Y-%m-%dT%H:%M:%SZ')"
  state_set last_error "$1（sha=$OBSERVED）"
  state_set pending_transaction "null"
}

fail_round() {
  local code="$1" reason="$2"
  record_failure "$reason"
  die "$code" "$reason（sha=$OBSERVED）"
}

# ---------------------------------------------------------------- 1 取锁
# flock -n：上一轮还在跑时这一轮立刻放弃，而不是排队 —— 定时器每分钟一次，
# 排队会让「构建慢」滚成「一堆等待的轮次在某个时刻同时醒来」。
exec 200>"$LOCK_FILE"
# 定时轮次拿不到锁立刻放弃；手工/机器人触发可用 DIL_LOCK_WAIT 排队等上一轮结束。
if ! flock -w "${DIL_LOCK_WAIT:-0}" 200; then
  log "busy：上一轮还没结束（$LOCK_FILE 被占用），本轮跳过"
  exit 2
fi

# ---------------------------------------------------------------- 2 读状态
STATE_JSON="$(state_show)"
LAST_PROCESSED="$(printf '%s' "$STATE_JSON" | json_get last_processed)"
LAST_DEPLOYED="$(printf '%s' "$STATE_JSON" | json_get last_deployed)"
FAILED_COMMIT="$(printf '%s' "$STATE_JSON" | json_get failed_commit)"
RETRY_AFTER="$(printf '%s' "$STATE_JSON" | json_get retry_after)"
PENDING_TX="$(printf '%s' "$STATE_JSON" | json_get pending_transaction)"
# 手工入口（dil-deploy-now.sh）通过这两个变量把「这一轮」收窄，定时轮询永远不带它们。
FORCE_SHA="${DIL_FORCE_SHA:-}"
ONLY_SERVICES="${DIL_ONLY_SERVICES:-}"
ADVANCE_LAST_PROCESSED=1
state_set mode "$MODE"
state_set last_checked_at "$(iso_now)"
if [ -n "$PENDING_TX" ] && [ "$PENDING_TX" != "null" ]; then
  # 进程被杀在切换中途会留下它；不自动「修复」，但要让人在日志里一眼看到。
  log "WARN: 上一轮留下未完成事务：$PENDING_TX（本轮按现状继续，结论会覆盖它）"
fi

# ---------------------------------------------------------------- 3 取远端
[ -d "$DIL_MIRROR" ] || die 3 "缺少裸镜像 $DIL_MIRROR（先跑 dil-install.sh）"
mirror_git fetch --prune --quiet origin "+refs/heads/main:refs/heads/main" ||
  die 3 "git fetch 失败（deploy key 或网络）"

# ---------------------------------------------------------------- 4 远端头
if [ -n "$FORCE_SHA" ]; then
  # 手工指定：仍要求这个提交在镜像里（fetch 已跑过），否则后面 git archive 会以难懂的方式失败。
  mirror_git cat-file -e "${FORCE_SHA}^{commit}" 2>/dev/null || die 3 "镜像里没有提交 $FORCE_SHA"
  OBSERVED="$FORCE_SHA"
else
  OBSERVED="$(mirror_git rev-parse refs/heads/main)"
  [ -n "$OBSERVED" ] || die 3 "读不到 refs/heads/main"
fi
state_set observed_commit "$OBSERVED"

# ---------------------------------------------------------------- 5 无变化
# 定时器每分钟一轮：没有新提交时不写日志（存活看状态里的 last_checked_at），否则日志全是空转。
if [ "$OBSERVED" = "$LAST_PROCESSED" ]; then
  exit 0
fi
log "mode=$MODE last_processed=${LAST_PROCESSED:-(none)} last_deployed=${LAST_DEPLOYED:-(none)}"
log "observed=$OBSERVED${FORCE_SHA:+（手工指定）}"

# ---------------------------------------------------------------- 6 失败退避
#    手工/机器人触发（带 DIL_GATE_WAIT）是有人要求现在重试，不受退避限制。
if [ "${DIL_GATE_WAIT:-0}" = 0 ] && [ -n "$FAILED_COMMIT" ] && [ "$FAILED_COMMIT" = "$OBSERVED" ] && [ -n "$RETRY_AFTER" ] && [ "$RETRY_AFTER" != "null" ]; then
  retry_epoch="$(date -u -d "$RETRY_AFTER" '+%s' 2>/dev/null || printf '0')"
  if [ "$(epoch_now)" -lt "$retry_epoch" ]; then
    log "skipped：$OBSERVED 上次失败，$RETRY_AFTER 之后才重试"
    exit 0
  fi
fi

# retry_after 为空而 failed_commit 还在 = 回滚也失败过：停住，等人处理。手工指定 sha 视为人已介入。
if [ -z "$FORCE_SHA" ] && [ "$FAILED_COMMIT" = "$OBSERVED" ] && { [ -z "$RETRY_AFTER" ] || [ "$RETRY_AFTER" = "null" ]; }; then
  log "halted：$OBSERVED 回滚失败后停止自动重试，处理完执行 state.mjs clear-failure"
  exit 0
fi

# ---------------------------------------------------------------- 7 连续性
# 手工指定的历史 sha 不参与连续性判定：它本来就不是「上一轮之后的新提交」。
if [ -z "$FORCE_SHA" ] && [ -n "$LAST_PROCESSED" ]; then
  if ! mirror_git cat-file -e "${LAST_PROCESSED}^{commit}" 2>/dev/null; then
    state_set last_error "上一轮记录的 $LAST_PROCESSED 在镜像里已不存在（主线被改写）"
    die 3 "主线被改写：last_processed=$LAST_PROCESSED 已不在镜像中，需人工确认后改状态"
  fi
  if ! mirror_git merge-base --is-ancestor "$LAST_PROCESSED" "$OBSERVED"; then
    state_set last_error "主线被改写（force push）：$LAST_PROCESSED 不是 $OBSERVED 的祖先"
    die 3 "主线被改写（force push）：拒绝在 $OBSERVED 上继续，last_processed 保持不变"
  fi
fi

# ---------------------------------------------------------------- 8 变更文件
mkdir -p "$DIL_WORK"
CHANGED_FILE="$DIL_WORK/changed-$OBSERVED.txt"
if [ -n "$LAST_PROCESSED" ]; then
  mirror_git diff --name-only "$LAST_PROCESSED" "$OBSERVED" >"$CHANGED_FILE" || die 3 "git diff 失败"
else
  # 首轮没有基线：按全量处理，宁可多建一次也不漏建。
  mirror_git ls-tree -r --name-only "$OBSERVED" >"$CHANGED_FILE" || die 3 "git ls-tree 失败"
fi
CHANGED_COUNT="$(wc -l <"$CHANGED_FILE")"
log "changed_files=$CHANGED_COUNT（基线 ${LAST_PROCESSED:-(全量)}）"

# ---------------------------------------------------------------- 9 选服务
set +e
PLAN_JSON="$(node "$ENGINE_DIR/lib/plan.mjs" --from-file "$CHANGED_FILE")"
PLAN_RC=$?
set -e
case "$PLAN_RC" in
  0) ;;
  3)
    # deny 命中：不部署、不推进 last_processed —— 否则这一代敏感文件就永远「已处理」了。
    DENIED="$(printf '%s' "$PLAN_JSON" | json_get denied)"
    state_set last_error "变更为敏感文件，已中止本轮：$DENIED"
    die 3 "deny 命中：$DENIED"
    ;;
  *) die 3 "选服务失败（退出码 $PLAN_RC）" ;;
esac

# 空输出必须当成配置/实现错误，**不能**当成「0 个服务受影响」：
# 后者会让这一轮静默通过，线上永远停在这一代，而且日志里只有一行 no-service。
if [ -z "$PLAN_JSON" ]; then
  die 3 "plan.mjs 没有输出（检查 $ENGINE_DIR/lib/plan.mjs 是否可执行、impact-map.json 是否可读）"
fi
if ! printf '%s' "$PLAN_JSON" | node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(0,"utf8"));process.exit(Array.isArray(j.services)?0:1)' 2>/dev/null; then
  die 3 "plan.mjs 输出缺少 services 数组：$PLAN_JSON"
fi

SELECTED="$(printf '%s' "$PLAN_JSON" | node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(0,"utf8"));process.stdout.write((j.services||[]).join(" "))')"
# 只打印「每个服务命中几个文件」，不打印文件名列表：首轮没有基线时按全量算，
# 把整棵树写进一行日志会产出上百 KB 的单行（实测 95KB），grep 时反而什么都看不见。
REASONS_SUMMARY="$(printf '%s' "$PLAN_JSON" | node -e '
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(0, "utf8"));
const parts = Object.entries(j.reasons || {}).map(([svc, files]) => `${svc}:${(files || []).length}`);
process.stdout.write(parts.length ? parts.join(" ") : "-");
')"
log "selected=[${SELECTED}] 命中文件数：${REASONS_SUMMARY}"

# 状态里每个服务只留前 20 条命中文件：首轮全量会把上千个路径写进 deploy-state.json
# （实测把状态文件撑到 95KB），dil-status 与人工 grep 都没法读。日志侧只打计数。
PLAN_COMPACT="$(printf '%s' "$PLAN_JSON" | node -e '
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(0, "utf8"));
const CAP = 20;
const reasons = {};
let truncated = false;
for (const [svc, files] of Object.entries(j.reasons || {})) {
  const list = files || [];
  reasons[svc] = list.slice(0, CAP);
  if (list.length > CAP) truncated = true;
}
const plan = {
  sha: process.argv[1],
  services: j.services || [],
  reasons,
  changed_files: Number(process.argv[2]),
  at: new Date().toISOString(),
};
if (truncated) plan.reasons_truncated = CAP;
process.stdout.write(JSON.stringify(plan));
' "$OBSERVED" "$CHANGED_COUNT")"

if [ -z "$SELECTED" ]; then
  # 空集（只改了文档/测试）：只推进 last_processed，绝不重启任何进程。
  advance_last_processed "$OBSERVED"
  log "no-service：本轮无服务受影响，last_processed 推进到 $OBSERVED"
  exit 0
fi

if [ -n "$ONLY_SERVICES" ]; then
  FILTERED=""
  for svc in $SELECTED; do
    case " $ONLY_SERVICES " in
      *" $svc "*) FILTERED="$FILTERED $svc" ;;
    esac
  done
  SELECTED="$(printf '%s' "$FILTERED" | sed -e 's/^[[:space:]]*//')"
  log "手工收窄：selected=[$SELECTED]（--service $ONLY_SERVICES）"
  if [ -z "$SELECTED" ]; then
    log "手工指定服务不在本轮影响范围内，不做任何切换"
    exit 0
  fi
  # 记录下来的计划必须反映「实际尝试过的集合」，否则 dil-status 会显示一条
  # 从没被执行的计划（比如 --service web 却记着 api+web），对排查是误导。
  PLAN_COMPACT="$(printf '%s' "$PLAN_COMPACT" | node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(0,"utf8"));j.services=process.argv[1].split(" ").filter(Boolean);process.stdout.write(JSON.stringify(j))' "$SELECTED")"
fi

if [ "$DRY_RUN" = 1 ]; then
  log "dry-run：选中服务=[$SELECTED]，不产出、不切换"
  exit 0
fi

# ---------------------------------------------------------------- 9b CI 门禁
# 放在构建之前：门禁没过的提交不值得花十几分钟构建。observe 不上线，所以不查。
# DIL_GATE_WAIT>0（手工/机器人触发）时原地等 CI 跑完；定时轮次不等，下一轮再问。
check_gate() {
  local waited=0 rc out interval="${DIL_GATE_INTERVAL:-60}"
  while :; do
    set +e
    out="$(node "$ENGINE_DIR/lib/gate.mjs" "$OBSERVED" 2>&1)"
    rc=$?
    set -e
    # 查询结果写进引擎日志：卡在 pending 时要能看到当时 GitHub 返回了什么。
    log "$out"
    case "$rc" in
      0) log "gate：CI 门禁通过"; return 0 ;;
      10) ;;
      11) return 11 ;;
      *) log "WARN: 门禁查询异常（退出码 $rc），按未通过处理" ;;
    esac
    if [ "$waited" -ge "${DIL_GATE_WAIT:-0}" ]; then return 10; fi
    sleep "$interval"
    waited=$(( waited + interval ))
  done
}

if [ "$MODE" = "auto" ] && [ "$DRY_RUN" != 1 ]; then
  GATE_RC=0
  check_gate || GATE_RC=$?
  if [ "$GATE_RC" = 11 ]; then
    fail_round 7 "CI 门禁未通过"
  elif [ "$GATE_RC" != 0 ]; then
    log "gate-pending：$OBSERVED 的 CI 还没有结论，本轮不部署"
    exit 0
  fi
fi

# ---------------------------------------------------------------- 10 出产物
RELEASE_DIR="$RELEASES_DIR/$OBSERVED"
FRESH_INSTALL=0

# 同一个 sha 只产出一次：observe 模式下每轮都会看到同一个新提交，
# 没有这层保护就会每 5 分钟重烧一次 web 构建（2 vCPU 上约 6 分钟）。
release_already_built() {
  [ -f "$1/RELEASE_VERSION" ] || return 1
  [ "$(tr -d '\r\n' <"$1/RELEASE_VERSION")" = "$OBSERVED" ] || return 1
  [ -d "$1/apps/api/dist" ] || return 1
  [ -f "$1/apps/web/.next/standalone/apps/web/server.js" ] || return 1
  # 完成标记最后才写：被超时杀掉的半成品目录里也可能已经有 dist 与 server.js。
  # 标记记录当时真正构建过的服务；这次要的服务不在里面（只是复制来的旧产物）就重建。
  [ -f "$1/.dil-complete" ] || return 1
  local svc
  for svc in $SELECTED; do
    grep -qw "$svc" "$1/.dil-complete" || return 1
  done
  return 0
}

# 找一份「可借用依赖」的既有 release：优先 current 指向的，其次最新的。
reference_release() {
  local candidate
  candidate="$(readlink "$CURRENT_DIR/api" 2>/dev/null || true)"
  if [ -n "$candidate" ] && [ -d "$candidate/node_modules" ]; then printf '%s' "$candidate"; return 0; fi
  candidate="$(readlink "$CURRENT_DIR/web" 2>/dev/null || true)"
  if [ -n "$candidate" ] && [ -d "$candidate/node_modules" ]; then printf '%s' "$candidate"; return 0; fi
  for candidate in $(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' 2>/dev/null | sort -rn | awk '{print $2}'); do
    if [ -d "$candidate/node_modules" ]; then printf '%s' "$candidate"; return 0; fi
  done
  return 1
}

install_dependencies() {
  local prev prev_lock_hash new_lock_hash
  prev="$(reference_release 2>/dev/null || true)"
  new_lock_hash="$(sha256sum "$RELEASE_DIR/package-lock.json" | awk '{print $1}')"
  prev_lock_hash=""
  if [ -n "$prev" ] && [ -f "$prev/package-lock.json" ]; then
    prev_lock_hash="$(sha256sum "$prev/package-lock.json" | awk '{print $1}')"
  fi
  if [ -n "$prev_lock_hash" ] && [ "$prev_lock_hash" = "$new_lock_hash" ]; then
    # lockfile 没变就硬链复用：2.1G 的 node_modules 每次真复制会让 40G 盘很快见底。
    log "依赖未变，硬链复用 $prev 的 node_modules"
    cp -al "$prev/node_modules" "$RELEASE_DIR/node_modules" || return 1
    # workspace 没被提升的依赖装在 apps/*/node_modules，漏掉它构建会缺包。
    local nested
    for nested in "$prev"/apps/*/node_modules "$prev"/packages/*/node_modules; do
      [ -d "$nested" ] || continue
      cp -al "$nested" "$RELEASE_DIR/${nested#"$prev"/}" || return 1
    done
    # 硬链下 .prisma 与旧 release 是同一份 inode；之后 generate 会原地改写它，
    # 于是「新代码的 schema」会污染正在跑的旧进程 —— 所以必须先把这一份解开（删掉重建）。
    rm -rf "$RELEASE_DIR/node_modules/.prisma"
  else
    log "依赖发生变化，执行 npm ci --include=dev"
    FRESH_INSTALL=1
    # 不用 NODE_ENV=production：nest build 需要 devDependencies，设了就会装不全而构建失败。
    ( cd "$RELEASE_DIR" && npm ci --include=dev --no-audit --no-fund ) || return 1
  fi
  return 0
}

build_release() {
  local svc
  require_free_disk
  if release_already_built "$RELEASE_DIR"; then
    log "release 已存在且完整，跳过产出：$RELEASE_DIR"
    return 0
  fi
  # 只删这一代自己的目录；调用方已保证它不是 current/previous 指向的目标。
  rm -rf "$RELEASE_DIR"
  mkdir -p "$RELEASE_DIR"
  mirror_git archive --format=tar "$OBSERVED" | tar -x -C "$RELEASE_DIR" || return 1
  # RELEASE_VERSION 必须无 BOM、无换行：API 侧是原样比对，一个换行就让探针永远不通过。
  printf '%s' "$OBSERVED" >"$RELEASE_DIR/RELEASE_VERSION"
  link_production_env "$RELEASE_DIR"
  [ -f "$RELEASE_DIR/package.json" ] || { log "release 缺少 package.json"; return 1; }

  install_dependencies || return 1

  # NODE_OPTIONS 是这台机器的硬约束：1740MB 物理内存跑 next build 不给 2G 堆会 OOM。
  export NODE_OPTIONS="--max-old-space-size=2048"

  if service_selected api; then
    log "构建 api"
    ( cd "$RELEASE_DIR" && "$(prisma_cli "$RELEASE_DIR")" generate --schema apps/api/prisma/schema.prisma ) || return 1
    ( cd "$RELEASE_DIR" && npm run build --workspace=@dilee/api ) || return 1
  else
    log "api 未选中：从当前 current 复制运行时产物"
    copy_service_artifacts api || return 1
  fi

  if service_selected web; then
    log "构建 web"
    ( cd "$RELEASE_DIR" && npm run build --workspace=@dilee/web ) || return 1
    stage_web_standalone || return 1
  else
    log "web 未选中：复制上一代 standalone 运行产物"
    copy_service_artifacts web || return 1
  fi

  # 依赖是新装的但 api 没选中时，prisma client 仍然要生成：
  # 否则这一代 release 将来被选中（或回滚进来）时是没有 client 的，等于埋一颗定时炸弹。
  if [ "$FRESH_INSTALL" = 1 ] && ! service_selected api; then
    ( cd "$RELEASE_DIR" && "$(prisma_cli "$RELEASE_DIR")" generate --schema apps/api/prisma/schema.prisma ) || return 1
  fi

  # Next 的构建缓存运行时用不到，每个版本留一份要多占几百 MB（实测 515M）。
  if [ -d "${RELEASE_DIR:?}/apps/web/.next/cache" ]; then
    find "${RELEASE_DIR:?}/apps/web/.next/cache" -depth -delete || warn "删除构建缓存失败"
  fi

  printf '%s\n' "$SELECTED" >"$RELEASE_DIR/.dil-complete"
  log "RELEASE_OK sha=$OBSERVED dir=$RELEASE_DIR selected=[$SELECTED]"
  return 0
}

# web 的可断言就绪探针靠这个文件：Next standalone 的 server.js 只认 standalone 目录，
# static/public 必须在构建后拷进去，version.json 是「跑的是这一代」的唯一证据。
stage_web_standalone() {
  local standalone="$RELEASE_DIR/apps/web/.next/standalone/apps/web"
  mkdir -p "$standalone/.next"
  cp -a "$RELEASE_DIR/apps/web/.next/static" "$standalone/.next/" || return 1
  if [ -d "$RELEASE_DIR/apps/web/public" ]; then
    cp -a "$RELEASE_DIR/apps/web/public" "$standalone/" || return 1
  fi
  mkdir -p "$standalone/public"
  printf '{"sha":"%s"}' "$OBSERVED" >"$standalone/public/version.json"
  return 0
}

# 未选中的服务在 release 里必须也「现成可用」，否则将来切它或回滚进来时是残的。
# 用真复制而不是硬链：硬链会让运行期写入直接落到旧 release 上（契约 §5.10d）。
copy_service_artifacts() {
  local svc="$1" source
  source="$(readlink "$CURRENT_DIR/$svc" 2>/dev/null || true)"
  if [ -z "$source" ] || [ ! -d "$source" ]; then
    log "WARN: $svc 没有 current 可复制（首轮全员构建）"
    case "$svc" in
      api) ( cd "$RELEASE_DIR" && "$(prisma_cli "$RELEASE_DIR")" generate --schema apps/api/prisma/schema.prisma && npm run build --workspace=@dilee/api ) || return 1 ;;
      web) ( cd "$RELEASE_DIR" && npm run build --workspace=@dilee/web ) || return 1; stage_web_standalone || return 1 ;;
    esac
    return 0
  fi
  case "$svc" in
    api)
      [ -d "$source/apps/api/dist" ] || { log "WARN: 上一代没有 apps/api/dist"; return 1; }
      mkdir -p "$RELEASE_DIR/apps/api"
      rm -rf "$RELEASE_DIR/apps/api/dist"
      cp -a "$source/apps/api/dist" "$RELEASE_DIR/apps/api/" || return 1
      if [ -d "$source/node_modules/.prisma" ] && [ ! -d "$RELEASE_DIR/node_modules/.prisma" ]; then
        cp -a "$source/node_modules/.prisma" "$RELEASE_DIR/node_modules/" || return 1
      fi
      ;;
    web)
      [ -d "$source/apps/web/.next" ] || { log "WARN: 上一代没有 apps/web/.next"; return 1; }
      mkdir -p "$RELEASE_DIR/apps/web"
      rm -rf "$RELEASE_DIR/apps/web/.next"
      cp -a "$source/apps/web/.next" "$RELEASE_DIR/apps/web/" || return 1
      ;;
  esac
  return 0
}

build_release || fail_round 4 "产出失败"

# ---------------------------------------------------------------- 11 复查远端
# 构建花了几分钟，期间可能又有人推了。此时切换会让「新代码 + 旧代码」短暂混跑，
# 所以宁可推迟一轮：deferred 不写失败、不推进 last_processed，下一轮自然处理新头。
mirror_git fetch --prune --quiet origin "+refs/heads/main:refs/heads/main" || true
HEAD_NOW="$(mirror_git rev-parse refs/heads/main 2>/dev/null || true)"
# 手工指定历史 sha 时它不是主线头，属于正常情况；但**不能**因此推进 last_processed，
# 否则主线上的新提交会被当成「已处理」而永远不部署。
if [ -n "$HEAD_NOW" ] && [ "$HEAD_NOW" != "$OBSERVED" ]; then
  if [ -z "$FORCE_SHA" ]; then
    state_set pending_transaction "null"
    log "deferred：远端已前进到 $HEAD_NOW，本轮不切换（产出留在 $RELEASE_DIR 供下轮复用）"
    exit 0
  fi
  ADVANCE_LAST_PROCESSED=0
  log "手工目标 $OBSERVED 不是主线头（$HEAD_NOW），本轮不推进 last_processed"
fi

# ---------------------------------------------------------------- observe 在此止步
# 契约 §5：observe 跑完 1–12 与产出后停在切换之前。绝不能顺手切软链或重启进程 ——
# observe 阶段线上还是旧布局（cwd=/opt/dilee/app），切了软链对它是完全无效的假动作。
if [ "$MODE" != "auto" ]; then
  state_set last_plan "$PLAN_COMPACT"
  advance_last_processed "$OBSERVED"
  state_set pending_transaction "null"
  cleanup_releases "$RELEASE_DIR"
  log "observe：已产出 $RELEASE_DIR，选中服务=[$SELECTED]，未切软链、未重启进程"
  exit 0
fi

# ---------------------------------------------------------------- 13 切换
# 库文件在这一步才引入：它决定 PM2 怎么被重启，放在文件顶部会让读者以为前面几步也动了进程。
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/switch.sh"

# auto 自检：两个服务的 pm_cwd 必须都已经指向 current/<svc>。
# 不满足说明还没 cutover —— 此时切换会让一个服务跑新布局、另一个跑旧布局，
# 而两边日志看起来都「成功」。所以拒绝并退出 3，把问题暴露在人面前。
for svc in $SELECTED; do
  assert_pm2_on_current "$svc" || die 3 "auto 自检不通过：$svc 尚未 cutover 到新布局，拒绝切换"
done

# ---------------------------------------------------------------- 就绪与安全探针库
. "$ENGINE_DIR/lib/verify.sh"

probe_sensitive_paths || fail_round 4 "敏感路径探测未通过"

# ---------------------------------------------------------------- 12 迁移
# 只在 auto 模式、且复查远端与 cutover 自检都通过之后才碰生产库：
# observe 与 deferred 轮次不上线，绝不能提前改库结构。
applied_migrations() {
  sudo -n docker exec "$PG_CONTAINER" psql -U dilee -d dilee_erp -tAc \
    "select count(*) from _prisma_migrations where finished_at is not null and rolled_back_at is null" 2>/dev/null | tr -dc '0-9'
}

failed_migrations_count() {
  sudo -n docker exec "$PG_CONTAINER" psql -U dilee -d dilee_erp -tAc \
    "select count(*) from _prisma_migrations where finished_at is null and rolled_back_at is null" 2>/dev/null | tr -dc '0-9'
}

# 迁移前整库备份：应用回滚不回滚数据库，这份 dump 是唯一的退路。只保留最近 5 份。
backup_before_migrate() {
  local dir="$DIL_ROOT/db-snapshots" out old
  mkdir -p "$dir"
  out="$dir/pre-migrate-$(date +%Y%m%d-%H%M%S)-${OBSERVED:0:8}.dump"
  ( umask 077; sudo -n docker exec "$PG_CONTAINER" pg_dump -U dilee -d dilee_erp -Fc >"$out" ) || return 1
  sudo -n docker exec -i "$PG_CONTAINER" pg_restore --list <"$out" >/dev/null || return 1
  log "迁移前备份：$out"
  find "$dir" -maxdepth 1 -name 'pre-migrate-*.dump' -type f | sort -r | tail -n +6 |
    while IFS= read -r old; do rm -f -- "$old"; done
  return 0
}

run_migrations() {
  local expected before after failed
  if ! service_selected api; then
    log "api 未选中，跳过迁移"
    return 0
  fi
  # 目录不在就**绝不能**继续：此时 `npx prisma` 会去 npm 装一个「当前最新」的 prisma
  # （实测拉到 prisma@8 并直接报 CLI.V7_COMMAND），等于在生产机上执行来路不明的代码。
  [ -d "$RELEASE_DIR/node_modules" ] || { log "release 里没有 node_modules，拒绝迁移"; return 1; }
  [ -d "$RELEASE_DIR/apps/api/prisma/migrations" ] || { log "release 里没有 prisma/migrations，拒绝迁移"; return 1; }
  # 以生产库实际状态为准，而不是本轮 diff：上一轮失败或收窄过时，diff 里可能已经看不到迁移文件。
  expected="$(find "$RELEASE_DIR/apps/api/prisma/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l)"
  before="$(applied_migrations)"
  failed="$(failed_migrations_count)"
  [ -n "$before" ] && [ -n "$failed" ] || { log "读不到生产库迁移状态，拒绝继续"; return 1; }
  [ "$failed" = "0" ] || { log "存在失败迁移记录（finished_at IS NULL），需人工 migrate resolve"; return 1; }
  if [ "$before" -ge "$expected" ]; then
    log "没有待应用迁移（已应用 $before / 仓库 $expected）"
    return 0
  fi
  log "待应用迁移：已应用 $before，期望达到 $expected"
  backup_before_migrate || { log "备份失败，拒绝迁移"; return 1; }
  # 子 shell：生产密钥只给 prisma，不能留在引擎环境里。
  (
    load_production_env
    cd "$RELEASE_DIR" && "$(prisma_cli "$RELEASE_DIR")" migrate deploy --schema apps/api/prisma/schema.prisma
  ) || return 1
  after="$(applied_migrations)"
  failed="$(failed_migrations_count)"
  log "迁移后已应用：${after:-?}，失败残留：${failed:-?}"
  [ "${failed:-1}" = "0" ] || { log "存在失败迁移记录（finished_at IS NULL），需人工 migrate resolve"; return 1; }
  [ "${after:-0}" -ge "$expected" ] || { log "迁移数不足：${after:-0} < $expected"; return 1; }
  return 0
}

run_migrations || fail_round 4 "迁移失败"

PENDING_JSON="$(node -e 'process.stdout.write(JSON.stringify({sha:process.argv[1],services:process.argv[2].split(" ").filter(Boolean),at:new Date().toISOString()}))' "$OBSERVED" "$SELECTED")"
state_set pending_transaction "$PENDING_JSON"

switch_selected() {
  local svc previous target
  target="$RELEASES_DIR/$OBSERVED"
  for svc in $SELECTED; do
    previous="$(readlink "$CURRENT_DIR/$svc" 2>/dev/null || true)"
    if [ -n "$previous" ] && link_target_is_release "$previous"; then
      # previous 只记「上一代 release 名」，回滚用它；指向 releases 之外的软链一律不记。
      state_set "previous.$svc" "$(basename "$previous")"
    else
      state_set "previous.$svc" "null"
    fi
    log "切换 $svc → $target（原 $(basename "${previous:-none}")）"
    link_current "$svc" "$target" || { log "切换软链失败：$svc"; return 1; }
    restart_service "$svc" "$target" || { log "重启失败：$svc"; return 1; }
  done
  return 0
}

# ---------------------------------------------------------------- 14 就绪核验

verify_services() {
  local svc failed=0
  for svc in $SELECTED; do
    if wait_ready "$svc" "$OBSERVED"; then
      continue
    fi
    log "WARN: $svc 就绪失败"
    failed=1
  done
  return "$failed"
}

SWITCH_OK=1
switch_selected || SWITCH_OK=0
if [ "$SWITCH_OK" = 1 ]; then
  verify_services || SWITCH_OK=0
fi

# ---------------------------------------------------------------- 15 成功
# 成功快照写成**一个函数**而不是散在主流程里：这些键必须一起变（少写一个就会出现
# 「release 更新了但 last_deployed 还是旧的」这类自相矛盾的状态），集中一处才守得住。
# 这里直调状态 CLI 而不走 state_set 包装：这一组是「最终落盘」，要能在源码里一眼 grep 到。
write_success_state() {
  local svc now
  now="$(iso_now)"
  for svc in $SELECTED; do
    node "$ENGINE_DIR/lib/state.mjs" set "services.$svc.release=$OBSERVED" || return 1
    node "$ENGINE_DIR/lib/state.mjs" set "services.$svc.deployed_at=$now" || return 1
  done
  node "$ENGINE_DIR/lib/state.mjs" set "last_deployed=$OBSERVED" || return 1
  node "$ENGINE_DIR/lib/state.mjs" set "last_success_at=$now" || return 1
  node "$ENGINE_DIR/lib/state.mjs" set "failed_commit=null" || return 1
  node "$ENGINE_DIR/lib/state.mjs" set "retry_after=null" || return 1
  node "$ENGINE_DIR/lib/state.mjs" set "last_error=null" || return 1
  node "$ENGINE_DIR/lib/state.mjs" set "pending_transaction=null" || return 1
  return 0
}

if [ "$SWITCH_OK" = 1 ]; then
  write_success_state || die 6 "写成功状态失败"
  advance_last_processed "$OBSERVED"
  pm2_save
  # nginx 配置随仓库走；失败只告警：应用已经上线，回滚修不了 nginx。
  if [ -f "$RELEASE_DIR/scripts/deploy/remote-nginx.sh" ]; then
    CONF_SRC="$RELEASE_DIR/scripts/deploy/nginx-dilee.conf" DILEE_ROOT="$DIL_ROOT" \
      bash "$RELEASE_DIR/scripts/deploy/remote-nginx.sh" || warn "边缘配置/上传体积核验未通过，需人工确认"
  fi
  # systemd 单元（如 Nice / CPUWeight / IOSchedulingClass 降权配置）随仓库走，漂移自动拉回（仅影响后续轮次）。
  UNIT_SRC="$RELEASE_DIR/scripts/deploy/autodeploy/systemd/dilee-autodeploy.service"
  UNIT_DST="/etc/systemd/system/dilee-autodeploy.service"
  if [ -f "$UNIT_SRC" ] && command -v systemctl >/dev/null 2>&1; then
    if ! sudo -n cmp -s "$UNIT_SRC" "$UNIT_DST" 2>/dev/null; then
      if sudo -n install -m 0644 "$UNIT_SRC" "$UNIT_DST" && sudo -n systemctl daemon-reload; then
        log "已同步 systemd 单元：$UNIT_DST"
      else
        warn "同步 systemd 单元 $UNIT_DST 失败，需人工确认"
      fi
    fi
  fi
  # ------------------------------------------------------------ 16 清理
  cleanup_releases "$RELEASE_DIR"
  log "DEPLOY_OK sha=$OBSERVED services=[$SELECTED]"
  exit 0
fi

# ---------------------------------------------------------------- 17 回滚
# 只回滚本轮选中过的服务：未选中的服务这一轮本来就没动，没有需要回滚的东西。
# 不做数据库逆向迁移（契约 §6）：迁移是前向的，逆向会与真实数据打架。
ROLLBACK_FAILED=0
for svc in $SELECTED; do
  prev="$(state_get "previous.$svc")"
  if [ -z "$prev" ] || [ "$prev" = "null" ] || [ ! -d "$RELEASES_DIR/$prev" ]; then
    log "无法回滚 $svc：previous=${prev:-none} 不可用"
    ROLLBACK_FAILED=1
    continue
  fi
  log "回滚 $svc → $RELEASES_DIR/$prev"
  link_current "$svc" "$RELEASES_DIR/$prev" || ROLLBACK_FAILED=1
  restart_service "$svc" "$RELEASES_DIR/$prev" || ROLLBACK_FAILED=1
done

pm2_save

if [ "$ROLLBACK_FAILED" = 0 ]; then
  RECHECK=1
  for svc in $SELECTED; do
    prev="$(state_get "previous.$svc")"
    wait_ready "$svc" "$prev" || RECHECK=0
  done
  if [ "$RECHECK" = 1 ]; then
    state_set pending_transaction "null"
    state_set failed_commit "$OBSERVED"
    state_set retry_after "$(date -u -d "+${RETRY_MINUTES} minutes" '+%Y-%m-%dT%H:%M:%SZ')"
    state_set last_error "就绪失败已回滚（sha=$OBSERVED services=[$SELECTED]）"
    log "ROLLED_BACK sha=$OBSERVED，${RETRY_MINUTES} 分钟后才会重试同一提交"
    exit 5
  fi
fi

# 复检也过不去 = 线上已经坏了，不是「这一轮失败」而是事故：退出 6 并停下后续轮次。
state_set pending_transaction "null"
state_set failed_commit "$OBSERVED"
state_set retry_after "null"
state_set last_error "严重：就绪失败且回滚复检失败（sha=$OBSERVED services=[$SELECTED]），需人工介入"
log "ROLLBACK_FAILED sha=$OBSERVED：回滚后仍未就绪，需人工介入（契约 §5.17）"
exit 6