#!/usr/bin/env bash
# Builds a standalone Windows distribution.
#
#   ./packaging/build-windows.sh
#
# The output is a folder plus a zip that contains only what the proxy needs to
# run: src/, package.json, the launcher batch files, the README and the licence.
# Nothing from the developer's machine is copied: no state, no keys, no logs,
# no personal paths.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$SRC/dist/windows"
PKG="$OUT/infinall-proxy"

VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SRC/package.json" | head -n1)"
[ -n "$VERSION" ] || { echo "cannot read version from package.json" >&2; exit 1; }

echo "building Windows bundle for $VERSION"

rm -rf "$OUT"
mkdir -p "$PKG"

# --- application ---------------------------------------------------------
cp -a "$SRC/src" "$PKG/src"
cp -a "$SRC/package.json" "$PKG/package.json"

# --- launchers -----------------------------------------------------------
cp -a "$SRC/windows/start.bat" "$PKG/start.bat"
cp -a "$SRC/windows/start-background.bat" "$PKG/start-background.bat"
# The startup guard is part of the application surface: it holds the port
# check, the stale-instance replacement and the runtime probe that keep a
# Windows install from silently serving an old build.
cp -a "$SRC/windows/preflight.js" "$PKG/preflight.js"

# --- docs ----------------------------------------------------------------
cp -a "$SRC/README.md" "$PKG/README.md"
cp -a "$SRC/LICENSE" "$PKG/LICENSE"

# --- make the package.json installable without a private flag ------------
sed -i 's/"private": true,/"private": false,/' "$PKG/package.json"

# --- a short readme next to the launcher --------------------------------
cat > "$PKG/START-HERE.txt" <<'TXT'
Infinall Proxy for Windows
==========================

Double-click start.bat.

On the first run it checks for a Node.js that can actually run this build. If
none is found, it downloads a portable copy into a "node" folder next to this
file. Nothing is installed system-wide and no administrator rights are needed.

The panel opens automatically at http://127.0.0.1:8787/panel

Your data (accounts, keys, logs) lives in:
    %APPDATA%\infinall-proxy

If an older copy of the proxy is still running from another folder, the
launcher stops it and starts this one, so the panel always shows this version.

To keep it running in the background after closing the window, use
start-background.bat instead. Stop it again with:
    start-background.bat stop

Requirements: Windows 10 or newer, 64-bit, and an internet connection on the
first run only.
TXT

# --- guard: refuse to ship anything personal ----------------------------
echo "scanning for personal data..."
BAD=0
if grep -rIlE "/home/[a-z]+|/media/[a-z]+|infosaman|@gmail\.com|refresh_token=[A-Za-z0-9]|github_pat_" "$PKG" 2>/dev/null; then
  echo "ERROR: personal data found in the bundle (listed above)" >&2
  BAD=1
fi
if find "$PKG" -name "state.json" -o -name "*.jsonl" -o -name ".env" | grep -q .; then
  echo "ERROR: runtime state or logs found in the bundle" >&2
  BAD=1
fi
[ "$BAD" = 0 ] || exit 1
echo "clean"

# --- zip -----------------------------------------------------------------
ZIP="$OUT/infinall-proxy_${VERSION}_windows.zip"
rm -f "$ZIP"
( cd "$OUT" && zip -qr "$(basename "$ZIP")" infinall-proxy )

echo
echo "built: $ZIP"
ls -lh "$ZIP" | awk '{print "size :", $5}'
echo
echo "contents:"
( cd "$PKG" && find . -type f | sort | sed 's/^/  /' )
