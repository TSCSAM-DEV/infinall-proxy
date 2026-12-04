#!/usr/bin/env bash
# Builds a .deb for infinall-proxy.
#
#   ./packaging/build-deb.sh              bundle a Node runtime (default)
#   ./packaging/build-deb.sh --no-node    depend on the system nodejs instead
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PKG="$SRC/packaging"
OUT="$SRC/dist"
ROOT="$OUT/root"
NODE_VERSION="22.11.0"
BUNDLE_NODE=1

[ "${1:-}" = "--no-node" ] && BUNDLE_NODE=0

VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SRC/package.json" | head -n1)"
[ -n "$VERSION" ] || { echo "cannot read version from package.json" >&2; exit 1; }

rm -rf "$ROOT"
mkdir -p "$ROOT" "$OUT"

# --- application ---------------------------------------------------------
install -d "$ROOT/opt/infinall-proxy/bin"
cp -a "$SRC/src" "$ROOT/opt/infinall-proxy/src"
cp -a "$SRC/package.json" "$ROOT/opt/infinall-proxy/package.json"
install -m 0755 "$PKG/run" "$ROOT/opt/infinall-proxy/bin/run"

install -d "$ROOT/usr/share/doc/infinall-proxy"
cp -a "$SRC/README.md" "$ROOT/usr/share/doc/infinall-proxy/README.md"
cp -a "$SRC/LICENSE" "$ROOT/usr/share/doc/infinall-proxy/copyright"

install -d "$ROOT/usr/bin"
install -m 0755 "$PKG/infinall-proxy.cli" "$ROOT/usr/bin/infinall-proxy"

install -d "$ROOT/lib/systemd/system"
install -m 0644 "$PKG/infinall-proxy.service" "$ROOT/lib/systemd/system/infinall-proxy.service"

install -d "$ROOT/etc/infinall-proxy"
install -m 0644 "$PKG/infinall-proxy.env" "$ROOT/etc/infinall-proxy/infinall-proxy.env"

# --- optional bundled runtime -------------------------------------------
ARCH=all
NODEDEP=", nodejs (>= 20)"

if [ "$BUNDLE_NODE" = 1 ]; then
  ARCH=amd64
  NODEDEP=""
  TARBALL="node-v$NODE_VERSION-linux-x64.tar.xz"
  CACHE="$OUT/$TARBALL"
  if [ ! -f "$CACHE" ]; then
    curl -fL --retry 3 -o "$CACHE" "https://nodejs.org/dist/v$NODE_VERSION/$TARBALL"
  fi
  rm -rf "$OUT/node"
  mkdir -p "$OUT/node"
  tar -xJf "$CACHE" -C "$OUT/node" --strip-components=1
  install -d "$ROOT/opt/infinall-proxy/node/bin"
  # Only the interpreter is needed; the project has no dependencies to install.
  install -m 0755 "$OUT/node/bin/node" "$ROOT/opt/infinall-proxy/node/bin/node"
fi

# --- control metadata ----------------------------------------------------
install -d "$ROOT/DEBIAN"
SIZE="$(du -sk "$ROOT" | cut -f1)"
sed -e "s/@VERSION@/$VERSION/" \
    -e "s/@ARCH@/$ARCH/" \
    -e "s/@SIZE@/$SIZE/" \
    -e "s/@NODEDEP@/$NODEDEP/" \
    "$PKG/control.in" > "$ROOT/DEBIAN/control"

printf '/etc/infinall-proxy/infinall-proxy.env\n' > "$ROOT/DEBIAN/conffiles"

for s in postinst prerm postrm; do
  install -m 0755 "$PKG/$s" "$ROOT/DEBIAN/$s"
done

# --- build ---------------------------------------------------------------
DEB="$OUT/infinall-proxy_${VERSION}_${ARCH}.deb"
rm -f "$DEB"
dpkg-deb --build --root-owner-group "$ROOT" "$DEB"

echo
echo "built: $DEB"
ls -lh "$DEB" | awk '{print "size :", $5}'
dpkg-deb --info "$DEB" | sed -n '2,12p'
