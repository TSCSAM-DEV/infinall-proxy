@echo off
setlocal EnableDelayedExpansion
title Infinall Proxy

REM ---------------------------------------------------------------------------
REM  Infinall Proxy - Windows starter
REM
REM  Runs the proxy with no installation. If Node.js is missing it downloads a
REM  portable copy into this folder, so nothing is installed system-wide and no
REM  administrator rights are needed.
REM ---------------------------------------------------------------------------

cd /d "%~dp0"

set "NODE_DIR=%~dp0node"
set "NODE_EXE=%NODE_DIR%\node.exe"
set "NODE_VERSION=22.11.0"
set "DATA_DIR=%APPDATA%\infinall-proxy"
set "PORT=8787"

echo.
echo   Infinall Proxy
echo   --------------
echo.

REM --- 1. find a usable Node.js ---------------------------------------------
set "NODE_CMD="

if exist "%NODE_EXE%" (
  set "NODE_CMD=%NODE_EXE%"
  goto :node_ready
)

where node >nul 2>nul
if not errorlevel 1 (
  for /f "delims=" %%v in ('node --version 2^>nul') do set "SYSVER=%%v"
  REM The proxy needs Node 20 or newer. An older system Node would fail with
  REM a syntax error deep in the startup, so check the major version here.
  set "MAJOR=!SYSVER:v=!"
  for /f "tokens=1 delims=." %%m in ("!MAJOR!") do set "MAJOR=%%m"
  if !MAJOR! GEQ 20 (
    echo   Found system Node.js !SYSVER!
    set "NODE_CMD=node"
    goto :node_ready
  )
  echo   System Node.js !SYSVER! is too old; a portable copy will be used.
)

REM --- 2. no Node.js: fetch a portable copy --------------------------------
echo   Node.js was not found. Downloading a portable copy...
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
  echo   Install Node.js manually from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

set "NODE_CMD=%NODE_EXE%"
echo   Portable Node.js ready.

:node_ready

REM --- 3. first-run data folder --------------------------------------------
if not exist "%DATA_DIR%" mkdir "%DATA_DIR%" >nul 2>nul

REM --- 4. start the proxy ---------------------------------------------------
echo.
echo   Starting the proxy on port %PORT% ...
echo   Data folder: %DATA_DIR%
echo.

set "HOST=127.0.0.1"
set "INFPROXY_DATA=%DATA_DIR%"

REM Open the panel a few seconds after the server comes up, in the background.
start "" /min cmd /c "timeout /t 4 >nul & start http://127.0.0.1:%PORT%/panel"

"%NODE_CMD%" "%~dp0src\index.js"

echo.
echo   The proxy stopped.
echo.
pause
