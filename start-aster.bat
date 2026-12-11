@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

where cargo >nul 2>nul
if errorlevel 1 (
  echo [Aster] cargo not found in PATH. Please install Rust toolchain first.
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo [Aster] node not found in PATH. Please install Node.js 24+ first.
  pause
  exit /b 1
)

cargo run --manifest-path apps\launcher\Cargo.toml -- %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [Aster] Launcher exited with error code %EXIT_CODE%.
  pause
  exit /b %EXIT_CODE%
)
