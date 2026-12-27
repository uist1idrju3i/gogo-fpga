#!/usr/bin/env bash
# vendor/zstd と同じ版の zstd CLI を作り、置き場所を標準出力に表示する。
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/build/zstd-cli"

rm -rf "$out"
mkdir -p "$out/bin"
cp -R "$root/vendor/zstd/lib" "$root/vendor/zstd/programs" "$out/"
make -C "$out/programs" -j"$(nproc)" HAVE_ZLIB=0 HAVE_LZMA=0 HAVE_LZ4=0 zstd >&2
cp "$out/programs/zstd" "$out/bin/zstd"
printf '%s\n' "$out/bin"
