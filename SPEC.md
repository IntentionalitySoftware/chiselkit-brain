# ChiselKit Head — portable control plane and job interface

Local prototype (not a published package). The shared ChiselKit standard governs. Extraction source: [Sheet milestone-12-verified](https://github.com/intentionalitysoftware/chiselkit-sheet/tree/ecb707b55a4cb451250d88df5a05d2fd9da8ac9c). See the proof status below before relying on a capability.

## Boundaries

* `src/index.ts` (`@chiselkit/head`): no Cloudflare, Node, Sheet or native imports. `StorageAdapter` owns single-writer serialization, atomic SQLite, explicit flush and erase. The portable protocol owns context checks, pin, tombstone recovery, unlocked fork, journal/receipt/checkpoint identity, catch-up, job dispatch and fencing. Domain engines own edits, inverse and exact changes. Host supplies time, entropy and zone. The lightweight default JSON backend uses one replacement state per `edits` array. A custom reducer must be deterministic and replayable from its inputs. Sheet has a separate stateful session adapter (its v1 RPC calls the artifact `workbook`); no spreadsheet or media parsing in core.
* `src/node.ts` (`@chiselkit/head/node`): `openNodeHead(options: HeadOptions & { directory: string }): Head & { close(): Promise<void> }`, one SQLite file per artifact, direct API, single owning Node process. Use Node 24+ with built-in TypeScript stripping. No workerd needed. Await close before opening another owner.
* `src/cloudflare.ts` (`@chiselkit/head/cloudflare`): `cloudflareStorage(ctx, registry)` wraps DO SQLite `transactionSync`, `sync`, `blockConcurrencyWhile` and `deleteAll`. `HeadObject` and `HeadService.call(ctx, method, input)` use an `ARTIFACTS` namespace. Wrap with `client((ctx,method,input) => env.HEAD.call(ctx,method,input))` for the direct API. Subclass `HeadObject` and supply `super(ctx,env,{executor})` for jobs. One DO per artifact plus independent tombstone pin, private service binding, no routes/public preview. No holding the target lock during forkSource. Workerd must not import `node.ts`. `waitUntil` extends lifetime, not a durable queue.

`src/runtime.ts` wraps JSON reducers in `StatefulBackendAdapter<Session>`; `sheet/backend.ts` implements that same interface with WASM handles. Both instantiate `Journal<S>` in `src/journal.ts` (same SQLite sequence, chunking, receipts, snapshots, verified replay, migration, catch-up) and `Lifecycle<S>` in `src/lifecycle.ts` (tenant pin, single-writer boundary, registry, destroy, fork). `sheet/index.ts` is the separate typed `Sheets` entrypoint + `WorkbookObject` using `cloudflareStorage`, not an unchanged upstream Worker. Sheet-specific SQL side indexes, wire schema and conflict policy stay in its adapter; `index` callbacks participate in the shared transaction. `BackendAdapter` alone is the pure JSON tier, not a WASM ABI. `scripts/generate-contract.mjs` takes domain schema data at build time; `dist/contract.ts` is the Sheet RPC surface, **not** the Video job API.

## Video integration

```ts
import { openNodeHead } from "../chiselkit-head/src/node.ts"
import type { CallerContext, JobExecutor, Json, MediaRef } from "../chiselkit-head/src/index.ts"

declare const executor: JobExecutor, source: MediaRef, timeline: Json
const client = openNodeHead({ directory: ".video-head", executor })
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

Caller allocates positive safe integer request IDs. Retry an uncertain write with the same body/key and a fresh `issuedAt` (−30s/+5s window). Job IDs have a separate namespace from edits. `apply(ctx, { requestId, baseTx: tx, edits: [nextTimeline] })` for replacement, `read(ctx, {at: tx})` for historical state. Submit an old tx with its matching old digest even after a newer edit. Video owns exact timebase, profile, validation of domain semantics and plan construction from that revision. Head verifies the revision pin, not semantic equivalence of an opaque plan to a timeline.

Head has exactly one compute port: `JobExecutor`. The host (e.g., CanvasView) owns execution placement, credentials, quotas and billing. `execute(req)` receives the spec below, not mode/requestId, and resolves at completion with an `Outcome<JobResult>`. `status(key)` returns current fractional progress [0,1]; `cancel(key)` is best-effort and must be idempotent. The host owns content-addressed storage, verifies hashes/size, preserves license notices, and never puts paths, media bytes, credentials, commands or process logs in project state. `MediaRef.sha256` is lowercase hex, `size` is bytes. The executor returns one or more artifact refs or a typed error. Head retains a bounded error code and retryability, not exception details.

`planHash` covers canonical JSON of kind, capabilities, pinned tx/digest, plan version, opaque plan, ordered input references and `backendVersion` (the executor's **semantic** version). Changing capabilities or semantic version invalidates the cache. Placement is not a field or a key input. `key` namespaces the hash by organization/canvas/artifact. Same plan/tenant shares a job independent of sync/async and request ID. A different plan on an existing request ID is `RequestMismatch`.

Job acceptance and claims commit before `execute`. `sync` awaits an attempt; `async` returns a ticket. `jobStatus` samples and persists nondecreasing progress. `cancelJob` marks cancellation before signaling the executor. Completion checks the current attempt; stale results cannot overwrite cancellation or resurrect a tombstone. `resumeJob` recovers interrupted jobs and retryable failures. Keep the semantic version stable while recovering. Durable dispatch identity **does not imply exactly-once external compute**; a crash after rendering and before recording the output may cause re-execution. The executor should deduplicate on `key`.

## Proof status

* **Head CHIS-107, Mac mini:** strict TypeScript, 10 tests including Node SQLite vs private workerd RPC with a stub executor, cancellation/late results, revision pinning, crash and explicit resume, cache, snapshot fallback, migration, 4 MB receipt splitting, fork and destroy. The browser bundle of `src/index.ts` contained only six portable modules.
* **Sheet CHIS-107:** all 26 seeded M10/M11/M12 candidate scripts passed together on the extraction, including Everystate trace conformance, process kills, poisoned-instance recycling, upgrade from M10, fork races, imports, limits, and operational checks. Actual 3,719,403-byte Rust WASM, SHA-256 `b82dd6371c48c352a4f273638fd7803797fe4e509543200e989e822d1062e8ec`, workerd 1.20261209.1. M12 median cold first read 338 ms for 18,267 cells/13,196 formulas at tx 338 (850 ms bound). Commands and test staging in [README.md](README.md); candidate steps only, not every upstream verify control, full temporal model checking or deployed performance. Sheet pin identifies upstream schema/engine, not a Head release.
* **Video CHIS-106, independent sibling evidence:** injected local Deckard `JobExecutor` on Node/SQLite and private workerd. Three dispatches per host despite retries; matching artifact refs and uncached renders. Tx 2 edited 90-frame MP4 SHA-256 `daa6e112ba603eff2968883c7bd022a0ca971c7a53ed69fa4862efe9a1275e60`. Head cross-checked the proof files read-only; the native integration run was Video's, not the stub tests above.
* **Boundaries:** local only, no live remote compute or deployment. SQLite is the current storage dialect; the JSON reducer's fast default is whole-state replacement, not a media graph editor. The host authenticates contexts, owns job placement and must reconcile unfinished tickets after restart. Opaque JSON still needs app-specific validation; Head checks pins and reference shape, not the content of external objects or every possible encoding of unsafe plan data.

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
  truncated?: true;
};
export type Write = { requestId: number; baseTx?: string; diffLimit?: number };
export type Inputs = { clockMs: number; seed: string; timeZone: string };
export interface BackendAdapter {
  version: string;
  apply(state: Json, edits: Json[], inputs: Inputs): Outcome<{ state: Json; edits: Json[]; previous: Json[] | null }>;
  transition?(state: Json, target: Json): Json[];
  describe?(state: Json, budget: number): Json;
  verifyIntegrity?(state: Json): Json;
  trace?(state: Json, query: Json): Json;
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
export type HeadOptions = {
  backend?: BackendAdapter;
  executor?: JobExecutor;
  migrate?: boolean;
  timeZone?: string;
  now?: () => number;
  seed?: () => string;
};
export interface Head {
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
