# ChiselKit Brain — portable control plane and job interface

Local prototype (not a published package). The shared ChiselKit standard governs. Extraction source: [Sheet milestone-12-verified](https://github.com/intentionalitysoftware/chiselkit-sheet/tree/ecb707b55a4cb451250d88df5a05d2fd9da8ac9c). See the proof status below before relying on a capability.

## Optional Brain

One kit operates on one document. Call the kit directly with a state, edits and explicit inputs, or let Brain supply those inputs and record the same domain operation. The host decides which mode to use, authenticates people and sets permissions. Direct use needs no Brain installation, caller context, durable store, network service or job executor. It does **not** inherit Brain's retries, history or recovery. With Brain, its journal is the single committed history; a kit session is disposable working state.

* **Structural contract.** Implement `Kit` below in the domain package without importing Brain. Check assignability at the integration boundary. `checkpoint` captures a detached, restorable image; `restore` returns an independent state. Both expect valid, compatible data. `apply` is synchronous and deterministic for a given state, ordered edits, clock, seed and zone. Return a typed failure or the resulting state, actual domain changes and inverse (or null if unavailable). State can be a mutable session: use the returned state and keep checkpoints, not aliases, for branching. Version incompatible changes explicitly. Domain reads, plans, import/export and resource lifetimes stay domain-specific.
* **JSON adaptation.** Only the host imports `jsonBackend(kit)`. Pass the result as `backend` to Node or the DO constructor; inject `now`, `seed`, `timeZone` and, for jobs, `executor`. Call `create(ctx, { state: kit.checkpoint(initial) })`; `read` returns the checkpoint in `value.state`. Both live edits and journal replay restore the checkpoint, call the same kit and checkpoint the result. Input edits are journaled; the **output** change array becomes `changes.edits`, not a copy of the command. Inverse edits become `previous`. Usual response bounds apply. Validate incoming checkpoints before create and edits at the kit or host boundary; generics do not validate wire data. Use canonical JSON-compatible values and stable versions. Domain content is unrestricted: checkpoints, edits, output changes, inverse edits and `describe`/`trace`/`verifyIntegrity` values are opaque kit content and may hold any JSON string or key, including URLs, absolute or relative paths and `data:` URIs (for example a calendar LOCATION `https://zoom.us/j/…` or a DESCRIPTION starting `/cc`). Brain hashes and stores them as given; the path/bytes guard below applies to job fields only. The bridge forwards the kit's optional `describe`, `trace` and `verifyIntegrity` (restore, then call) and defines each only when the kit does; it does not synthesize a revert transition or other domain capabilities, and the existing `BackendAdapter` extension points remain available.
* **Adapter extensions (optional, additive).** On live `apply` and `revertTo`, Brain passes `{ diffLimit }` as the fourth argument (`{}` when absent); replay passes none. `diffLimit` is a response hint only: it must not change the resulting state, and `edits` must remain the complete change array that Brain retains for `changesSince`. The adapter may return `counts` (non-negative safe integers, surfaced as `Written.domainCounts`) and `truncated: true`; invalid values are refused as `InvalidBackendResult` without writing. `Written.truncated` is set when Brain's own item limit or the adapter says so, and `changes` is then `null`; `counts.edits` always counts the full retained array. The request fingerprint already includes `diffLimit`, so retries return the original receipt. `describe`, `trace` and `verifyIntegrity` may return an `Outcome`: exactly `{ok:true,value}` is unwrapped, and exactly `{ok:false,code:string,message:string}` with optional object `details` is returned as the failure. Any other value, including a near match with extra keys, is bare JSON and wrapped in `ok` as before. `describe`'s budget applies to the unwrapped value. Adapters without these fields produce byte-identical receipts and stored rows.
* **Stateful Sheet.** `createSheetKit(compiledModule)` in `sheet/kit.ts` provides create, checkpoint, restore, apply, digest, range read and close for a workbook started empty. It shares `sheet/wasm.ts` and the ABI 1 `apply2` operation with the hosted Sheet adapter, not a JSON translation of the workbook. Pass decimal seed strings in the engine's supported 63-bit range. Time zone is set at create and subsequently belongs to workbook state; change it by edit. The direct caller owns each session, closes it, and restores from its own checkpoint after a trap or poisoned session. Non-edit helpers can throw on invalid handles or images. Hosted Sheet keeps the existing release-specific RPC, inputs, limits, conflict handling, journal deltas and session recycling.
* **Conformance.** In `tests/conformance.ts`, `assertEditParity` restores a detached checkpoint, checks initial observations against a separately initialized hosted document, applies cloned edits with the same inputs, and compares observations, changes and inverse or the typed refusal plus unchanged state. Supply meaningful domain observations and check expected values independently. Test host-only recovery and retries separately. This pattern is a target for other kits, not evidence that every kit already conforms.

## Boundaries

`chiselkit-brain` is one private package with four entry points, not four installations. `npm pack` compiles `src/` to `lib/` (JavaScript plus declarations) and ships only `lib/`, the documents and the licences; `private: true` keeps it off npm. Kits install that tarball (`file:` path plus lockfile integrity) instead of linking a git checkout. Every export lists a `chiselkit-source` condition first, pointing at `src/`, which this repository's tests, type check and test bundles use; consumers never set it and resolve `types`/`default` in `lib/`. `@chiselkit/brain/conformance` exports `assertEditParity` (Node test helper, uses `node:assert`); it is not imported by the core. `tests/package.test.ts` is the cross-kit contract: pack, install offline into an empty folder with no git, strict type check of a Brain-free kit and a host against the packed declarations (`skipLibCheck: false`), conformance, retry after restart and `changesSince` on Node, a browser bundle of the core with no imports, and the packed `BrainObject` in workerd. `BrainMethod` is `keyof Brain`. The transaction query remains `head(ctx)` → `Outcome<Revision>` (`tx`, `digest`, `engine`); `headTx` is still the conflict field. The default JSON backend retains the persisted engine ID `head-json-v1`. Reopen the same data directory or Durable Object namespace; the name change does not require a migration.

* `brain-core` (`@chiselkit/brain`, `src/index.ts`): no Cloudflare, Node, Sheet or native imports. `StorageAdapter` owns single-writer serialization, atomic SQLite, explicit flush and erase. The portable protocol owns context checks, pin, tombstone recovery, unlocked fork, journal/receipt/checkpoint identity, catch-up, job dispatch and fencing. Domain engines own edits, inverse and exact changes. Host supplies time, entropy and zone. The lightweight default JSON backend uses one replacement state per `edits` array. A custom reducer must be deterministic and replayable from its inputs. Sheet has a separate stateful session adapter (its v1 RPC calls the artifact `workbook`); no spreadsheet or media parsing in core.
* **Stored history.** Rows keep their tables and columns. A receipt `result`, receipt part stream, change set or, when the `Journal` is constructed with `{ compressDeltas: true }` (the JSON runtime does; the Sheet adapter does not, so its journal keeps the plain M8 delta text that upstream M10 durability reads), journal `delta` whose UTF-8 text is 1,024 bytes or more is stored as gzip (`CompressionStream`, the same web API in Node, workerd and browsers) when that is smaller: as a BLOB in the TEXT columns, and recognised in byte columns by the gzip magic `1f 8b`, which no JSON text starts with. Smaller rows are written exactly as before. A retained change set of 1,024 characters or more that occurs verbatim in its receipt is stored as a reference (`00` then `start:length` in UTF-16 units of the receipt text); otherwise, as when the receipt omits or cuts the changes, it is stored itself. Each append deletes change sets with `seq <= seq - maxChangesSinceTx`, which no `changesSince` call can reach (a larger gap is already `ChangesUnavailable` with reason `gap`). Receipts, the journal, digests, files and the latest snapshot are kept for good: retries return the original receipt at any age, and `read({at})`, `revertTo` and `fork` replay from the journal. Digests, fingerprints, receipts and every reply are computed on the uncompressed text and are byte-for-byte unchanged.
* `brain-node` (`@chiselkit/brain/node`, `src/node.ts`): `openNodeBrain(options: BrainOptions & { directory: string }): Brain & { close(): Promise<void> }`, one SQLite file per artifact, direct API, single owning Node process. Use Node 24+ with built-in TypeScript stripping. No workerd needed. Await close before opening another owner.
* `brain-cloudflare-do` (`@chiselkit/brain/cloudflare`, `src/cloudflare.ts`): `cloudflareStorage(ctx, registry)` wraps DO SQLite `transactionSync`, `sync`, `blockConcurrencyWhile` and `deleteAll`. `BrainObject` and `BrainService.call(ctx, method, input)` use an `ARTIFACTS` namespace. Wrap with `client((ctx,method,input) => env.BRAIN.call(ctx,method,input))` for the direct API. Subclass `BrainObject` and supply `super(ctx,env,{executor})` for jobs. One DO per artifact plus independent tombstone pin, private service binding, no routes/public preview. No holding the target lock during forkSource. Workerd must not import `node.ts`. `waitUntil` extends lifetime, not a durable queue.
* **RPC surface.** Workers RPC exposes every method and accessor on an entrypoint's or Durable Object's prototype chain below the base class, TypeScript `private`/`protected` included; only `#private` members, instance fields and module functions are hidden. `tests/surface.test.ts` derives each set in workerd and fails on any name outside its allow-list: `BrainService` `call`; `Sheets` exactly the contract `METHODS`; `BrainObject` `call`, `markTombstone`, `tombstonePin`; `WorkbookObject` those plus `fork`. Keep helpers as module functions or `#private`. The Durable Object methods are internal: anyone holding the namespace binding (this Worker, or another Worker in the account binding the class by `script_name`) can call them with any context, so never hand a stub or namespace out through an entrypoint. Registry calls check the object's role: when `ctx.id.name` is set, `markTombstone`/`tombstonePin` answer only on a `tombstone:` object and `call`/`fork` refuse on one. `ctx.id.name` is not guaranteed: it is fixed by whichever stub wakes the object, so after a cold wake through `idFromString` it stays undefined, even for later `getByName` calls. Without a name, registry calls are refused once the object holds any table besides `tombstone`, meaning artifact state, and `call`/`fork` are allowed. So destroy and wake never depend on the name, and a live artifact still cannot be tombstoned. Without a name, an object that has never been written cannot be told apart from an empty registry. Kit Workers entrypoints expose `trace` as `traceInstance`, because `trace` is reserved on `WorkerEntrypoint`; the Brain API and `BrainService.call("trace")` are unchanged.

`src/runtime.ts` wraps JSON reducers in `StatefulBackendAdapter<Session>`; `sheet/backend.ts` implements that same interface with WASM handles. Both instantiate `Journal<S>` in `src/journal.ts` (same SQLite sequence, chunking, receipts, snapshots, verified replay, migration, catch-up) and `Lifecycle<S>` in `src/lifecycle.ts` (tenant pin, single-writer boundary, registry, destroy, fork). `sheet/index.ts` is the separate typed `Sheets` entrypoint + `WorkbookObject` using `cloudflareStorage`, not an unchanged upstream Worker. Sheet-specific SQL side indexes, wire schema and conflict policy stay in its adapter; `index` callbacks participate in the shared transaction. `BackendAdapter` alone is the pure JSON tier, not a WASM ABI. `scripts/generate-contract.mjs` takes domain schema data at build time; `dist/contract.ts` is the Sheet RPC surface, **not** the Video job API.

## Video integration

Example for a host that links the local `@chiselkit/brain` checkout. `.video-brain` is for a new store; keep the original directory for an existing project.

```ts
import { openNodeBrain } from "@chiselkit/brain/node"
import type { CallerContext, JobExecutor, Json, MediaRef } from "@chiselkit/brain"

declare const executor: JobExecutor, source: MediaRef, timeline: Json
const client = openNodeBrain({ directory: ".video-brain", executor })
const ctx = (): CallerContext => ({
  version: 1, issuedAt: Date.now(), organization: "org1", canvas: "c1", artifact: "cut1",
  actor: { kind: "person", id: "p1", label: "Editor" }, role: "editor"
})
const created = await client.create(ctx(), { state: timeline })
if (!created.ok) throw Error(created.code)
const { tx, digest } = created.value
const ticket = await client.submitJob(ctx(), {
  requestId: 1, mode: "async", kind: "frame", pinnedRevision: { tx, digest }, inputRefs: [source],
  capabilities: { hardware: "cpu", runtime: "deckard-ffmpeg" },
  version: "video-plan-v1", plan: { time: { n: 1, d: 24 }, profile: "png" }
})
if (ticket.ok) await client.jobStatus(ctx(), { key: ticket.value.key })
await client.close()
```

Caller allocates positive safe integer request IDs. Retry an uncertain write with the same body/key and a fresh `issuedAt` (−30s/+5s window). Job IDs have a separate namespace from edits. `apply(ctx, { requestId, baseTx: tx, edits: [nextTimeline] })` for replacement, `read(ctx, {at: tx})` for historical state. Submit an old tx with its matching old digest even after a newer edit. Video owns exact timebase, profile, validation of domain semantics and plan construction from that revision. Brain verifies the revision pin, not semantic equivalence of an opaque plan to a timeline.

Brain has exactly one compute port: `JobExecutor`. The host (e.g., CanvasView) owns execution placement, credentials, quotas and billing. `execute(req)` receives the spec below, not mode/requestId, and resolves at completion with an `Outcome<JobResult>`. `status(key)` returns current fractional progress [0,1]; `cancel(key)` is best-effort and must be idempotent. The host owns content-addressed storage, verifies hashes/size, preserves license notices, and never puts paths, media bytes, credentials, commands or process logs in project state. `MediaRef.sha256` is lowercase hex, `size` is bytes. The executor returns one or more artifact refs or a typed error. Brain retains a bounded error code and retryability, not exception details.

**Job path/bytes guard.** The no-paths/no-bytes rule is enforced on the job surface only, by a validator separate from canonical serialization (which performs no content check and is unchanged byte-for-byte, so digests, `planHash`, job keys, `head()`, `headTx` and stored identity are unaffected). `submitJob` returns `InvalidRequest` when any string or key in the plan, plan version, capabilities or the tenant pin (organization/canvas/artifact) persisted with the job begins with `http://`, `https://`, `file:`, `data:`, `/`, `~/`, `./`, `../`, a drive letter or `\\` (UNC), or has the shape of a relative file path (`dir/name.ext`), or when an object key is `path`, `filePath`, `localPath`, `bytes`, `base64` or `url` (case-insensitive), or a value is not plain JSON. A persisted error code that fails it becomes `BackendError`. `MediaRef` is exempt from this content check and relies on its own shape check, on input refs and executor artifact refs alike: exactly `sha256` (lowercase hex), `size` (non-negative safe integer) and `mediaType` matching `type/subtype` of letters, digits and `_.+-`. That check accepts dotted subtypes such as `application/vnd.ms-excel` and `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`. It refuses absolute paths, URLs, `data:` URIs, drive letters, `~/`, UNC and multi-segment paths. A failing ref is `InvalidRequest` on submit and `InvalidOutput` from the executor. A two-segment value such as `text/notes.txt` cannot be told apart from a media type and is accepted.

`planHash` covers canonical JSON of kind, capabilities, pinned tx/digest, plan version, opaque plan, ordered input references and `backendVersion` (the executor's **semantic** version). Changing capabilities or semantic version invalidates the cache. Placement is not a field or a key input. `key` namespaces the hash by organization/canvas/artifact. Same plan/tenant shares a job independent of sync/async and request ID. A different plan on an existing request ID is `RequestMismatch`.

Job acceptance and claims commit before `execute`. `sync` awaits an attempt; `async` returns a ticket. `jobStatus` samples and persists nondecreasing progress. `cancelJob` marks cancellation before signaling the executor. Completion checks the current attempt; stale results cannot overwrite cancellation or resurrect a tombstone. `resumeJob` recovers interrupted jobs and retryable failures. Keep the semantic version stable while recovering. Durable dispatch identity **does not imply exactly-once external compute**; a crash after rendering and before recording the output may cause re-execution. The executor should deduplicate on `key`.

## Proof status

* **Brain CHIS-114, local:** Strict typecheck, 11 Node/workerd tests and the standalone vs hosted Sheet test passed. Node reopened a SQLite store written by `920a755` without migration and returned the same `head()`, state and retry receipt. The private workerd service also returned the expected revision after restart. All 26 seeded M10–M12 candidate scripts and both deploy guard self-tests passed, as did the M12 release check. The regenerated Sheet contract, Worker, WASM and configuration matched the pre-rename files byte-for-byte. Median first cold read was 349 ms (850 ms bound). These are local results, not full upstream certification.
* **Video CHIS-106, after the rename:** Video’s optional `src/brain.ts` binding uses the local `@chiselkit/brain` package. Video reported a strict typecheck and 13 passing tests. The isolated standalone consumer installed only `@chiselkit/video` and Zod. Starting from an imported checkpoint, standalone and Node/SQLite matched state, changes, inverse, refusal and render plan at tx 1. In a separate run with import at tx 1 and edit at tx 2, Node and private workerd matched domain results and made three dispatches each. The standalone, Brain and edited 90-frame MP4s were compared byte-for-byte: 212,945 bytes each, SHA-256 `daa6e112ba603eff2968883c7bd022a0ca971c7a53ed69fa4862efe9a1275e60`. Video ran the native Deckard integration; Brain’s own tests use a stub executor.

* **Compressed history, local (Node 24.22.3, workerd 1.20261209.1):** Reproduced first on `805908b` with Brain's public API: a 10,000-cell grid (118,913-byte state), 128 edits each rewriting every cell. A `jsonBackend` kit returning every cell as a change and its inverse grew the SQLite file 1,052,928 bytes per edit (8.85× the state; receipts 66%, a second copy of the change set 33%), and the default replacement backend 528,384 (4.44×). After: 132,928 (1.12×) and 112,608 (0.95×); single-cell edits went from 3,168 to 2,528. Hosted Sheet in workerd (locally rebuilt WASM, not the verified hash), 10,000 formulas on one input, 40 edits of that input: 1,499,341 → 212,787 bytes per edit (receipts; the Sheet journal stays plain). With `diffLimit: 0` over 1,100 edits of a 1,000-cell grid, exactly 1,000 change sets remained. Cost: a wide JSON write took about 20–30 ms longer (54 → 80 ms at about 1 MB of receipt), hosted Sheet 173 → 181 ms; a cold read of the wide kit store took 16 ms instead of 7. The full suite, `test:sheet` and all 26 seeded M10–M12 candidate scripts passed (Python 3.13.16; M12 median cold first read 621–642 ms over two runs on this cloud machine, 850 ms bound; main was not timed on the same machine), and stores written at `805908b` reopened with identical receipts, changes and history.

Earlier local runs (before the rename):

* **Optional Brain CHIS-113, local:** strict typecheck and 11 Brain tests, including JSON kit/direct vs Node and existing private workerd checks. `npm run test:sheet` ran the pinned WASM directly (browser bundle containing only Sheet adapter, ABI and schema modules; no external JS or WASM imports) and via private workerd Sheet + Brain SQLite. At the same clock, seed and Chicago zone, changing A1 from 3 to 8 recalculated B1 (`=A1*2`) from 6 to 16. Matching range values, formulas, display, RAND/NOW, content digest, diff, changes, inverse and `NotSingleCell` refusal. After restart with changed host defaults, replay and retry preserved tx 2 and the receipt; a mismatched retry failed. Also reran M10 recycling and M12 diff/timezone. This is the ecb707b extraction, not proof of another Sheet checkout, every operation, a deployed service or native Video parity. The earlier results below are separate runs.
* **Brain CHIS-107, Mac mini:** strict TypeScript, 10 tests including Node SQLite vs private workerd RPC with a stub executor, cancellation/late results, revision pinning, crash and explicit resume, cache, snapshot fallback, migration, 4 MB receipt splitting, fork and destroy. The browser bundle of `src/index.ts` contained only six portable modules.
* **Sheet CHIS-107:** all 26 seeded M10/M11/M12 candidate scripts passed together on the extraction, including Everystate trace conformance, process kills, poisoned-instance recycling, upgrade from M10, fork races, imports, limits, and operational checks. Actual 3,719,403-byte Rust WASM, SHA-256 `b82dd6371c48c352a4f273638fd7803797fe4e509543200e989e822d1062e8ec`, workerd 1.20261209.1. M12 median cold first read 338 ms for 18,267 cells/13,196 formulas at tx 338 (850 ms bound). Commands and test staging in [README.md](README.md); candidate steps only, not every upstream verify control, full temporal model checking or deployed performance. Sheet pin identifies upstream schema/engine, not a Brain release.
* **Boundaries:** local only, no live remote compute or deployment. SQLite is the current storage dialect; the JSON reducer's fast default is whole-state replacement, not a media graph editor. The host authenticates contexts, owns job placement and must reconcile unfinished tickets after restart. Opaque JSON still needs app-specific validation; Brain checks pins and reference shape, not the content of external objects or every possible encoding of unsafe plan data. Domain state and edits are never screened for paths or URLs; only job fields are.

## Exact portable surface

```ts
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Actor = { kind: "person" | "agent" | "grant" | "visitor" | "system"; id: string; label: string };
export type CallerContext = {
  version: 1;
  issuedAt: number;
  organization: string;
  canvas: string;
  artifact: string;
  actor: Actor;
  role: "viewer" | "participant" | "editor" | "manager" | "system";
};
export type Failure = { ok: false; code: string; message: string; details?: Record<string, unknown> };
export type Outcome<T> = { ok: true; value: T } | Failure;
export type Revision = { tx: string; digest: string; engine: string };
export type ChangeSet = { tx: string; edits: Json[] };
export type Written = Revision & {
  changes: ChangeSet | null;
  previous: Json[] | null;
  counts: { edits: number };
  domainCounts?: Record<string, number>;
  truncated?: true;
};
export type Write = { requestId: number; baseTx?: string; diffLimit?: number };
export type Inputs = { clockMs: number; seed: string; timeZone: string };
export type ApplyOptions = { diffLimit?: number };
export type DomainSummary = { counts?: Record<string, number>; truncated?: true };
export interface Kit<State, Edit, Changes, Checkpoint = State, Previous = Edit[] | null> {
  version: string;
  checkpoint(state: State): Checkpoint;
  restore(checkpoint: Checkpoint): State;
  apply(
    state: State,
    edits: Edit[],
    inputs: Inputs,
    options?: ApplyOptions,
  ): Outcome<{ state: State; changes: Changes; previous: Previous } & DomainSummary>;
  describe?(state: State, budget: number): Json | Outcome<Json>;
  verifyIntegrity?(state: State): Json | Outcome<Json>;
  trace?(state: State, query: Json): Json | Outcome<Json>;
}
export function jsonBackend<S, E extends Json, C extends Json[], P extends Json, I extends Json[] | null>(
  kit: Kit<S, E, C, P, I>,
): BackendAdapter;
export interface BackendAdapter {
  version: string;
  apply(
    state: Json,
    edits: Json[],
    inputs: Inputs,
    options?: ApplyOptions,
  ): Outcome<{ state: Json; edits: Json[]; previous: Json[] | null } & DomainSummary>;
  transition?(state: Json, target: Json): Json[];
  describe?(state: Json, budget: number): Json | Outcome<Json>;
  verifyIntegrity?(state: Json): Json | Outcome<Json>;
  trace?(state: Json, query: Json): Json | Outcome<Json>;
}
export type MediaRef = { sha256: string; mediaType: string; size: number };
export type JobSubmission = {
  kind: "frame" | "preview" | "export";
  capabilities: { hardware: "cpu" | "gpu"; runtime: string };
  pinnedRevision: { tx: string; digest: string };
  version: string;
  plan: Json;
  inputRefs: MediaRef[];
  requestId: number;
  mode: "sync" | "async";
};
export type JobRequest = Omit<JobSubmission, "requestId" | "mode"> & {
  key: string;
  planHash: string;
  backendVersion: string;
  organization: string;
  canvas: string;
  artifact: string;
};
export type JobResult = { artifactRefs: MediaRef[] };
export type JobStatus = Pick<
  JobRequest,
  "key" | "planHash" | "backendVersion" | "kind" | "pinnedRevision" | "capabilities"
> & {
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  progress: number;
  artifactRefs?: MediaRef[];
  error?: { code: string; retryable: boolean };
};
export interface JobExecutor {
  version: string;
  execute(req: JobRequest): Promise<Outcome<JobResult>>;
  status(key: string): Promise<Outcome<{ progress: number }>>;
  cancel(key: string): Promise<void>;
}
export type BrainOptions = {
  backend?: BackendAdapter;
  executor?: JobExecutor;
  migrate?: boolean;
  timeZone?: string;
  now?: () => number;
  seed?: () => string;
};
export interface Brain {
  create(ctx: CallerContext, input: { state: Json }): Promise<Outcome<Revision>>;
  head(ctx: CallerContext): Promise<Outcome<Revision>>;
  read(ctx: CallerContext, input?: { at?: string }): Promise<Outcome<Revision & { state: Json; timeZone: string }>>;
  apply(ctx: CallerContext, input: Write & { edits: Json[] }): Promise<Outcome<Written>>;
  revertTo(ctx: CallerContext, input: Write & { tx: string }): Promise<Outcome<Written>>;
  changesSince(ctx: CallerContext, input: { tx: string }): Promise<Outcome<{ tx: string; changes: ChangeSet[] }>>;
  describe(ctx: CallerContext, input: { budget: number }): Promise<Outcome<Json>>;
  trace(ctx: CallerContext, input: { query: Json }): Promise<Outcome<Json>>;
  verifyIntegrity(ctx: CallerContext): Promise<Outcome<Json>>;
  lastEdited(
    ctx: CallerContext,
    input?: { at?: string },
  ): Promise<Outcome<{ tx: string; actor: Actor; clockMs: number }>>;
  fork(
    ctx: CallerContext,
    input: { requestId: number; at?: string; target: CallerContext },
  ): Promise<Outcome<Revision & { sourceTx: string }>>;
  destroy(ctx: CallerContext): Promise<Outcome<{ destroyed: true }>>;
  submitJob(ctx: CallerContext, input: JobSubmission): Promise<Outcome<JobStatus>>;
  jobStatus(ctx: CallerContext, input: { key: string }): Promise<Outcome<JobStatus>>;
  cancelJob(ctx: CallerContext, input: { key: string }): Promise<Outcome<JobStatus>>;
  resumeJob(ctx: CallerContext, input: { key: string }): Promise<Outcome<JobStatus>>;
}

export type SqlValue = number | string | ArrayBuffer | null;
export interface Cursor<R> extends Iterable<R> {
  one(): R;
  toArray(): R[];
}
export interface Sql {
  readonly databaseSize: number;
  exec<R = Record<string, SqlValue>>(statement: string, ...args: SqlValue[]): Cursor<R>;
}
export type Pin = { organization: string; canvas: string; artifact: string };
export interface StorageAdapter {
  sql: Sql;
  exclusive<T>(step: () => Promise<T>): Promise<T>;
  atomic<T>(step: () => T): T;
  flush(): Promise<void>;
  deleteAll(): Promise<void>;
  registry(artifact: string): {
    markTombstone(pin: Pin): Promise<void>;
    tombstonePin(): Promise<Pin | null>;
  };
}
export interface StatefulBackendAdapter<S> {
  version: string;
  restore(base: unknown, file: Uint8Array | undefined, checkpoint: string | undefined, lazy: boolean): S;
  replay(session: S, delta: string, lazy: boolean, file?: Uint8Array): void;
  digest(session: S): string | Promise<string>;
  checkpoint(session: S): Uint8Array;
  close(session: S): void;
}
```
