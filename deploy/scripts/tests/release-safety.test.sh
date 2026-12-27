#!/bin/bash
# 发布脚本安全回归（无需 root、无需真实服务）：
# 失败路径绝不允许动到「正在使用的发布目录 / current / 已发布安装包」。
#
# 覆盖的回归点：
#   1. 同一 SHA 重发 + 参数校验失败 → 旧发布目录与两份下载包原样保留
#   2. 依赖安装失败 → 不切 current、不留半成品目录
#   3. 健康检查失败 → current 回滚到旧版，两份旧包 SHA-256 不变（拆分前旧版本回滚自动 stop worker）
#   4. 旧版 current 是实体目录 + 建链失败 → 实体目录被搬回 current
#   5. 旧布局只有 Windows 包 + 新产物两份齐全 → 不再阻断发布
#   6. 同一 SHA 重发坏包（版本不一致）→ 旧目录与两份下载包原样保留
#   7. 正常发布路径 → HTTP 与队列 worker 都被 restart、is-active 且 worker 打印当前 MainPID 的 processors=15 日志
#   8. 队列 worker unit 未安装 → 发布在切软链前中止且不误判成功、不重启 HTTP
#   9. worker 重启失败 / is-active 失败（回滚目标含 worker-main.js）→ 回滚同时重启两个 unit
#  10. dry-run 下 worker unit 缺失也不阻断，仅回显两个服务且不执行真实 restart
#  11. worker is-active 通过但始终没有 processors=15 就绪日志（卡死/crash-loop）→ 判失败并回滚
#  12. journal 里只有旧 PID 的 processors=15 就绪日志 → 不误判为本次就绪，超时判失败并回滚
#  13. worker 日志的处理器数量不足 15（如 processors=14）→ 不放行，超时判失败并回滚
#
# 用法：bash deploy/scripts/tests/release-safety.test.sh
set -uo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/remote-release.sh"
WORK="$(mktemp -d -t release-safety)"
trap 'rm -rf "$WORK"' EXIT

failures=0
pass() { printf '  ✓ %s\n' "$1"; }
bad() {
  printf '  ✗ %s\n' "$1"
  failures=$((failures + 1))
}
assert_same() { if [ "$1" = "$2" ]; then pass "$3"; else bad "$3（期望 ${1}，实际 ${2}）"; fi; }
assert_dir() { if [ -d "$1" ]; then pass "$2"; else bad "$2（目录不存在：$1）"; fi; }
assert_link() { if [ -L "$1" ]; then pass "$2"; else bad "$2（不是软链：$1）"; fi; }
assert_not_link() { if [ ! -L "$1" ] && [ -d "$1" ]; then pass "$2"; else bad "$2（应为实体目录：$1）"; fi; }

sha_of() { if [ -r "$1" ]; then shasum -a 256 "$1" | awk '{print $1}'; else echo '(missing)'; fi; }

make_tools() { # $1=目录 $2=pnpm(ok|fail) $3=ln(ok|fail)
  mkdir -p "$1"
  # 可控 systemctl stub：记录全部调用，支持按场景注入 unit 缺失、restart 失败、is-active 失败
  cat >"$1/systemctl" <<'SHIM'
#!/bin/sh
if [ -n "${MOCK_SYSTEMCTL_LOG:-}" ]; then
  printf '%s\n' "$*" >> "$MOCK_SYSTEMCTL_LOG"
fi
cmd="${1:-}"
case "$cmd" in
  cat)
    unit="${2:-}"
    if [ "${MOCK_WORKER_INSTALLED:-1}" = "0" ] && [ "$unit" = "${MOCK_WORKER_UNIT:-demo-worker}" ]; then
      exit 1
    fi
    exit 0
    ;;
  show)
    printf '%s\n' "${MOCK_WORKER_MAINPID:-4242}"
    exit 0
    ;;
  restart)
    unit="${2:-}"
    if [ "${MOCK_FAIL_WORKER_RESTART:-0}" = "1" ] && [ "$unit" = "${MOCK_WORKER_UNIT:-demo-worker}" ]; then
      exit 1
    fi
    exit 0
    ;;
  is-active)
    for last do :; done
    if [ "${MOCK_FAIL_WORKER_ACTIVE:-0}" = "1" ] && [ "$last" = "${MOCK_WORKER_UNIT:-demo-worker}" ]; then
      exit 1
    fi
    exit 0
    ;;
