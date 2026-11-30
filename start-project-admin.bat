@echo off
setlocal
set "ROOT=%~dp0"
rem Double-click with no arguments to discover and initialize every world.
rem Optional advanced usage: start-project-admin.bat world-a world-b

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%ROOT%start-project-admin.ps1" %*
if errorlevel 1 (
  echo.
  echo WorldSplice administrator startup failed.
  pause >nul
)
