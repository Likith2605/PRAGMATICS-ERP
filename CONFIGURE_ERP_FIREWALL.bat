@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%scripts\configure-erp-firewall.ps1"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
  echo.
  echo Firewall configuration failed or was cancelled. No success is assumed.
) else (
  echo.
  echo Firewall configuration completed.
)
pause
exit /b %RESULT%