esac
exit 0
SHIM
  # journalctl stub：模拟带 ANSI 颜色码的就绪日志，支持陈旧 PID 日志、处理器数量不足、永不就绪三种异常
  cat >"$1/journalctl" <<'SHIM'
#!/bin/sh
pid="${MOCK_WORKER_MAINPID:-4242}"
case "${MOCK_WORKER_READY_MODE:-ready}" in
  ready)
    printf '[Nest] LOG [QueueConsumersHealthService] \033[32m[queue-worker] started pid=%s processors=15\033[39m\n' "$pid"
    ;;
  stale)
    printf '[Nest] LOG [QueueConsumersHealthService] [queue-worker] started pid=999999 processors=15\n'
    ;;
  wrong-count)
    printf '[Nest] LOG [QueueConsumersHealthService] [queue-worker] started pid=%s processors=14\n' "$pid"
    ;;
esac
exit 0
SHIM
  printf '#!/bin/sh\nexec "$@"\n' >"$1/sudo"
  if [ "$2" = fail ]; then
    printf '#!/bin/sh\necho "pnpm install failed" >&2\nexit 1\n' >"$1/pnpm"
  else
    printf '#!/bin/sh\nexit 0\n' >"$1/pnpm"
  fi
  rm -f "$1/ln"
  if [ "$3" = fail ]; then
    # 只注入「建 current 软链」失败，安装包软链仍走真实 ln
    cat >"$1/ln" <<'SHIM'
#!/bin/sh
for last do :; done
case "$last" in
  */public/print-agent) exec /bin/ln "$@" ;;
  *) echo "ln failed (injected)" >&2; exit 1 ;;
