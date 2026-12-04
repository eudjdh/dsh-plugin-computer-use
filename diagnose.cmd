@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where pwsh >nul 2>nul
if errorlevel 1 (
  set "PS=powershell.exe"
) else (
  set "PS=pwsh.exe"
)
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0diagnose.ps1" %*
set "RC=%ERRORLEVEL%"
echo.
echo diagnose.ps1 exit code: %RC%
pause
exit /b %RC%
