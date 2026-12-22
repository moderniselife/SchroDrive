#!/bin/sh
# Builds the engine for a Docker architecture: build-for.sh <target> <this machine's> <output file>
set -e
case "$1" in
  amd64) target=x86_64-unknown-linux-gnu; gcc=x86_64-linux-gnu-gcc; packages="gcc-x86-64-linux-gnu libc6-dev-amd64-cross" ;;
  arm64) target=aarch64-unknown-linux-gnu; gcc=aarch64-linux-gnu-gcc; packages="gcc-aarch64-linux-gnu libc6-dev-arm64-cross" ;;
  *) echo "The torrent engine isn't built for $1" >&2; exit 1 ;;
esac
if [ "$1" != "$2" ]; then
  apt-get update
  # shellcheck disable=SC2086
  apt-get install -y --no-install-recommends $packages
  rustup target add "$target"
  export "CC_$(echo "$target" | tr - _)=$gcc"
  export "CARGO_TARGET_$(echo "$target" | tr a-z- A-Z_)_LINKER=$gcc"
fi
cargo build --release --locked --target "$target"
cp "target/$target/release/schrodrive-torrents" "$3"
