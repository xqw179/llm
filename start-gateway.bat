@echo off
setlocal

set "PROJECT_DIR=%~dp0"
set "VBS_LAUNCHER=%PROJECT_DIR%scripts\start.vbs"
set "WSCRIPT=%SystemRoot%\System32\wscript.exe"

if not exist "%VBS_LAUNCHER%" (
  echo ERROR: Cannot find "%VBS_LAUNCHER%".
  pause
  exit /b 1
)

if not exist "%WSCRIPT%" (
  echo ERROR: Windows Script Host was not found.
  pause
  exit /b 1
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%scripts\health-check.ps1" -WaitSeconds 0 >nul 2>nul
if not errorlevel 1 (
  echo Gateway and sidecars are already healthy.
  pause
  exit /b 0
)

"%WSCRIPT%" "%VBS_LAUNCHER%"
if errorlevel 1 (
  echo ERROR: Could not submit the gateway startup command.
  pause
  exit /b 1
)

echo Gateway startup command submitted.
echo Check logs\startup.log and logs\health.log for the result.
pause
endlocal
