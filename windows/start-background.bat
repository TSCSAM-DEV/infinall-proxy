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
set "HOST=127.0.0.1"
set "INFPROXY_DATA=%DATA_DIR%"

REM --- resolve a runtime first: stop needs it too --------------------------
set "NODE_CMD="

if exist "%NODE_EXE%" (
  "%NODE_EXE%" "%~dp0preflight.js" --probe >nul 2>nul
  if not errorlevel 1 set "NODE_CMD=%NODE_EXE%"
)

if not defined NODE_CMD (
  where node >nul 2>nul
  if not errorlevel 1 (
    node "%~dp0preflight.js" --probe >nul 2>nul
    if not errorlevel 1 set "NODE_CMD=node"
  )
)

if not defined NODE_CMD (
  echo   No Node.js that can run this version was found.
  echo   Run start.bat once; it fetches a portable copy.
  pause
  exit /b 1
)

if /i "%~1"=="stop" goto :stop

REM --- never stack a second copy on top of a running one --------------------
"%NODE_CMD%" "%~dp0preflight.js"
set "PREP=!errorlevel!"

if "!PREP!"=="1" (
  echo   This version is already running. Opening the panel.
  REM  Foreground on purpose: --open-panel waits until this build answers and
  REM  prints what happened, which is the only visible diagnostic if the panel
  REM  never comes up.
  "%NODE_CMD%" "%~dp0preflight.js" --open-panel
  exit /b 0
)

if not "!PREP!"=="0" (
  echo.
  echo   Port %PORT% is in use by another program.
  echo   Close that program, then run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%" >nul 2>nul

echo   Starting the proxy in the background...

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$env:HOST='%HOST%';" ^
  "$env:INFPROXY_DATA='%DATA_DIR%';" ^
  "$env:PORT='%PORT%';" ^
  "Start-Process -FilePath '%NODE_CMD%' -ArgumentList '\"%~dp0src\index.js\"' -WindowStyle Hidden"

REM  Wait for this exact build before opening a browser, so a failed start
REM  shows its reason here instead of quietly opening the old panel.
"%NODE_CMD%" "%~dp0preflight.js" --open-panel
if errorlevel 1 (
  echo.
  echo   The proxy did not start. Run start.bat to see why.
  echo.
  pause
  exit /b 1
)

echo   Running. Panel: http://127.0.0.1:%PORT%/panel
echo   Stop it with: start-background.bat stop
exit /b 0

:stop
echo   Stopping the proxy...
REM  Stopping is decided by whichever process holds the port, never by command
REM  line: an unrelated node program that also happens to run src/index.js must
REM  not be touched.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$env:PORT='%PORT%';" ^
  "& '%NODE_CMD%' '%~dp0preflight.js' --stop"
echo   Done.
exit /b 0
