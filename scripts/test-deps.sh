#!/bin/bash
set -euo pipefail
brain=$(cd "$(dirname "$0")/.." && pwd)
scratch=${BRAIN_FIXTURE:-"$brain/.brain-fixture"}
repo=$(cd "${1:?pass local Sheet path}" && pwd)
export CARGO_BUILD_JOBS=1 BINARYEN_CORES=1
cd "$scratch"
check() {
  python3 -c 'from shutil import disk_usage; assert disk_usage(".").free >= 1500*1024**2, "less than 1500 MiB free"'
}
for driver in oracle reference; do
  check
  CARGO_TARGET_DIR="$scratch/tools" cargo build --quiet --locked --release --manifest-path "crates/diff-harness/m11/$driver/Cargo.toml"
  cp "tools/release/m11-$driver" .
done
cargo clean --target-dir "$scratch/tools"
check
sha=2d1c16aed60dcac9e551f30d57678558dc14e97b
if [[ ! -d historical ]]; then
  git clone --quiet --local --shared --no-checkout "$repo" historical
  git -C historical switch --quiet --detach "$sha"
fi
[[ $(git -C historical rev-parse HEAD) == "$sha" ]]
cache="$scratch/check/target/m11-upgrade"
mkdir -p "$cache"
cd historical/sheets/worker
ln -sfn "$brain/node_modules" node_modules
CARGO_TARGET_DIR="$scratch/history-build" npm run build
mkdir -p "$cache/dist"
cp dist/* "$cache/dist/"
printf '%s' "$sha" > "$cache/COMMIT"
cargo clean --target-dir "$scratch/history-build/m10-engine"