esac
SHIM
  fi
  chmod +x "$1"/*
}

make_archive() { # $1=tar 路径 $2=安装包版本（空=产物不带安装包）
  local work
  work="$(mktemp -d)"
  mkdir -p "$work/dist/src" "$work/prisma" "$work/public/print-agent" "$work/deploy/systemd"
  printf 'x' >"$work/dist/cluster-main.js"
  printf 'x' >"$work/dist/src/main.js"
  printf 'x' >"$work/dist/src/worker-main.js"
  printf '[Service]\nExecStart=/usr/bin/node dist/src/worker-main.js\n' >"$work/deploy/systemd/purelyprofit-worker.service"
  printf '{"name":"demo"}' >"$work/package.json"
  printf 'lockfileVersion: 9\n' >"$work/pnpm-lock.yaml"
  printf 'export default {};\n' >"$work/prisma.config.ts"
  printf '' >"$work/prisma/schema.prisma"
  if [ -n "$2" ]; then
    printf 'exe-%s' "$2" >"$work/public/print-agent/print-agent-win64.exe"
    printf 'zip-%s' "$2" >"$work/public/print-agent/print-agent-macos-app.zip"
    printf '%s\n' "$2" >"$work/public/print-agent/VERSION"
  fi
  (cd "$work" && tar -czf "$1" dist prisma prisma.config.ts package.json pnpm-lock.yaml public deploy/systemd/purelyprofit-worker.service)
  rm -rf "$work"
}

init_app() { # $1=APP_ROOT $2=线上版本号；current 指向 releases/<sha> 软链
  local root="$1" version="$2"
  rm -rf "$root"
  mkdir -p "$root/releases/abc123/dist" "$root/releases/abc123/public/print-agent"
  printf 'old' >"$root/releases/abc123/dist/cluster-main.js"
  printf 'exe-%s' "$version" >"$root/releases/abc123/public/print-agent/print-agent-win64.exe"
  printf 'zip-%s' "$version" >"$root/releases/abc123/public/print-agent/print-agent-macos-app.zip"
  printf '%s\n' "$version" >"$root/releases/abc123/public/print-agent/VERSION"
  ln -sfn "$root/releases/abc123" "$root/current"
  # 目标版本固定 0.1.2，线上旧版本由调用方指定，用于区分「新包」与「旧包」
  printf 'PRINT_AGENT_LATEST_VERSION=0.1.2\nDATABASE_URL=postgresql://u:p@127.0.0.1:5432/fake\n' >"$root/app.env"
  printf '{"status":"ok","dependencies":[{"name":"db","status":"up"}]}' >"$root/hc-ok.json"
  printf '{"status":"error","dependencies":[{"name":"db","status":"down"}]}' >"$root/hc-bad.json"
  make_archive "$root/rel.tar.gz" 0.1.2
}

deploy() { # 走真实脚本；环境变量由调用方以 KEY=VALUE 前缀传入
  local root="$WORK/app"
  env \
    PATH="$WORK/tools:$PATH" \
    APP_SUDO='' \
    RELEASE_ID="${RID:-abc123}" \
    RELEASE_ARCHIVE="${ARCHIVE:-$WORK/app/rel.tar.gz}" \
    APP_ROOT="$root" \
    APP_SERVICE=demo \
    APP_WORKER_SERVICE="${APP_WORKER_SERVICE:-demo-worker}" \
    APP_WORKER_EXPECTED_PROCESSORS="${APP_WORKER_EXPECTED_PROCESSORS:-15}" \
    APP_WORKER_READY_TIMEOUT_SECONDS="${APP_WORKER_READY_TIMEOUT_SECONDS:-3}" \
    APP_ENV_FILE="${ENV_FILE:-$root/app.env}" \
    APP_HEALTHCHECK_URL="${HC:-file://$root/hc-ok.json}" \
    APP_HEALTHCHECK_TIMEOUT_SECONDS='2' \
    APP_KEEP_RELEASES='5' \
    RELEASE_REQUIRE_BACKUP=false \
    RELEASE_DRY_RUN="${RELEASE_DRY_RUN:-false}" \
    MOCK_SYSTEMCTL_LOG="${MOCK_SYSTEMCTL_LOG:-$WORK/systemctl.log}" \
    MOCK_WORKER_UNIT="${APP_WORKER_SERVICE:-demo-worker}" \
    MOCK_WORKER_MAINPID="${MOCK_WORKER_MAINPID:-4242}" \
    MOCK_WORKER_READY_MODE="${MOCK_WORKER_READY_MODE:-ready}" \
    MOCK_WORKER_INSTALLED="${MOCK_WORKER_INSTALLED:-1}" \
    MOCK_FAIL_WORKER_RESTART="${MOCK_FAIL_WORKER_RESTART:-0}" \
    MOCK_FAIL_WORKER_ACTIVE="${MOCK_FAIL_WORKER_ACTIVE:-0}" \
    PRINT_AGENT_LATEST_VERSION="${EXPECT_VERSION:-0.1.1}" \
    bash "$SCRIPT"
}

count_in_file() { # $1=文件 $2=固定字符串出现次数（文件不存在或 0 次均返回 0）
  if [ -f "$1" ]; then
    grep -Fxc "$2" "$1" || true
  else
    echo 0
  fi
}

echo '── 用例 1：同一 SHA 重发 + 参数校验失败，旧版本原样保留'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
make_archive "$WORK/app/rel.tar.gz" 0.1.2
EXE_BEFORE="$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-win64.exe")"
ZIP_BEFORE="$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-macos-app.zip")"
ARCHIVE="$WORK/app/rel.tar.gz" ENV_FILE="$WORK/app/does-not-exist.env" deploy >"$WORK/1.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass '脚本以非 0 退出' || bad '脚本本应失败却返回 0'
assert_dir "$WORK/app/releases/abc123" '旧发布目录仍在'
assert_link "$WORK/app/current" 'current 仍是软链'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'current 仍指向旧发布目录'
assert_same "$EXE_BEFORE" "$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-win64.exe")" '旧 Windows 包未被删除或替换'
assert_same "$ZIP_BEFORE" "$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-macos-app.zip")" '旧 macOS 包未被删除或替换'
assert_same 'abc123' "$(ls "$WORK/app/releases")" '没有留下多余的发布目录'

echo '── 用例 2：依赖安装失败'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" fail ok
RID=dead01 deploy >"$WORK/2.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass '安装失败时脚本非 0 退出' || bad '安装失败被吞掉'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'current 未被切换'
assert_same 'abc123' "$(ls "$WORK/app/releases")" '半成品目录已清理'

echo '── 用例 3：健康检查失败后回滚到拆分前旧版本，旧包不变且 worker 被停止（由旧 HTTP 消费）'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
EXE_BEFORE="$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-win64.exe")"
ZIP_BEFORE="$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-macos-app.zip")"
rm -f "$WORK/systemctl.log"
HC="file://$WORK/app/hc-bad.json" RID=dead02 deploy >"$WORK/3.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass '健康检查失败时脚本非 0 退出' || bad '健康检查失败被判成功'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'current 已回滚到旧版本'
assert_same "$EXE_BEFORE" "$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-win64.exe")" '回滚后旧 Windows 包不变'
assert_same "$ZIP_BEFORE" "$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-macos-app.zip")" '回滚后旧 macOS 包不变'
assert_same '1' "$(count_in_file "$WORK/systemctl.log" 'restart demo-worker')" '发布阶段重启 worker 1 次，回滚阶段未在旧目录上再 restart 它'
assert_same '1' "$(count_in_file "$WORK/systemctl.log" 'stop demo-worker')" '回滚到无 worker-main.js 的旧 release 时自动 stop worker'
assert_same '2' "$(count_in_file "$WORK/systemctl.log" 'restart demo')" '发布与回滚阶段 HTTP 各被重启 1 次（共 2 次）'

echo '── 用例 4：旧版 current 是实体目录 + 建链失败'
init_app "$WORK/app" 0.1.1
rm -f "$WORK/app/current"
cp -a "$WORK/app/releases/abc123" "$WORK/app/current"
make_tools "$WORK/tools" ok fail
RID=dead03 deploy >"$WORK/4.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass '建链失败时脚本非 0 退出' || bad '建链失败被吞掉'
# 先确认确实走到了「移走旧实体目录」这一步，否则本用例会变成假绿
if grep -q 'current 原为真实目录' "$WORK/4.log"; then pass '旧实体目录已被移走备份'; else bad '未走到实体目录切换分支'; fi
if grep -q '已恢复原 current 实体目录' "$WORK/4.log"; then pass '退出清理恢复了实体 current'; else bad '退出清理没有恢复实体 current'; fi
assert_not_link "$WORK/app/current" '实体 current 被搬回（不是悬空链接）'

echo '── 用例 5：旧布局只有 Windows 包，新产物两份齐全'
init_app "$WORK/app" 0.1.1
mkdir -p "$WORK/app/shared/print-agent"
printf 'exe-legacy' >"$WORK/app/shared/print-agent/print-agent-win64.exe"
make_tools "$WORK/tools" ok ok
make_archive "$WORK/app/full.tar.gz" 0.1.2
RID=fab5c1 deploy >"$WORK/5.log" 2>&1
status=$?
[ "$status" -eq 0 ] && pass '完整新包未被不完整旧布局阻断' || {
  bad "完整新包被旧布局阻断：$(grep -m1 '✗ 阶段' "$WORK/5.log")"
}
assert_dir "$WORK/app/releases/fab5c1" '新发布目录已创建'

echo '── 用例 6：同一 SHA 重发坏包（版本与配置不一致）'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
make_archive "$WORK/app/bad.tar.gz" 0.1.9
EXE_BEFORE="$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-win64.exe")"
ZIP_BEFORE="$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-macos-app.zip")"
EXPECT_VERSION=0.1.2 RID=abc123 ARCHIVE="$WORK/app/bad.tar.gz" deploy >"$WORK/6.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass '坏包被拒绝' || bad '坏包被接受'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'current 仍指向旧发布目录'
assert_same "$EXE_BEFORE" "$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-win64.exe")" '旧 Windows 包 SHA-256 不变'
assert_same "$ZIP_BEFORE" "$(sha_of "$WORK/app/releases/abc123/public/print-agent/print-agent-macos-app.zip")" '旧 macOS 包 SHA-256 不变'
assert_same 'abc123' "$(ls "$WORK/app/releases")" '失败的新目录已清理'

echo '── 用例 7：正常路径 HTTP 与队列 worker 两个 unit 都被重启，worker 通过当前 MainPID 就绪门禁'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
rm -f "$WORK/systemctl.log"
RID=dead07 deploy >"$WORK/7.log" 2>&1
status=$?
[ "$status" -eq 0 ] && pass '双服务正常发布返回 0' || bad "双服务正常发布被误判失败：$(grep -m1 '✗' "$WORK/7.log")"
assert_same '1' "$(count_in_file "$WORK/systemctl.log" 'restart demo')" 'HTTP 服务被 restart 恰好 1 次'
assert_same '1' "$(count_in_file "$WORK/systemctl.log" 'restart demo-worker')" '队列 worker 服务被 restart 恰好 1 次'
assert_same '1' "$(count_in_file "$WORK/systemctl.log" 'is-active --quiet demo')" 'HTTP 服务通过 is-active 校验'
WORKER_ACTIVE_CHECKS="$(count_in_file "$WORK/systemctl.log" 'is-active --quiet demo-worker')"
[ "$WORKER_ACTIVE_CHECKS" -ge 2 ] && pass "队列 worker 通过 is-active 与就绪轮询（is-active 共 ${WORKER_ACTIVE_CHECKS} 次）" || bad "队列 worker is-active 校验次数异常：${WORKER_ACTIVE_CHECKS}"
if grep -q '队列消费服务已就绪：unit=demo-worker MainPID=4242 processors=15' "$WORK/7.log"; then pass 'worker 就绪门禁匹配当前 MainPID 的 processors=15 日志'; else bad 'worker 就绪门禁未通过却未报预期就绪日志'; fi

echo '── 用例 8：worker unit 未安装时发布中止且不误判成功、不重启任何服务'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
rm -f "$WORK/systemctl.log"
MOCK_WORKER_INSTALLED=0 RID=dead08 deploy >"$WORK/8.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass 'unit 缺失时脚本非 0 退出' || bad 'unit 缺失被误判发布成功'
if grep -q '队列消费服务 purelyprofit-worker.service 未安装' "$WORK/8.log"; then pass '输出明确的 unit 未安装阻断提示'; else bad "缺少 unit 未安装提示：$(cat "$WORK/8.log")"; fi
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'unit 缺失时 current 未切走'
assert_same 'abc123' "$(ls "$WORK/app/releases")" 'unit 缺失时未留下半成品发布目录'
assert_same '0' "$(count_in_file "$WORK/systemctl.log" 'restart demo')" 'unit 缺失时 HTTP 未被重启'

echo '── 用例 9a：HTTP 重启成功但 worker restart 失败，进入回滚并重启两个服务（回滚目标含 worker-main.js）'
init_app "$WORK/app" 0.1.1
mkdir -p "$WORK/app/releases/abc123/dist/src"
printf 'x' >"$WORK/app/releases/abc123/dist/src/worker-main.js"
make_tools "$WORK/tools" ok ok
rm -f "$WORK/systemctl.log"
MOCK_FAIL_WORKER_RESTART=1 RID=dead09 deploy >"$WORK/9a.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass 'worker restart 失败时脚本非 0 退出' || bad 'worker restart 失败被误判成功'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'worker restart 失败后 current 回滚到旧版本'
assert_same '2' "$(count_in_file "$WORK/systemctl.log" 'restart demo')" '回滚后 HTTP 服务共被 restart 2 次（发布 1 + 回滚 1）'
assert_same '2' "$(count_in_file "$WORK/systemctl.log" 'restart demo-worker')" '回滚阶段也重启队列 worker（共 2 次）'
if grep -q 'systemctl restart demo demo-worker' "$WORK/9a.log"; then pass '回滚失败提示包含 HTTP 与 worker 两个服务名'; else bad '回滚失败提示缺少双服务恢复指引'; fi

echo '── 用例 9b：worker restart 成功但 is-active 失败，进入回滚并重启两个服务（回滚目标含 worker-main.js）'
init_app "$WORK/app" 0.1.1
mkdir -p "$WORK/app/releases/abc123/dist/src"
printf 'x' >"$WORK/app/releases/abc123/dist/src/worker-main.js"
make_tools "$WORK/tools" ok ok
rm -f "$WORK/systemctl.log"
APP_WORKER_READY_TIMEOUT_SECONDS=1 MOCK_FAIL_WORKER_ACTIVE=1 RID=dead0b deploy >"$WORK/9b.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass 'worker is-active 失败时脚本非 0 退出' || bad 'worker is-active 失败被误判成功'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'worker is-active 失败后 current 回滚到旧版本'
assert_same '2' "$(count_in_file "$WORK/systemctl.log" 'restart demo')" '回滚后 HTTP 服务被重启'
assert_same '2' "$(count_in_file "$WORK/systemctl.log" 'restart demo-worker')" '回滚后队列 worker 服务被重启'

echo '── 用例 10：dry-run 下 worker unit 缺失只提示不阻断，且不执行真实 restart'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
rm -f "$WORK/systemctl.log"
MOCK_WORKER_INSTALLED=0 RELEASE_DRY_RUN=true RID=dead10 deploy >"$WORK/10.log" 2>&1
status=$?
[ "$status" -eq 0 ] && pass 'dry-run 下 unit 缺失不硬阻断且返回 0' || bad "dry-run 被错误阻断：$(cat "$WORK/10.log")"
if grep -q 'demo.*demo-worker\|demo-worker' "$WORK/10.log"; then pass 'dry-run 日志包含 HTTP 与 worker 两个服务名'; else bad 'dry-run 日志未打印两个服务名'; fi
assert_same '0' "$(count_in_file "$WORK/systemctl.log" 'restart demo')" 'dry-run 未执行真实 HTTP restart'
assert_same '0' "$(count_in_file "$WORK/systemctl.log" 'restart demo-worker')" 'dry-run 未执行真实 worker restart'
if grep -q 'processors=15' "$WORK/10.log"; then pass 'dry-run 日志回显队列就绪检查计划'; else bad 'dry-run 日志未体现队列就绪检查'; fi

echo '── 用例 11：worker is-active 通过但始终无就绪日志（卡死/崩溃循环），判发布失败并回滚'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
rm -f "$WORK/systemctl.log"
MOCK_WORKER_READY_MODE=never APP_WORKER_READY_TIMEOUT_SECONDS=2 RID=dead11 deploy >"$WORK/11.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass 'worker 永不就绪时脚本非 0 退出（未被 is-active 骗过）' || bad 'worker 未就绪被误判发布成功'
if grep -q '未完成 15 个消费者就绪' "$WORK/11.log"; then pass '失败原因明确指向队列消费者未就绪'; else bad "缺少未就绪失败说明：$(cat "$WORK/11.log")"; fi
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" 'worker 未就绪失败后 current 回滚到旧版本'
assert_same '1' "$(count_in_file "$WORK/systemctl.log" 'stop demo-worker')" '回滚到拆分前旧 release 时 worker 被停止而非留着空转'

echo '── 用例 12：journal 只有旧 PID 的 processors=15 日志，当前 MainPID 未就绪不误判'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
MOCK_WORKER_READY_MODE=stale APP_WORKER_READY_TIMEOUT_SECONDS=2 RID=dead12 deploy >"$WORK/12.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass '只有旧 PID 就绪日志时脚本非 0 退出（未把历史日志当本次就绪）' || bad '陈旧 PID 日志导致误判发布成功'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" '陈旧日志场景失败后 current 回滚到旧版本'

echo '── 用例 13：worker 日志处理器数量不足（processors=14）时不放行，超时判失败并回滚'
init_app "$WORK/app" 0.1.1
make_tools "$WORK/tools" ok ok
MOCK_WORKER_READY_MODE=wrong-count APP_WORKER_READY_TIMEOUT_SECONDS=2 RID=dead13 deploy >"$WORK/13.log" 2>&1
status=$?
[ "$status" -ne 0 ] && pass 'processors=14 时脚本非 0 退出（严格核对处理器数）' || bad '处理器数量不足被误判发布成功'
assert_same "$(cd "$WORK/app/releases/abc123" && pwd -P)" "$(readlink -f "$WORK/app/current")" '数量不足失败后 current 回滚到旧版本'

echo
if [ "$failures" -eq 0 ]; then
  echo '全部回归用例通过'
  exit 0
fi
echo "存在 ${failures} 项失败"
exit 1
