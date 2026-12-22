#!/usr/bin/env bash
# S11 空间套餐真实库验收入口：重建隔离库 → 应用全部迁移 → 运行 S11 真实库自动化用例。
# 用法：bash scripts/s11-space-package-db-tests.sh
# 可选：S11_DATABASE_URL=postgresql://user@localhost:5432/purelyprofit_s11?schema=public
set -euo pipefail
cd "$(dirname "$0")/.."

. ./scripts/pg-env.sh

TARGET_URL="${S11_DATABASE_URL:-postgresql://$(whoami)@localhost:5432/purelyprofit_s11?schema=public}"
DB_NAME=$(node -e "const u=new URL(process.argv[1]); console.log(decodeURIComponent(u.pathname.replace(/^\//, '')))" "$TARGET_URL")
case "$DB_NAME" in
  *s11*) ;;
  *)
    echo "[s11] 只允许操作库名包含 s11 的隔离库，当前为：$DB_NAME" >&2
    exit 1
    ;;
esac

ADMIN_URL=$(node -e "const u=new URL(process.argv[1]); u.search=''; u.pathname='/postgres'; console.log(u.toString())" "$TARGET_URL")
psql "$ADMIN_URL" -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$DB_NAME\" WITH (FORCE)" \
  -c "CREATE DATABASE \"$DB_NAME\""

DATABASE_URL="$TARGET_URL" pnpm exec prisma migrate deploy

S11_DATABASE_URL="$TARGET_URL" node --experimental-vm-modules node_modules/jest/bin/jest.js \
  --config ./test/jest-e2e.json --runInBand s11-space-package
