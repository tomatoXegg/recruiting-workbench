#!/bin/bash
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js 22 或更高版本：https://nodejs.org/"
  read -r -p "按回车键退出..."
  exit 1
fi

echo "正在启动简历初筛工作台，浏览器将自动打开..."
node web/server/index.mjs --open
