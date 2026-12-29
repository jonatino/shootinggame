#!/usr/bin/env bash
# Ship the game to static hosting without giving CI credentials to the engine.
set -euo pipefail
cd "$(dirname "$0")/.."
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/build --remap-path-prefix=$PWD=/game"
cargo build --release --locked --target wasm32-unknown-unknown --bin proxy-climb
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
wasm-bindgen --target web --out-name game --no-typescript --out-dir "$work" \
    "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/proxy-climb.wasm"
mkdir -p dist
bun build "$work/game.js" --target browser --minify --outfile dist/game.js
cp "$work/game_bg.wasm" dist/
sed 's|./pkg/game.js|./dist/game.js|' web/index.html > index.html
