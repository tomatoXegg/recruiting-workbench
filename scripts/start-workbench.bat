@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0\.."

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 22 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)

echo 正在启动简历初筛工作台，浏览器将自动打开...
node web/server/index.mjs --open
pause
