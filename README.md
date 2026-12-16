# ChiselKit Brain — local prototype

The `chiselkit-brain` project is an optional TypeScript control plane for lightweight deterministic state, a stateful Sheet WASM session, and stateless work requested from a host. No deployment or published package is required. See [SPEC.md](SPEC.md) for the API and Video example.

The three components below ship as one private source package. `Brain` is the client interface, `BrainMethod` its method names, and `BrainOptions` the host settings. Call `brain.head(ctx)` for the latest `{ tx, digest, engine }` in a successful response. Existing stores keep the same directory or namespace and `head-json-v1` engine identity; see [RELEASES.md](RELEASES.md).

| Surface | Responsibility |
| --- | --- |
| `brain-core` · `@chiselkit/brain` (`src/index.ts`) | Portable API; no imports of Node, Cloudflare, Sheet or native binaries. |
| `src/journal.ts`, `src/lifecycle.ts` | Shared atomic journal, chunked receipts and snapshots, version verification, migrations, tenant pin, permanent destroy and fork. Legacy SQL names `workbook` and `cells` remain for the verified on-disk format. |
| `src/runtime.ts`, `src/jobs.ts` | Pure JSON reducer boundary, actor history, revision reads and job acceptance/attempts/status/cancellation. |
| `brain-node` · `@chiselkit/brain/node` (`src/node.ts`) | Direct API via Node 24 `node:sqlite`. Per-artifact file and promise queue, separate tombstone registry, exclusive directory ownership, `synchronous=FULL` commit as durability barrier. Always await `close()`. |
| `brain-cloudflare-do` · `@chiselkit/brain/cloudflare` (`src/cloudflare.ts`) | DO SQLite storage, private `BrainService` binding, `BrainObject`, independent registry, lifetime extension via `waitUntil`. |
| `sheet/kit.ts`, `sheet/wasm.ts` | Standalone Sheet adapter and ABI shared with the hosted backend. No Brain runtime, storage, RPC or caller context. |
| `sheet/backend.ts`, `sheet/index.ts` | Stateful backend plus private `Sheets`/`WorkbookObject` wrapper; cell and structural conflicts, domain validation, ABI 1 serialization, poison/recycle, provenance and count indexes. |
| `scripts/generate-contract.mjs`, `scripts/build-sheet.mjs` | Domain schema → self-contained TS/JSON and Sheet test artifact. The generated commit is the upstream **schema and engine** pin, not a Brain commit. |

## Direct or with Brain

Use a kit directly when the caller owns state and policy. Add Brain for one document's journal, recovery, request receipts, history, changes and optional jobs. Do not maintain two authoritative histories. The domain package need not depend on Brain, even for types: conform structurally to `Kit` in `src/types.ts` and check the pairing in the integration package.

```ts
import { createSheetKit } from "./sheet/kit.ts";

declare const module: WebAssembly.Module;
const kit = createSheetKit(module);
const inputs = { clockMs: 1704067200000, seed: "7", timeZone: "America/Chicago" };
const book = kit.create(inputs);
const edit = kit.apply(book, [{ ref: "A1", input: "3" }, { ref: "B1", input: "=A1*2" }], inputs);
if (edit.ok) {
  const saved = kit.checkpoint(edit.value.state);
  const copy = kit.restore(saved);
  console.log(kit.read(copy, "B1").display);
  kit.close(copy);
}
kit.close(book);
```

Here the caller loads the pinned compiled WASM. A Sheet session is mutable; `checkpoint` captures an independent image. Keep a known-good checkpoint if recovery matters. For hosted Sheet, use the private `Sheets` binding rather than putting WASM images in JSON. For JSON kits, use `openNodeBrain({ directory, backend: jsonBackend(kit), now, seed, timeZone })` and `create(ctx, {state: kit.checkpoint(initial)})`. See [SPEC.md](SPEC.md) for input validation and replay obligations.

## Reproduce locally

From the Brain repository root, use Node 24 (tested with 24.24.0). The lockfile includes workerd 1.20261209.1, TypeScript 7.0.2 and everystate 0.4.9. The Brain tests run SQLite and a local loopback caller against a private workerd service binding. No cloud credentials or Sheet checkout are required for these tests.

```bash
npm ci --no-audit --no-fund
npm test
```

### Sheet build and full typecheck

`sheet/engine.wasm`, `build/contract.ts` and `dist/` are generated, not committed. A fresh clone needs read access to the private Sheet repository. Use a separate checkout at `milestone-12-verified` and run the serial WASM build before `npm run sheet`. That step generates the contract needed by the typecheck. Tested with rustc 1.100.1, Binaryen 134 (`wasm-opt`), `shasum` and Python 3.13.11.

```bash
export SHEET="$PWD/../chiselkit-sheet-m12"
git clone --branch milestone-12-verified https://github.com/IntentionalitySoftware/chiselkit-sheet.git "$SHEET"
test "$(git -C "$SHEET" rev-parse HEAD)" = ecb707b55a4cb451250d88df5a05d2fd9da8ac9c
rustup target add wasm32-unknown-unknown
bash scripts/wasm.sh "$SHEET"
npm run sheet
npm run typecheck
npm run test:sheet
python3 scripts/check-sheets-deploy.py --self-test
python3 scripts/check-sheets-deploy.py --m12 dist/wrangler.json
```

