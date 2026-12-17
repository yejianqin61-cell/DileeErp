#!/usr/bin/env bash
# 软链原子切换 + 单服务 PM2 重启。
#
# 为什么切换用「同目录临时软链 + mv -T」而不是 `ln -sfn target link`：
# `ln -sfn` 对已存在的软链是先 unlink 再 create，中间有一瞬间 current/<svc> 不存在，
# 恰好在那一刻被重启（或被人手工 restart）就会 ENOENT。`mv -T` 是 rename(2)，
# 同一目录内替换软链是原子的，任何时刻读到的都是旧目标或新目标。
set -euo pipefail

DIL_CURRENT="${DIL_CURRENT:-${CURRENT_DIR:?需要 CURRENT_DIR 或 DIL_CURRENT}}"
DIL_RELEASES="${DIL_RELEASES:-${RELEASES_DIR:?需要 RELEASES_DIR 或 DIL_RELEASES}}"

# 把某个服务的 current 软链原子指向目标目录。
link_current() {
  local svc="$1" target="$2" staging
  [ -d "$target" ] || { echo "link_current: 目标不存在：$target" >&2; return 1; }
  mkdir -p "$DIL_CURRENT"
  staging="$DIL_CURRENT/.${svc}.new.$$"
  rm -f "$staging"
  ln -s "$target" "$staging"
  # mv -T 明确要求「把软链当文件替换」，不加 -T 时若目标被当成目录，会把软链搬进目录里。
  mv -T "$staging" "$DIL_CURRENT/$svc"
  return 0
}

current_target() {
  local svc="$1" link="$DIL_CURRENT/$svc"
  [ -L "$link" ] || return 1
  readlink "$link"
}

pm2_field() {
  local name="$1" field="$2"
  "$PM2_BIN" jlist 2>/dev/null | node -e '
const fs = require("fs");
let list;
try { list = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(0); }
const target = list.find((p) => p.name === process.argv[1]);
if (!target) process.exit(0);
const parts = process.argv[2].split(".");
let cur = target;
for (const key of parts) {
  if (cur === null || typeof cur !== "object") { cur = undefined; break; }
  cur = cur[key];
}
if (cur === undefined || cur === null) process.stdout.write("");
else process.stdout.write(String(cur));
' "$name" "$field"
}

pm2_cwd() { pm2_field "$1" "pm2_env.pm_cwd"; }
pm2_status() { pm2_field "$1" "pm2_env.status"; }

# auto 模式的自检：PM2 里该服务的 pm_cwd 必须已经指向 current/<svc>。
# 为什么必须拒绝而不是「顺手帮它改过来」：cutover 之前 app 还在旧布局上跑，
# 此时若把 MODE 误改成 auto，改软链 + 重启会让一个服务跑新布局、另一个跑旧布局，
# 出现「一半一半」的半切状态，而两边看日志都像是成功的。
assert_pm2_on_current() {
  local svc="$1" name expected actual resolved
  name="$(pm2_name_of "$svc")"
  expected="$DIL_CURRENT/$svc"
  actual="$(pm2_cwd "$name")"
  if [ -z "$actual" ]; then
    echo "自检失败：PM2 里找不到进程 $name" >&2
    return 1
  fi
  resolved="$(readlink -f "$actual" 2>/dev/null || printf '%s' "$actual")"
  if [ "$actual" != "$expected" ]; then
    echo "自检失败：$name 的 pm_cwd=$actual，期望 $expected（说明还没 cutover）" >&2
    return 1
  fi
  if [ -L "$expected" ] && [ ! -d "$resolved" ]; then
    echo "自检失败：$name 的 pm_cwd 指向的目录不存在：$resolved" >&2
    return 1
  fi
  return 0
}

# 只对选中服务做 delete + start：
# `pm2 restart <name>` 会复用 PM2 里缓存的 script/cwd，改完软链后它不保证重新解析，
# 而 `delete` + `start <release>/ecosystem.config.cjs --only <name>` 是拿目标 release 里
# 那份 ecosystem 定义重新落一条进程，cwd/脚本路径一定来自新 release。
# 已知代价：单实例 delete/start 有秒级中断（契约 §12 明确接受）。
restart_service() {
  local svc="$1" release_dir="$2" name
  name="$(pm2_name_of "$svc")"
  [ -f "$release_dir/ecosystem.config.cjs" ] || { echo "restart_service: 缺少 $release_dir/ecosystem.config.cjs" >&2; return 1; }
  "$PM2_BIN" delete "$name" >/dev/null 2>&1 || true
  # env -i：应用进程只拿到这几个变量。调用方可能是工单机器人，它的密钥与 DILEE_RUN_ID
  # 清场标记绝不能被生产进程继承（带着标记会在机器人重启时被当残留杀掉）。
  # DIL_CURRENT 必须传：ecosystem.config.cjs 加载时靠它决定 cwd。
  env -i HOME="$HOME" PATH="$PATH" DIL_CURRENT="$DIL_CURRENT" "$PM2_BIN" start "$release_dir/ecosystem.config.cjs" --only "$name" >/dev/null 2>&1 || {
    echo "restart_service: pm2 start --only $name 失败" >&2
    return 1
  }
  return 0
}

pm2_save() { "$PM2_BIN" save >/dev/null 2>&1 || true; }

# 校验一个软链目标确实是 releases/ 下的某一代，防止 rollback 参数把软链指到 /opt/dilee/app 上。
link_target_is_release() {
  local target="$1"
  case "$target" in
    "$DIL_RELEASES"/*) return 0 ;;
    *) return 1 ;;
  esac
}