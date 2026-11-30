#!/bin/bash
# 最小 e2e：把 JS 脚本丢进 dev.json，启动 app，等日志出现标记后退出
# 用法：scripts/e2e/run.sh scripts/e2e/smoke.js [超时秒数]
set -e
cd "$(dirname "$0")/../.."
SCRIPT="${1:?用法: run.sh <脚本.js> [超时秒数]}"
TIMEOUT="${2:-15}"
SCRIPT=$(cd "$(dirname "$SCRIPT")" && pwd)/$(basename "$SCRIPT")
SUPPORT="$HOME/Library/Application Support/onestation2"
LOG="$HOME/Library/Logs/onestation2.log"
mkdir -p "$SUPPORT"

# 上一次测试留下的草稿会在启动时弹「发现未保存的草稿」对话框，
# 把模态层盖住，后续断言（.modal h3 之类）就会命中错的那一个。
# 跑测试期间把用户的 drafts 暂存起来，结束后原样放回。
STASH=""
if [ -d "$SUPPORT/drafts" ]; then
  STASH="$(mktemp -d)/drafts"
  mv "$SUPPORT/drafts" "$STASH"
fi
restore_drafts() {
  if [ -n "$STASH" ] && [ -d "$STASH" ]; then
    # 测试期间新写出来的草稿挪到一边，再把用户原来的放回去
    if [ -d "$SUPPORT/drafts" ]; then
      mv "$SUPPORT/drafts" "$(dirname "$STASH")/drafts-from-test"
    fi
    mv "$STASH" "$SUPPORT/drafts"
  fi
}
trap restore_drafts EXIT
killall onestation2 2>/dev/null || true
# 等旧实例真的退出，不然 open 只会把还在关闭的进程激活，脚本不会重跑
for _ in $(seq 1 25); do
  pgrep -x onestation2 >/dev/null || break
  sleep 0.2
done
sleep 0.6
rm -f "$LOG"
printf '{"bnb_script":"%s"}' "$SCRIPT" > "$SUPPORT/dev.json"
# 直接跑 bundle 里的可执行文件，不走 LaunchServices：
# 避免开发副本被注册成同名的第二个 app（和 /Applications 里的正式版抢 Spotlight 结果）
if [ ! -x "build/onestation2.app/Contents/MacOS/onestation2" ]; then
  ./build.sh >/dev/null
fi
build/onestation2.app/Contents/MacOS/onestation2 >/dev/null 2>&1 &
for i in $(seq 1 "$TIMEOUT"); do
  sleep 1
  if grep -q "E2E DONE" "$LOG" 2>/dev/null; then
    rm -f "$SUPPORT/dev.json"
    echo "PASS"
    grep -E "E2E " "$LOG"
    exit 0
  fi
done
rm -f "$SUPPORT/dev.json"
echo "FAIL (timeout)"
tail -20 "$LOG" 2>/dev/null
exit 1
