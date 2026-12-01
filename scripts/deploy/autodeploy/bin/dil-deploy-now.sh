#!/usr/bin/env bash
# 手工入口：立刻按 auto 规则跑一轮（可选指定 sha、可选只部署某个服务）。
#
# 为什么不在这里重新实现一遍「出产物 → 迁移 → 切换」：两份实现早晚会分叉，
# 而分叉的那一天一定出现在故障处理现场。这里只做参数翻译，然后交给 dil-poll.sh 的同一套流程。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_DIR="${DIL_ENGINE:-$(dirname "$HERE")}"

TARGET_SHA=""
ONLY_SERVICE=""
AS_OBSERVE=0
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --sha)
      TARGET_SHA="${2:-}"
      shift 2
      ;;
    --service)
      ONLY_SERVICE="${2:-}"
      shift 2
      ;;
    --observe) AS_OBSERVE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      cat <<'USAGE'
用法：dil-deploy-now.sh [--sha <sha>] [--service <api|web>] [--observe] [--dry-run]
  --sha <sha>     部署指定提交（缺省 = origin/main 当前头）
  --service <s>   只处理这个服务（必须是影响映射里声明过的）
  --observe       只产出、不切换（临时把 MODE 压成 observe）
  --dry-run       只规划，不产出
退出码沿用 dil-poll.sh：0/2/3/4/5/6
USAGE
      exit 0
      ;;
    *)
      printf '未知参数：%s\n' "$1" >&2
      exit 2
      ;;
  esac
done

if [ -n "$ONLY_SERVICE" ]; then
  case "$ONLY_SERVICE" in
    api|web) ;;
    *) printf -- '--service 只接受 api 或 web\n' >&2; exit 2 ;;
  esac
  export DIL_ONLY_SERVICES="$ONLY_SERVICE"
fi

if [ -n "$TARGET_SHA" ]; then
  # 手工传短 sha 也要能用：镜像里 rev-parse 过一次再往下传，避免各处对短 sha 行为不一致。
  TARGET_SHA="$(git --git-dir="${DIL_MIRROR:-${DILEE_ROOT:-/opt/dilee}/deploy/mirror.git}" rev-parse "${TARGET_SHA}^{commit}" 2>/dev/null || true)"
  if [ -z "$TARGET_SHA" ]; then
    printf '镜像里找不到这个提交，先确认它已进入 main\n' >&2
    exit 3
  fi
  export DIL_FORCE_SHA="$TARGET_SHA"
fi

# 手工部署的语义就是「现在上线」：默认按 auto 跑，要观察请显式 --observe。
if [ "$AS_OBSERVE" = 1 ]; then
  export DIL_MODE="observe"
else
  export DIL_MODE="auto"
fi

if [ "$DRY_RUN" = 1 ]; then
  exec bash "$HERE/dil-poll.sh" --dry-run
fi
exec bash "$HERE/dil-poll.sh"