`wasm.sh` uses `git archive` at the pinned SHA, not the candidate's working tree. Scratch defaults to `.brain-fixture/` in Brain. To use another location, set `BRAIN_FIXTURE` to an absolute, not-yet-created directory under an existing parent before running `wasm.sh` and keep the same setting for the commands below.

`npm run test:sheet` regenerates the bundle from the existing WASM; it does not compile Rust. It runs a browser-targeted, dependency-checked standalone kit and a private local workerd service with SQLite, then restarts the service with different host inputs and verifies the committed state and receipt. `tests/conformance.ts` provides the same parity check to `tests/kit.test.ts` and `tests/sheet.ts`. The former runs without any generated Sheet artifacts.

### Optional Sheet candidate suite

Keep the same read-only, detached Sheet checkout with M10 history available. `test-deps.sh` builds in scratch and uses a separate local clone with shared read-only source objects for the historical build.

```bash
git -C "$SHEET" cat-file -e '2d1c16aed60dcac9e551f30d57678558dc14e97b^{commit}'
bash scripts/test-deps.sh "$SHEET"  # serial Rust drivers and historical Worker
bash scripts/check-sheet.sh "$SHEET"
# Or select scripts: bash scripts/check-sheet.sh "$SHEET" m10/recycling m11/undo m12/fork
```

`sheet/Cargo.lock` captures dependencies resolved for the exported source, which had no workspace lockfile. The historical build uses that revision's upstream build script. The test harness copies the tag's unchanged Python candidate scripts, seeds, fixtures and specs; `M10_BUILT=1` selects this project's `dist/` rather than rebuilding the upstream Worker. The fixture re-exports this project's `Sheets` for contract assignability. The contract and ops checks read Git metadata from the pinned checkout. M8 reference calls use the same compiled XLSX WASM via the upstream Node driver, not an independent engine. Per-script logs live under `$BRAIN_FIXTURE/check/logs`. These are candidate steps, **not** the complete upstream verify workflows, mutant gates, full model checking, or a Cloudflare deployment.

## Guarantees and limits

- `seq=tx+1`; `tx` is a decimal string, initial `"0"`. Load, journal, actor, identity, digest, receipt, side indexes, retained changes and checkpoints commit atomically as applicable. An uncertain outcome can be retried with the same request ID. The app owns authentication and must issue fresh trusted contexts. Host authorization and transport errors are not solved by an actor label.
- Default JSON `apply` takes one full next state. Strict `baseTx` CAS, bounded inverse/changes, `read({at})`, `revertTo`, `lastEdited` and `fork` use the same history. Custom reducers supply their own exact edits/previous, `transition` for revert, and semantic describe/trace/integrity when applicable. `read` at a past tx reports that revision in the JSON API; Sheet preserves its existing wire semantics. Snapshot interval 64, storage parts 4,000,000 bytes, change window 1,000 tx/10,000 items. JSON deltas and state are capped at 4 MiB, results at 10 MiB, job payloads at 1 MiB. These JSON limits are conservative guards, not deployed performance guarantees.
- `JobExecutor` is the only compute port. The caller passes immutable content references, not source bytes or filesystem locations. The runtime rejects binary values, common path/inline-data forms, invalid refs and bad revision pins in job submissions; media refs on input and output keep their own `type/subtype` format check, so dotted subtypes such as the xlsx type pass. Domain state and edits are opaque and may contain any JSON string or key, including URLs and paths. Opaque JSON is not a general-purpose content classifier: the domain must enforce a closed plan schema and the host must verify actual bytes, artifact ownership, licensing and retention. `executor.version` identifies semantic behavior. A changed profile/version produces a new identity; reuse of an old request ID with it is refused. No provider SDK or placement configuration belongs here.
- Acceptance and job claims flush before execution; progress and completion are separately fenced. Progress is sampled by `jobStatus`. The host must retain the ticket and call `resumeJob` after interruption; no durable polling service or automatic scheduler is installed. Jobs are retained until destroy. Cancellation is durable in Brain but external termination is best-effort. `close()` waits for in-flight attempts and can wait on an unresponsive executor. Remote side effects are **not exactly once**; hosts should deduplicate on the job key.
- See [RELEASES.md](RELEASES.md) for compatibility rules. Generic JSON and Sheet storage are separate applications, not interchangeable files. This prototype runs the Sheet backend in workerd, not natively in Node. No cloud deployment, live infrastructure or billing was exercised.

## Attribution

Portions adapted from `intentionalitysoftware/chiselkit-sheet` at the pin above: `sheets/worker/src/{index,contract,modules.d}.ts`, `sheets/worker/build.mjs`, `sheets/worker/RELEASES.md`, `scripts/check-sheets-deploy.py`, and its Rust XLSX session WASM. See `LICENSE`, `LICENSE-MIT`, `LICENSE-APACHE`, `NOTICE`, and the preserved Unicode and time-zone notices under `crates/`. This directory is for local evaluation, not a binary distribution or full transitive license inventory.
