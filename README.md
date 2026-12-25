# ChiselKit Brain

Brain is an optional add-on for ChiselKit document engines ("kits"). A kit knows how to edit one kind of document: a spreadsheet, a video timeline, a calendar. Brain adds the parts every editor needs and nobody wants to write twice: a saved history, undo, recovery after a crash, and retries that cannot apply an edit twice.

It is a working prototype, tested locally. It is not published to npm.

## The problem it solves

Every document tool ends up rebuilding the same plumbing. Save each change somewhere durable. Keep a history so people can see an old version or go back to it. Come back cleanly after the process dies halfway through. And deal with the awkward case where a client sends an edit, the server applies it, and the reply gets lost on the way back.

That last one is easy to get wrong. The client cannot tell whether the edit landed, so it sends it again, and now the row is inserted twice or the number is added twice. Brain gives every write a request ID and keeps a receipt for it. When the same request arrives again, Brain returns the original answer instead of applying the edit a second time, even after a restart. The Node tests in [tests/node.test.ts](tests/node.test.ts) send one edit eight times at once with the same request ID; it is applied once, and every reply reports transaction `1`.

Adding Brain should not change what a kit produces. In the Video kit's own proof, a 90-frame MP4 rendered with the kit alone and the same render made through Brain were byte-for-byte identical: 212,945 bytes each, SHA-256 `daa6e112ba603eff2968883c7bd022a0ca971c7a53ed69fa4862efe9a1275e60`. Those runs are recorded in [SPEC.md](SPEC.md#proof-status).

## How it fits together

A kit stays independent. It is a plain object that matches the `Kit` interface in [src/types.ts](src/types.ts) (`checkpoint`, `restore`, `apply`, and optional `describe`, `trace` and `verifyIntegrity`), and it never imports Brain. You can call a kit directly and keep the state yourself. When a host application wants history and recovery for a document, it wraps the kit with `jsonBackend(kit)` and hands it to Brain. From then on Brain's journal is the one committed history; do not keep a second one alongside it.

```mermaid
flowchart LR
  App["Host app<br/>(sign-in, permissions, storage location)"] --> Brain
  Brain["Brain<br/>journal, receipts, snapshots, jobs"] --> Kit["Kit<br/>apply edits to one document"]
  Brain --> Store[("SQLite<br/>Node or Durable Object")]
  Brain -. optional .-> Exec["JobExecutor<br/>renders, exports"]
```

The host stays in charge of who the user is, what they may do, where data lives and where heavy work runs. Brain takes the time, random seed and time zone from the host so that replaying the journal gives the same result.

There are four entry points in one package:

| Import | What it is |
| --- | --- |
| `@chiselkit/brain` ([src/index.ts](src/index.ts)) | The portable core. No Node, Cloudflare, Sheet or native imports. |
| `@chiselkit/brain/node` ([src/node.ts](src/node.ts)) | `openNodeBrain`, which stores each document in its own SQLite file using Node 24's built-in `node:sqlite`. One owning process per directory; always await `close()`. |
| `@chiselkit/brain/cloudflare` ([src/cloudflare.ts](src/cloudflare.ts)) | `BrainObject` and `BrainService` for Cloudflare Durable Objects, one object per document, reached over a private service binding. |
| `@chiselkit/brain/conformance` ([src/conformance.ts](src/conformance.ts)) | `assertEditParity`, the Node test helper a kit runs to show that direct and Brain-hosted edits agree. |

The Sheet adapter lives in [sheet/](sheet/): [sheet/kit.ts](sheet/kit.ts) runs the Sheet WASM engine on its own, and [sheet/backend.ts](sheet/backend.ts) and [sheet/index.ts](sheet/index.ts) host it behind Brain.

## What works today

