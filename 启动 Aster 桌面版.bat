@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [Aster] 未找到 Node.js，请先安装 Node 24+。
  pause
  exit /b 1
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [Aster] 未找到 Electron，请先在项目根目录执行 npm install。
  pause
  exit /b 1
)

if not exist "dist-desktop\worker.mjs" (
  echo [Aster] 首次启动，正在构建桌面资源，约 10 秒...
  call npm run build:desktop
  if errorlevel 1 (
    echo [Aster] 构建失败，请检查上方输出。
    pause
    exit /b 1
  )
)

if not exist "node_modules\electron\dist\ZooWorld.exe" (
  if exist "scripts\brand-desktop-runtime.mjs" call node scripts\brand-desktop-runtime.mjs >nul 2>nul
)

echo [Aster] 启动桌面版...
if exist "node_modules\electron\dist\ZooWorld.exe" (
  "node_modules\electron\dist\ZooWorld.exe" .
) else (
  "node_modules\electron\dist\electron.exe" .
)
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [Aster] 桌面版已退出，错误码 %EXIT_CODE%。
  pause
  exit /b %EXIT_CODE%
)
