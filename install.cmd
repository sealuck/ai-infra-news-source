@echo off
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js 24.14.1 or newer 24.x is required. See README.md.
  if "%~1"=="" pause
  exit /b 1
)
node "%~dp0scripts\start-workbench.mjs" %*
if not errorlevel 1 exit /b 0
if /i "%~1"=="" pause
exit /b 1
