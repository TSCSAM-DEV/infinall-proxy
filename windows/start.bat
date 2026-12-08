@echo off
setlocal EnableDelayedExpansion
title Infinall Proxy

REM ---------------------------------------------------------------------------
REM  Infinall Proxy - Windows starter
REM
REM  Runs the proxy with no installation. If a usable Node.js is missing it
REM  downloads a portable copy into this folder, so nothing is installed
REM  system-wide and no administrator rights are needed.
REM
REM  Two Windows-only failures look exactly like "the task finished before the
REM  result arrived", so both are handled before the proxy starts:
REM
REM    1. An older copy of the proxy still running from another folder. The new
REM       copy then cannot bind the port, the browser opens the old panel, and
REM       the old behaviour never goes away however often the new zip is run.
REM       On Linux apt stops the service first, which is why the same code
REM       behaves correctly there.
REM
REM    2. A Node.js that reports 20 but lacks AbortSignal.any (20.0 - 20.2).
REM       Every reply then dies mid-answer and the stream ends as an empty turn
REM       plus [DONE] with no finish_reason, which a client reports as a
REM       completed task. The runtime is probed for the features the proxy
REM       uses, never for its version number.
REM ---------------------------------------------------------------------------

cd /d "%~dp0"

set "NODE_DIR=%~dp0node"
set "NODE_EXE=%NODE_DIR%\node.exe"
set "NODE_VERSION=22.11.0"
set "DATA_DIR=%APPDATA%\infinall-proxy"
set "PORT=8787"
set "PANEL=http://127.0.0.1:%PORT%/panel"

echo.
echo   Infinall Proxy
echo   --------------
echo.

REM --- 1. find a runtime that can actually run the proxy --------------------
set "NODE_CMD="

if exist "%NODE_EXE%" (
  "%NODE_EXE%" "%~dp0preflight.js" --probe >nul 2>nul
  if not errorlevel 1 (
    set "NODE_CMD=%NODE_EXE%"
    goto :node_ready
  )
  echo   The bundled Node.js cannot run this version; fetching a fresh copy.
  rmdir /s /q "%NODE_DIR%" >nul 2>nul
)

where node >nul 2>nul
if not errorlevel 1 (
  node "%~dp0preflight.js" --probe >nul 2>nul
  if not errorlevel 1 (
    set "NODE_CMD=node"
    goto :node_ready
  )
  echo   The system Node.js is too old or incomplete; a portable copy is used.
)

REM --- 2. no usable Node.js: fetch a portable copy -------------------------
echo   Downloading a portable Node.js %NODE_VERSION%...
echo   This happens once and needs an internet connection.
echo.

set "ZIP=%TEMP%\infinall-node.zip"
set "URL=https://nodejs.org/dist/v%NODE_VERSION%/node-v%NODE_VERSION%-win-x64.zip"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "Write-Host '   downloading Node.js %NODE_VERSION%...';" ^
  "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" ^
  "Invoke-WebRequest -Uri '%URL%' -OutFile '%ZIP%' -UseBasicParsing;" ^
  "Write-Host '   extracting...';" ^
  "Expand-Archive -Path '%ZIP%' -DestinationPath '%TEMP%\infinall-node' -Force;" ^
  "New-Item -ItemType Directory -Force -Path '%NODE_DIR%' | Out-Null;" ^
  "Copy-Item '%TEMP%\infinall-node\node-v%NODE_VERSION%-win-x64\node.exe' -Destination '%NODE_DIR%' -Force;" ^
  "Remove-Item '%ZIP%' -Force -ErrorAction SilentlyContinue;" ^
  "Remove-Item '%TEMP%\infinall-node' -Recurse -Force -ErrorAction SilentlyContinue"

if not exist "%NODE_EXE%" (
  echo.
  echo   Download failed.
  echo.
  echo   Install Node.js 22 or newer from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

set "NODE_CMD=%NODE_EXE%"
echo   Portable Node.js ready.

:node_ready

REM --- 3. reconcile with any copy already running --------------------------
REM  exit 0 = port free, start the proxy
REM  exit 1 = this exact version is already running, just open the panel
REM  exit 2 = the port is held by something else, or it would not free up
set "HOST=127.0.0.1"
set "INFPROXY_DATA=%DATA_DIR%"
if not exist "%DATA_DIR%" mkdir "%DATA_DIR%" >nul 2>nul

"%NODE_CMD%" "%~dp0preflight.js"
set "PREP=!errorlevel!"

if "!PREP!"=="1" (
  echo   This version is already running. Opening the panel.
  "%NODE_CMD%" "%~dp0preflight.js" --open-panel
  if errorlevel 1 pause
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

echo.
echo   Starting on port %PORT% ...
echo   Data folder: %DATA_DIR%
echo.

REM  The panel opens only once this exact build answers /health, so the browser
REM  can never land on a different version running on the same port. It runs
REM  hidden: this window's console is the proxy's own output.
start "" /min "%NODE_CMD%" "%~dp0preflight.js" --open-panel

"%NODE_CMD%" "%~dp0src\index.js"

echo.
echo   The proxy stopped.
echo.
pause
exit /b 0
