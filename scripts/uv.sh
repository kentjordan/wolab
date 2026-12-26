#!/bin/sh
# Downloads uv, which goes into the app. It gets Python and all packages, so that wolab
# runs on a Mac with nothing else installed. Tauri runs this before it bundles the app.
set -e

version=0.12.16
sha256=b6e03fae61704b1aa622f12b792a69483e837b83068e44f4fd34f8a07a8f74a3

mkdir -p "$(dirname "$0")/../src-tauri/binaries"
cd "$(dirname "$0")/../src-tauri/binaries"
[ "$(./uv --version 2>/dev/null | cut -d' ' -f2)" = "$version" ] && exit 0

curl -fL "https://github.com/astral-sh/uv/releases/download/$version/uv-aarch64-apple-darwin.tar.gz" -o uv.tar.gz
echo "$sha256  uv.tar.gz" | shasum -a 256 -c
tar xzf uv.tar.gz --strip-components 1
rm uv.tar.gz
