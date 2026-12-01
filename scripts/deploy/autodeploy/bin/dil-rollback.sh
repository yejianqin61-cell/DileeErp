#!/usr/bin/env bash
# 手工回滚：只把某个服务的 current 软链指回上一代并重启它。
#
# 为什么回滚不做数据库逆向迁移（契约 §6）：迁移是前向的、且可能已经写入了新结构下的数据，
# 逆向脚本在这种数据上会撞出一堆「约束冲突」；此时正确动作是人工按
# .agent/deployment/server-incremental-deployment-standard.md 的 P3018 流程处理。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_DIR="${DIL_ENGINE:-$(dirname "$HERE")}"
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/common.sh"
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/switch.sh"
# shellcheck disable=SC1091
. "$ENGINE_DIR/lib/verify.sh"

SERVICE=""
RELEASE=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --service)
      SERVICE="${2:-}"
      shift 2
      ;;
    --release)
      RELEASE="${2:-}"
      shift 2
      ;;
    -h|--help)
      cat <<'USAGE'
用法：dil-rollback.sh --service <api|web> [--release <sha>]
  缺省 --release 时取该服务上一次的 release（state.previous.<svc>）
退出：0 成功；1 没有可用目标；5 回滚后就绪检查失败
USAGE
      exit 0
      ;;
    *) printf '未知参数：%s\n' "$1" >&2; exit 2 ;;
  esac
done

[ -n "$SERVICE" ] || { printf -- '必须指定 --service <api|web>\n' >&2; exit 2; }
PM2_NAME="$(pm2_name_of "$SERVICE")"

dil_init_log
STATE_JSON="$(state_show)"
CURRENT_NOW="$(readlink "$CURRENT_DIR/$SERVICE" 2>/dev/null || true)"
if [ -z "$CURRENT_NOW" ]; then
  log "回滚中止：$SERVICE 还没有 current 软链（说明尚未 cutover）"
  exit 1
fi

if [ -z "$RELEASE" ]; then
  RELEASE="$(state_get "previous.$SERVICE")"
fi
if [ -z "$RELEASE" ] || [ "$RELEASE" = "null" ]; then
  # 没有记录时退一步取「较旧的那一代」：这是运维能预期的最接近答案，
  # 但仍然要求人工确认 —— 所以只在这一条路径上取最新之外的一代。
  RELEASE="$(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' 2>/dev/null |
    sort -rn | awk '{print $2}' | sed -n '2p')"
  if [ -n "$RELEASE" ]; then
    log "状态里没有 previous.$SERVICE，退回使用次新 release：$RELEASE"
  fi
fi

if [ -z "$RELEASE" ] || [ ! -d "$RELEASES_DIR/$RELEASE" ]; then
  log "没有可回滚的目标：$SERVICE previous=${RELEASE:-none}"
  exit 1
fi

TARGET="$RELEASES_DIR/$RELEASE"
if ! link_target_is_release "$TARGET"; then
  log "回滚目标不在 releases 下，拒绝执行：$TARGET"
  exit 1
fi
if [ "$TARGET" = "$CURRENT_NOW" ]; then
  log "回滚目标就是当前目标（$TARGET），无需动作"
  exit 0
fi

# 回滚前先确认布局已经是「新布局」：旧布局下 current 软链根本不被 PM2 使用，
# 此时「回滚成功」只会是假象（进程仍然跑在 /opt/dilee/app 上）。
assert_pm2_on_current "$SERVICE" || {
  log "拒绝回滚：$PM2_NAME 的 cwd 未指向 $CURRENT_DIR/$SERVICE（尚未 cutover）"
  exit 1
}

PREV_LABEL="$(basename "$CURRENT_NOW")"
log "回滚 $SERVICE：$PREV_LABEL → $RELEASE"
link_current "$SERVICE" "$TARGET" || { log "切换软链失败"; exit 1; }
restart_service "$SERVICE" "$TARGET" || { log "重启失败"; exit 1; }

# 回滚是对称的：把「刚才那一代」记成新的 previous，于是连续两次回滚能来回走。
state_set "previous.$SERVICE" "$PREV_LABEL"
state_set "services.$SERVICE.release" "$RELEASE"
state_set "services.$SERVICE.deployed_at" "$(iso_now)"
state_set pending_transaction "null"

if wait_ready "$SERVICE" "$RELEASE"; then
  state_set last_error "null"
  log "ROLLBACK_OK service=$SERVICE release=$RELEASE（原 $PREV_LABEL）"
  exit 0
fi

state_set last_error "回滚到 $RELEASE 后 $SERVICE 就绪检查失败，需人工介入"
log "回滚后仍未就绪：$SERVICE（$RELEASE）"
exit 5