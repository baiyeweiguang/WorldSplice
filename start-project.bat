@echo off
setlocal
set "ROOT=%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%ROOT%start-project.ps1" %*
if errorlevel 1 (
  echo.
  echo WorldSplice failed to start. Press any key to close.
  pause >nul
)
