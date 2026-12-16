#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
scratch=${BRAIN_FIXTURE:-"$here/.brain-fixture"}
sha=ecb707b55a4cb451250d88df5a05d2fd9da8ac9c
if [[ ! -d "$scratch" ]]; then
  mkdir "$scratch"
  git -C "${1:?pass path to local chiselkit-sheet clone}" archive "$sha" | tar -xf - -C "$scratch"
  echo "$sha" > "$scratch/SOURCE"
fi
[[ $(<"$scratch/SOURCE") == "$sha" ]]
cd "$scratch"
export CARGO_PROFILE_RELEASE_LTO=true CARGO_PROFILE_RELEASE_PANIC=abort CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
export CARGO_PROFILE_RELEASE_OPT_LEVEL=z CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_STRIP=none
export RUSTFLAGS='--cfg getrandom_backend="unsupported" -Csymbol-mangling-version=v0'
export BINARYEN_CORES=1
test -f Cargo.lock || cp "$here/sheet/Cargo.lock" Cargo.lock
cmp Cargo.lock "$here/sheet/Cargo.lock"
cargo build -j1 --locked --release -p engine-wasm --target wasm32-unknown-unknown --no-default-features --features tier3_full,xlsx_io
flags=(--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals --enable-reference-types --enable-multivalue)
wasm-opt -g -Oz "${flags[@]}" target/wasm32-unknown-unknown/release/engine_wasm.wasm -o target/engine.named.wasm
wasm-opt --strip-debug "${flags[@]}" target/engine.named.wasm -o "$here/sheet/engine.wasm"
shasum -a 256 "$here/sheet/engine.wasm"