Each of these is covered by the local test suite. Several tests run the same scenario on Node and in a local `workerd` (Cloudflare's runtime) and compare the results.

- **Safe retries.** A repeated request ID returns the stored receipt. Reusing an ID with a different body is refused with `RequestMismatch`, and `baseTx` refuses an edit made against a stale version with `Conflict`.
- **History.** Read any past version with `read(ctx, { at })`, list changes with `changesSince`, see who edited last with `lastEdited`, go back with `revertTo`, or copy a document at a past version with `fork`. `destroy` deletes a document permanently.
- **Compact history.** Receipts, change sets and (for JSON kits) journal rows of 1 KiB or more are stored gzip-compressed, a change set that already sits inside its receipt is stored as a reference to it, and change sets older than the `changesSince` window are deleted. On a 10,000-cell grid with every cell rewritten per edit, a kit store grew 133 KB per edit instead of 1.05 MB, and hosted Sheet with 10,000 dependent formulas 213 KB instead of 1.50 MB (details in [SPEC.md](SPEC.md#proof-status)).
- **Recovery.** Brain takes a snapshot every 64 transactions. On a cold start it replays the journal tail and checks the result against the stored digest before answering.
- **Jobs.** Long work such as a video render goes through one host-supplied `JobExecutor`. Brain records each job before it starts, tracks progress, cancels on request, and `resumeJob` picks up a job interrupted by a crash.
- **Sheet.** The same spreadsheet edit gives the same values, changes and undo data run directly or through Brain. For example, changing A1 from 3 to 8 recalculates `=A1*2` in B1 from 6 to 16 both ways.

## What it does not do

- **It is not published.** The package is marked private at version `0.0.1`, so `npm publish` refuses it. Kits install a tarball made with `npm pack` (see [Use Brain from a kit](#use-brain-from-a-kit)); they no longer need a git checkout of this repository.
- **It has only been run locally.** No cloud deployment, live infrastructure or billing has been exercised. The Sheet backend runs in `workerd`, not natively in Node.
- **Jobs are not exactly-once outside Brain.** Brain gives each job a stable key and records it durably before it runs, but a crash after a render finishes and before Brain records the output can run the render again. Executors should deduplicate on the job `key`. Brain has no scheduler either: the host keeps the job ticket and calls `resumeJob` after a restart.
- **It does not sign anyone in.** The host authenticates people and issues fresh caller contexts; an actor label is not authorization.
- **It does not check your document's content.** Domain state and edits are opaque JSON and may hold any string, including URLs and paths. Only job fields are screened for paths, URLs and inline bytes. Validate checkpoints and edits at the kit or host boundary.
- **Storage is forward-only.** Do not roll a writer back over data written by a newer build. For example, in a local check the `cba904e` build, from before domain state could hold URLs, reopened a newer store holding one, answered `head()`, and refused `read`. Test upgrades on copies and keep the prior data. Details are in [RELEASES.md](RELEASES.md#head-json-v1). Likewise, builds before compressed history cannot read a store once it holds a compressed row ([RELEASES.md](RELEASES.md#compressed-history-and-packed-package)).
- **JSON and Sheet stores are different formats** and are not interchangeable.

### Size limits

These are conservative guards in [src/common.ts](src/common.ts) (`LIMITS`), not measured performance guarantees.

| Limit | Value |
| --- | --- |
| Whole JSON state and each edit delta | 4 MiB (`maxDeltaBytes`) |
| A single result | 10 MiB (`maxResultBytes`) |
| A job payload | 1 MiB (`maxRequestBytes`) |
| Snapshot interval | every 64 transactions |
| Stored part size | 4,000,000 bytes |
| `changesSince` window | 1,000 transactions or 10,000 items; older change sets are deleted |
| Compression | receipts, change sets and JSON journal rows of 1,024 bytes or more, when gzip makes them smaller |
| Caller context age | issued up to 30 s ago or 5 s ahead |

The default JSON backend restores and checkpoints the whole state on every edit, so it suits small documents best.

## Try it

You need Node 24 (tested with 24.24.0). From the repository root:

```bash
npm ci --no-audit --no-fund
npm test
```

The tests run SQLite and a local `workerd` service binding. They need no cloud account and no Sheet checkout.

To see a retry for yourself, save this as `try.ts` in the repository root and run `node try.ts`:

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonBackend, type CallerContext, type Kit } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";

// A tiny kit: a shopping list. It knows nothing about Brain.
const list: Kit<string[], { add: string }, { added: string }[]> = {
  version: "list-v1",
  checkpoint: (items) => [...items],
  restore: (items) => [...items],
  apply: (items, edits) => ({
    ok: true,
    value: {
      state: [...items, ...edits.map((e) => e.add)],
      changes: edits.map((e) => ({ added: e.add })),
      previous: null,
    },
  }),
};

const directory = mkdtempSync(join(tmpdir(), "brain-try-"));
const ctx = (): CallerContext => ({
  version: 1, issuedAt: Date.now(), organization: "org1", canvas: "c1", artifact: "groceries",
  actor: { kind: "person", id: "p1", label: "Sam" }, role: "editor",
});

let brain = openNodeBrain({ directory, backend: jsonBackend(list) });
await brain.create(ctx(), { state: [] });
const edit = { requestId: 1, edits: [{ add: "milk" }] };
const first = await brain.apply(ctx(), edit);
await brain.close();

// The reply was lost and the process restarted. Send the same request again.
brain = openNodeBrain({ directory, backend: jsonBackend(list) });
const retry = await brain.apply(ctx(), edit);
console.log(JSON.stringify(retry) === JSON.stringify(first)); // true
const read = await brain.read(ctx());
if (read.ok) console.log(read.value.tx, read.value.state); // 1 [ 'milk' ]
await brain.close();
```

For a fuller host example with a render job, see [Video integration in SPEC.md](SPEC.md#video-integration).

### Use Brain from a kit

`npm pack` builds compiled JavaScript and type declarations into `lib/` and writes a tarball holding only `lib/`, the documents and the licences: no tests, Sheet adapter, scripts or TypeScript source.

```bash
npm ci --no-audit --no-fund
npm pack --pack-destination ../.pins     # writes ../.pins/chiselkit-brain-0.0.1.tgz
cd ../my-kit
npm install --save-dev ../.pins/chiselkit-brain-0.0.1.tgz
```

The kit's lockfile then records the tarball path and its `sha512` integrity, which is the pin; check the tarball in beside the kit or rebuild it from the commit you trust. Brain has no runtime dependencies, so the install works offline. Type declarations for `@chiselkit/brain/cloudflare` refer to `@cloudflare/workers-types`, an optional peer dependency needed only if you import that entry point. Keep the kit itself free of Brain imports and check that it is assignable to `Kit` in the host or test code, as [tests/package.test.ts](tests/package.test.ts) does: it packs Brain, installs the tarball into an empty folder with no git, type-checks a sample kit and host against the packed declarations, runs `assertEditParity`, a retry after restart and `changesSince` on Node, bundles the core for the browser with no Node or Cloudflare imports, and serves the packed `BrainObject` in `workerd`.

Inside this repository, `npm test` runs Node with the `chiselkit-source` export condition so tests use `src/` without a build. Linking a checkout directory instead of a tarball needs `npm run build` first.

### Building the Sheet engine

`npm run typecheck` and the Sheet tests need generated files that are not committed: `sheet/engine.wasm`, `build/contract.ts` and `dist/`. The WASM is built from [ChiselKit Sheet](https://github.com/IntentionalitySoftware/chiselkit-sheet), which is public, at the tag `milestone-12-verified` (commit `ecb707b55a4cb451250d88df5a05d2fd9da8ac9c`). Tested with rustc 1.100.1, Binaryen 134 (`wasm-opt`), `shasum` and Python 3.13.11.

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

`scripts/wasm.sh` builds from `git archive` at the pinned commit, not from the Sheet working tree, in scratch space at `.brain-fixture/`. To put scratch elsewhere, set `BRAIN_FIXTURE` to an absolute, not-yet-created directory under an existing parent, and keep it set for the later commands. The verified WASM has SHA-256 `b82dd6371c48c352a4f273638fd7803797fe4e509543200e989e822d1062e8ec`; a rebuild on another machine has produced different bytes, probably because the binary embeds absolute Cargo registry paths, so compare hashes before treating a rebuild as the verified engine.

`npm run test:sheet` bundles the existing WASM (it does not compile Rust). It runs the Sheet kit on its own and inside a local `workerd` service with SQLite, then restarts the service with different host inputs and checks that the committed state and receipt are unchanged.

An optional, slower suite replays the upstream Sheet candidate scripts against this extraction. It needs the same checkout with its older history available:

```bash
git -C "$SHEET" cat-file -e '2d1c16aed60dcac9e551f30d57678558dc14e97b^{commit}'
bash scripts/test-deps.sh "$SHEET"  # serial Rust drivers and historical Worker
bash scripts/check-sheet.sh "$SHEET"
# Or select scripts: bash scripts/check-sheet.sh "$SHEET" m10/recycling m11/undo m12/fork
```

`scripts/test-deps.sh` builds in scratch and makes a separate local clone, sharing read-only objects, for the historical build. The harness copies the tag's unchanged Python candidate scripts, seeds, fixtures and specs; `M10_BUILT=1` makes it use this project's `dist/` instead of rebuilding the upstream Worker, and M8 reference calls use the same compiled WASM through the upstream Node driver, not an independent engine. Logs go to `$BRAIN_FIXTURE/check/logs`. These are candidate steps, not the complete upstream verify workflows, mutant gates, full model checking or a Cloudflare deployment. [sheet/Cargo.lock](sheet/Cargo.lock) pins the dependencies resolved for the exported source, and the Sheet pin identifies the upstream schema and engine, not a Brain release.

## Security notes for Cloudflare hosts

Workers RPC exposes every method on a Worker entrypoint's or Durable Object's prototype chain, TypeScript `private` included; only `#private` members, instance fields and module functions are hidden. [tests/surface.test.ts](tests/surface.test.ts) checks each class in `workerd` against an allow-list: `BrainService` exposes only `call`, `Sheets` exactly the contract's methods, `BrainObject` `call`, `markTombstone` and `tombstonePin`, and `WorkbookObject` those plus `fork`. Keep new helpers as module functions or `#private` fields.

- The Durable Object methods are internal. Anyone holding the namespace binding, including another Worker in the account that binds the class by `script_name`, can call them with any context. Never hand a stub or namespace out through an entrypoint, and expose Brain only through a private service binding with no routes or public preview.
- Deletion markers live in separate registry objects. `markTombstone` and `tombstonePin` answer only on a registry and refuse on an object that holds document state, and `call` and `fork` refuse on a registry. This closed a hole where a binding holder could lock a live document out permanently.
- An object that has never been written cannot be told apart from an empty registry, so a binding holder can still mark an unused ID as deleted. That is another reason to keep the binding private.
- By convention, kit Worker entrypoints expose Brain's trace as `traceInstance`, because `trace` is reserved on `WorkerEntrypoint`.

The full rules are in [SPEC.md](SPEC.md#boundaries) and the change is described in [RELEASES.md](RELEASES.md#rpc-surface-check).

## Compatibility

Brain was renamed from an earlier name, Head. The rename changed package and TypeScript names only: reopen the same SQLite directory or Durable Object namespace, and keep your existing class binding. The `head()` call, the `headTx` conflict field, the journal format and the stored engine identity `head-json-v1` are unchanged, and no migration is needed. Legacy SQL names `workbook` and `cells` also remain, to keep the verified on-disk format. Changes to replay behaviour need a new kit or executor version; [RELEASES.md](RELEASES.md) has the rules, and the Sheet engine's own release notes are in [sheet/RELEASES.md](sheet/RELEASES.md).

## Read further

- [SPEC.md](SPEC.md): the `Brain` interface, `BrainMethod` names and `BrainOptions` host settings, the [kit contract](SPEC.md#optional-brain), [boundaries](SPEC.md#boundaries), [job rules](SPEC.md#video-integration), [what has been proved and where](SPEC.md#proof-status), and the [exact TypeScript surface](SPEC.md#exact-portable-surface).
- [RELEASES.md](RELEASES.md): compatibility, rollback and upgrade notes for each change.
- [src/conformance.ts](src/conformance.ts) (`@chiselkit/brain/conformance`): a parity check other kits run to show that direct and Brain-hosted edits agree.

## Licence and attribution

Brain is released under the MIT licence ([LICENSE](LICENSE)). Parts are adapted from ChiselKit Sheet at `milestone-12-verified`: `sheets/worker/src/{index,contract,modules.d}.ts`, `sheets/worker/build.mjs`, `sheets/worker/RELEASES.md`, `scripts/check-sheets-deploy.py`, and its Rust XLSX session WASM. That material carries its own terms and notices, kept here in [LICENSE-MIT](LICENSE-MIT), [LICENSE-APACHE](LICENSE-APACHE), [NOTICE](NOTICE), and the Unicode and time-zone notices under [crates/](crates/) ([crates/engine-base/THIRD-PARTY-NOTICES.md](crates/engine-base/THIRD-PARTY-NOTICES.md), [crates/engine-tzdata/LICENSE](crates/engine-tzdata/LICENSE), [crates/engine-tzdata/tz/LICENSE](crates/engine-tzdata/tz/LICENSE)). This repository is for evaluation; it is not a binary distribution or a full transitive licence inventory.

---

## ChiselKit

ChiselKit is a family of headless, deterministic document and tool engines built for both AI agents and people:

- [ChiselKit Brain](https://github.com/IntentionalitySoftware/chiselkit-brain) — Optional TypeScript runtime for journals, snapshots, undo, and external jobs.
- [ChiselKit Calendar](https://github.com/IntentionalitySoftware/chiselkit-calendar) — Headless RFC 5545 calendar, recurrence, time-zone, and slot-finding engine.
- [ChiselKit Deck](https://github.com/IntentionalitySoftware/chiselkit-deck) — Early prototypes for measured-fit slide layouts and editable PPTX/PDF export.
- [ChiselKit Diagram](https://github.com/IntentionalitySoftware/chiselkit-diagram) — Feasibility research and plan for semantic graph editing and layout.
- [ChiselKit Doc](https://github.com/IntentionalitySoftware/chiselkit-doc) — Headless Word and Markdown review engine with proposals and replay.
- [ChiselKit Ledger](https://github.com/IntentionalitySoftware/chiselkit-ledger) — Phase 0 contract and verified fixtures for double-entry accounting.
- [ChiselKit Plan](https://github.com/IntentionalitySoftware/chiselkit-plan) — Stage 0 specification and verified reference for project scheduling.
- [ChiselKit Sheet](https://github.com/IntentionalitySoftware/chiselkit-sheet) — Headless Rust/WASM spreadsheet engine compatible with Excel formulas.
- [ChiselKit Video](https://github.com/IntentionalitySoftware/chiselkit-video) — Headless timeline editor prototype with deterministic render planning.
