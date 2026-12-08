@echo off
node "%~dp0scripts\start-workbench.mjs" %*
if not errorlevel 1 exit /b 0
if /i "%~1"=="" pause
exit /b 1
