@echo off
setlocal EnableDelayedExpansion
title Infinall Proxy - background

REM ---------------------------------------------------------------------------
REM  Same as start.bat, but keeps the proxy running in the background after the
REM  window closes, and can stop it again. Useful for a machine that is always
REM  on.
REM
REM    start-background.bat        start the proxy
REM    start-background.bat stop   stop it
REM ---------------------------------------------------------------------------

cd /d "%~dp0"

set "NODE_DIR=%~dp0node"
set "NODE_EXE=%NODE_DIR%\node.exe"
set "DATA_DIR=%APPDATA%\infinall-proxy"
set "PORT=8787"

if /i "%~1"=="stop" goto :stop

REM --- reuse the starter's dependency check --------------------------------
if exist "%NODE_EXE%" (
  set "NODE_CMD=%NODE_EXE%"
) else (
  where node >nul 2>nul
  if errorlevel 1 (
    echo   Node.js is missing. Run start.bat once to fetch it.
    pause
    exit /b 1
  )
  set "NODE_CMD=node"
)

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%" >nul 2>nul

echo   Starting the proxy in the background...
set "HOST=127.0.0.1"
set "INFPROXY_DATA=%DATA_DIR%"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$env:HOST='127.0.0.1';" ^
  "$env:INFPROXY_DATA='%DATA_DIR%';" ^
  "Start-Process -FilePath '%NODE_CMD%' -ArgumentList '\"%~dp0src\index.js\"' -WindowStyle Hidden;" ^
  "Start-Sleep -Seconds 2;" ^
  "Start-Process 'http://127.0.0.1:%PORT%/panel'"

echo   Running. Panel: http://127.0.0.1:%PORT%/panel
echo   Stop it with: start-background.bat stop
exit /b 0

:stop
echo   Stopping the proxy...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" |" ^
  "Where-Object { $_.CommandLine -like '*infinall-proxy*src*index.js*' } |" ^
  "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo   Done.
exit /b 0
