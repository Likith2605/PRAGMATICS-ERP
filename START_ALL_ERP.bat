@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%scripts\start-all-erp.ps1" %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
  echo.
  echo Startup failed. Review the error above and the service logs under %LOCALAPPDATA%\Pragmatics1\ERP-startup\logs.
) else (
  echo.
  echo All requested services are ready.
)
pause
exit /b %RESULT%
