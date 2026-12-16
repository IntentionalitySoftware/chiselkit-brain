#!/bin/bash
set -euo pipefail
brain=$(cd "$(dirname "$0")/.." && pwd)
scratch=${BRAIN_FIXTURE:-"$brain/.brain-fixture"}
repo=${1:?pass detached Sheet checkout at milestone-12-verified}
shift
[[ $(git -C "$repo" rev-parse HEAD) == "$(<"$scratch/SOURCE")" ]]
gitdir=$(git -C "$repo" rev-parse --absolute-git-dir)
export PATH="$brain/node_modules/.bin:$PATH" M10_BUILT=1
run="$scratch/check"
mkdir -p "$run"/{sheets/worker/src,logs,scripts,target/m5/wasm,crates/engine-core}
cd "$run"
for d in tests spec; do
  if [[ ! -d $d ]]; then cp -R "$scratch/$d" .; fi
done
cp "$scratch/crates/engine-core/Cargo.toml" crates/engine-core/
cp "$brain/scripts/check-sheets-deploy.py" scripts/
cp "$brain/sheet/RELEASES.md" "$brain/tsconfig.json" "$brain/package.json" sheets/worker/
cp "$brain/sheet/modules.d.ts" sheets/worker/src/
printf 'export { Sheets } from "%s/sheet/index.ts"\n' "$brain" > sheets/worker/src/index.ts
ln -sfn "$brain/dist" sheets/worker/dist
ln -sfn "$brain/node_modules" sheets/worker/node_modules
ln -sfn "$brain/sheet/engine.wasm" target/m5/wasm/tier3_xlsx.wasm
source "$scratch/scripts/seeds.sh"
export M11_ORACLE="$scratch/m11-oracle" M11_REFERENCE="$scratch/m11-reference"
if [[ $# -eq 0 ]]; then
  set -- m10/{deploy,contract,envelope,sessions,tenancy,exactly_once,durability,recycling,destroy} \
    m11/{contract,structure,formats,changes,undo,agent,durability,upgrade} m12/{contract,fork,stats,diff,imports,limits,timezone,ops,coldopen}
fi
rc=0
for suite in "$@"; do
  log="$run/logs/${suite/\//-}.log"
  echo "Running $suite"
  (
    case "$suite" in
      */contract|m12/ops) export GIT_DIR="$gitdir";;
      m11/upgrade|m12/limits)
        export GIT_DIR="$scratch/historical/.git"
        [[ -s "$GIT_DIR/HEAD" && -f target/m11-upgrade/dist/sheets.mjs && $(<target/m11-upgrade/COMMIT) == "$(git rev-parse '2d1c16a^{commit}')" ]] || exit 2
      ;;
    esac
    cd "tests/${suite%/*}" && python3 -B "${suite#*/}.py"
  ) >"$log" 2>&1 || rc=1
  tail -5 "$log" | cut -c1-220
done
exit $rc
