@echo off
where pwsh.exe >nul 2>nul
if errorlevel 1 (
  powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0run-daily-news.ps1" %*
) else (
  pwsh.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0run-daily-news.ps1" %*
)
if errorlevel 1 (
  if "%~1"=="" pause
  exit /b 1
)
