import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonBackend, type CallerContext, type JobExecutor, type JobSubmission, type Json } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { notes, unsafeKeys, unsafeStrings, type Edit, type Entries } from "./notes.ts";
import { bundleWorker, serveWorker } from "./workerd.ts";

function context(artifact = "calendar"): CallerContext {
  return {
    version: 1,
    organization: "o",
    canvas: "c",
    artifact,
    issuedAt: Date.now(),
    actor: { kind: "person", id: "p", label: "Editor" },
    role: "editor",
  };
}
function temp(t: { after: (cleanup: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "brain-opaque-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function reference(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(reference).join(",") + "]";
  if (v && typeof v === "object")
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + reference((v as Record<string, unknown>)[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(v);
}
const digestOf = (state: Json, timeZone = "UTC") =>
  createHash("sha256").update(reference({ state, timeZone })).digest("hex");

const event = (i: number): Json => ({
  UID: unsafeStrings[i % unsafeStrings.length],
  LOCATION: unsafeStrings[(i + 1) % unsafeStrings.length],
  DESCRIPTION: unsafeStrings[(i + 2) % unsafeStrings.length],
  ...Object.fromEntries(unsafeKeys.map((k, j) => [k, unsafeStrings[(i + j) % unsafeStrings.length]])),
  [unsafeStrings[(i + 3) % unsafeStrings.length]]: { nested: [unsafeStrings[i % unsafeStrings.length]] },
});
const initial: Entries = Object.fromEntries(unsafeStrings.slice(0, 4).map((s, i) => [s, event(i)]));
const edits: Edit[][] = [
  [
    { id: "https://zoom.us/j/81234567890", set: { url: "data:text/plain,hi", path: "/cc the team" } },
    { id: "calendar/2027/standup.ics", set: event(7) },
  ],
  [
    { id: "/cc the team", set: null },
    { id: "\\\\server\\share\\invite.ics", set: [unsafeStrings, { bytes: "C:\\x.bin", base64: "~/x" }] },
  ],
];
const expected = (() => {
  let state = initial;
  for (const batch of edits) {
    const r = notes.apply(state, batch, { clockMs: 0, seed: "", timeZone: "UTC" });
    assert.ok(r.ok);
    state = r.value.state;
  }
  return notes.checkpoint(state) as Json;
})();

type Call = (method: string, input?: unknown) => Promise<any>;
async function scenario(call: Call) {
  return {
    created: await call("create", { state: notes.checkpoint(initial) as Json }),
    first: await call("apply", { requestId: 1, baseTx: "0", edits: edits[0] }),
    second: await call("apply", { requestId: 2, baseTx: "1", edits: edits[1] }),
    retry: await call("apply", { requestId: 1, baseTx: "0", edits: edits[0] }),
    conflict: await call("apply", { requestId: 3, baseTx: "0", edits: edits[1] }),
    head: await call("head"),
    read: await call("read"),
    readAt: await call("read", { at: "1" }),
    changes: await call("changesSince", { tx: "0" }),
    describe: await call("describe", { budget: 100000 }),
    trace: await call("trace", { query: { id: "calendar/2027/standup.ics" } }),
    verify: await call("verifyIntegrity"),
  };
}
function check(r: Awaited<ReturnType<typeof scenario>>) {
  for (const [name, value] of Object.entries(r))
    if (name !== "conflict") assert.equal(value.ok, true, `${name}: ${JSON.stringify(value)}`);
  assert.equal(r.created.value.digest, digestOf(notes.checkpoint(initial) as Json));
  assert.deepEqual(r.read.value.state, expected);
  assert.equal(r.read.value.digest, digestOf(expected));
  assert.deepEqual(r.head.value, { tx: "2", digest: digestOf(expected), engine: "notes-v1" });
  assert.equal(r.second.value.digest, r.head.value.digest);
  assert.deepEqual(r.retry, r.first);
  assert.deepEqual(r.conflict, { ok: false, code: "Conflict", message: "Conflict", details: { headTx: "2" } });
  assert.deepEqual(r.first.value.changes.edits[0], {
    id: "https://zoom.us/j/81234567890",
    before: initial["https://zoom.us/j/81234567890"],
    after: edits[0][0].set,
  });
  assert.deepEqual(r.first.value.previous[1], {
    id: "https://zoom.us/j/81234567890",
    set: initial["https://zoom.us/j/81234567890"],
  });
  assert.deepEqual(
    r.changes.value.changes.map((c: { tx: string }) => c.tx),
    ["1", "2"],
  );
  assert.deepEqual(r.changes.value.changes[1].edits[1].after, edits[1][1].set);
  assert.equal(r.readAt.value.digest, r.first.value.digest);
  assert.deepEqual(r.trace.value, event(7));
  assert.ok(r.describe.value.ids.includes("\\\\server\\share\\invite.ics"));
}

test("opaque domain state and edits accept path-, URL- and data-like strings and keys on Node, after reopen", async (t) => {
  const directory = temp(t);
  const options = { directory, backend: jsonBackend(notes) };
  let brain = openNodeBrain(options);
  t.after(() => brain.close());
  const call: Call = (method, input = {}) => (brain as any)[method](context(), input);
  const result = await scenario(call);
  check(result);
  await brain.close();
  brain = openNodeBrain(options);
  assert.deepEqual(await call("head"), result.head);
  assert.deepEqual(await call("read"), result.read);
  assert.deepEqual(await call("describe", { budget: 100000 }), result.describe);
  assert.deepEqual(await call("verifyIntegrity"), result.verify);
  assert.deepEqual(await call("read", { at: "1" }), result.readAt);
  assert.deepEqual(await call("changesSince", { tx: "0" }), result.changes);
  assert.deepEqual(await call("apply", { requestId: 1, baseTx: "0", edits: edits[0] }), result.first);
  assert.equal((await call("apply", { requestId: 1, edits: edits[1] })).code, "RequestMismatch");

  const replacement = openNodeBrain({ directory: join(directory, "replacement") });
  t.after(() => replacement.close());
  const state = { unsafeStrings, ...Object.fromEntries(unsafeKeys.map((k) => [k, k])) };
  const created = await replacement.create(context("plain"), { state });
  assert.ok(created.ok);
  assert.equal(created.value.digest, digestOf(state));
  const written = await replacement.apply(context("plain"), { requestId: 1, edits: [unsafeStrings] });
  assert.ok(written.ok);
  assert.deepEqual(written.value.previous, [state]);
  assert.equal(written.value.digest, digestOf(unsafeStrings));
});

test("private workerd stores the same opaque content with identical digests, and after restart", async (t) => {
  const dir = temp(t);
  await bundleWorker(
    dir,
    `import {BrainObject} from "@chiselkit/brain/cloudflare"
    import {jsonBackend} from "@chiselkit/brain"
    import {notes} from "./tests/notes.ts"
    export {BrainService,default} from "@chiselkit/brain/cloudflare"
    export class TestObject extends BrainObject {
      constructor(ctx,env) { super(ctx,env,{backend:jsonBackend(notes)}) }
    }`,
    "brain-opaque-smoke",
  );
  let worker = await serveWorker(dir, () => context());
  t.after(() => worker.stop());
  const remote = await scenario(worker.call);
  check(remote);
  const local = openNodeBrain({ directory: join(dir, "local"), backend: jsonBackend(notes) });
  t.after(() => local.close());
  assert.deepEqual(remote, await scenario((method, input = {}) => (local as any)[method](context(), input)));
  await worker.stop();
  worker = await serveWorker(dir, () => context());
  assert.deepEqual(await worker.call("head"), remote.head);
  assert.deepEqual(await worker.call("read"), remote.read);
  assert.deepEqual(await worker.call("changesSince", { tx: "0" }), remote.changes);
  assert.deepEqual(await worker.call("apply", { requestId: 2, baseTx: "1", edits: edits[1] }), remote.second);
});

const spreadsheetTypes = [
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.oasis.opendocument.spreadsheet",
];
const pathLikeMediaTypes = [
  "/tmp/input.xlsx",
  "https://example.com/report.xlsx",
  "file:///Users/someone/report.xlsx",
  "data:text/plain,hi",
  "C:\\exports\\report.xlsx",
  "~/exports/report.xlsx",
  "\\\\server\\share\\report.xlsx",
  "./exports/report.xlsx",
  "exports/2027/report.xlsx",
];

test("media refs keep their own format check: dotted MIME subtypes pass on input and output", async (t) => {
  let mediaType = spreadsheetTypes[0];
  const seen: string[][] = [];
  const executor: JobExecutor = {
    version: "media-1",
    async execute(req) {
      seen.push(req.inputRefs.map((r) => r.mediaType));
      return { ok: true, value: { artifactRefs: [{ sha256: "d".repeat(64), size: 2, mediaType }] } };
    },
    async status() {
      return { ok: true, value: { progress: 0 } };
    },
    async cancel() {},
  };
  const brain = openNodeBrain({ directory: temp(t), executor });
  t.after(() => brain.close());
  const ctx = context("workbook");
  const created = await brain.create(ctx, { state: {} });
  assert.ok(created.ok);
  let requestId = 0;
  for (const type of spreadsheetTypes) {
    mediaType = type;
    const done = await brain.submitJob(ctx, {
      pinnedRevision: { tx: "0", digest: created.value.digest },
      capabilities: { hardware: "cpu", runtime: "test" },
      version: "v1",
      kind: "export",
      mode: "sync",
      requestId: ++requestId,
      plan: { sheet: requestId },
      inputRefs: [{ sha256: "a".repeat(64), size: 10, mediaType: type }],
    });
    assert.ok(done.ok, JSON.stringify(done));
    assert.equal(done.value.status, "completed", type);
    assert.deepEqual(done.value.artifactRefs, [{ sha256: "d".repeat(64), size: 2, mediaType: type }]);
    const again = await brain.jobStatus(ctx, { key: done.value.key });
    assert.deepEqual(again, done);
  }
  assert.deepEqual(seen, spreadsheetTypes.map((type) => [type]));
});

test("job plans, refs, pins and results still refuse paths, URLs, inline data and reference keys", async (t) => {
  const directory = temp(t);
  let mediaType = "video/mp4";
  let calls = 0;
  const executor: JobExecutor = {
    version: "guard-1",
    async execute() {
      calls++;
      return { ok: true, value: { artifactRefs: [{ sha256: "b".repeat(64), size: 1, mediaType }] } };
    },
    async status() {
      return { ok: true, value: { progress: 0 } };
    },
    async cancel() {},
  };
  const brain = openNodeBrain({ directory, executor, backend: jsonBackend(notes) });
  t.after(() => brain.close());
  const ctx = context();
  const created = await brain.create(ctx, { state: notes.checkpoint(initial) as Json });
  assert.ok(created.ok);
  const input: JobSubmission = {
    pinnedRevision: { tx: "0", digest: created.value.digest },
    capabilities: { hardware: "cpu", runtime: "test" },
    version: "v1",
    kind: "export",
    mode: "sync",
    requestId: 1,
    plan: { events: ["calendar"], range: [0, 1] },
    inputRefs: [{ sha256: "a".repeat(64), size: 10, mediaType: "text/calendar" }],
  };
  const done = await brain.submitJob(ctx, input);
  assert.ok(done.ok);
  assert.equal(done.value.status, "completed");
  assert.equal(calls, 1);
  const refused = async (submission: JobSubmission, caller = ctx) => {
    const r = await brain.submitJob(caller, submission);
    assert.deepEqual(r, { ok: false, code: "InvalidRequest", message: "InvalidRequest" }, JSON.stringify(submission));
  };
  let id = 1;
  for (const s of unsafeStrings) {
    await refused({ ...input, requestId: ++id, plan: s });
    await refused({ ...input, requestId: ++id, plan: { events: [{ at: s }] } });
    await refused({ ...input, requestId: ++id, plan: { [s]: 1 } });
    await refused({ ...input, requestId: ++id, version: s });
  }
  for (const k of unsafeKeys) {
    await refused({ ...input, requestId: ++id, plan: { [k]: "x" } });
    await refused({ ...input, requestId: ++id, plan: [{ deep: { [k]: 1 } }] });
    await refused({ ...input, requestId: ++id, inputRefs: [{ ...input.inputRefs[0], [k]: "x" } as never] });
  }
  await refused({ ...input, requestId: ++id, capabilities: { hardware: "cpu", runtime: "./bin" } });
  const pinned = context("calendar/2027/standup.ics");
  const other = await brain.create(pinned, { state: notes.checkpoint(initial) as Json });
  assert.ok(other.ok);
  await refused({ ...input, requestId: ++id }, pinned);
  assert.equal(calls, 1);

  for (const type of pathLikeMediaTypes) {
    await refused({ ...input, requestId: ++id, inputRefs: [{ ...input.inputRefs[0], mediaType: type }] });
    mediaType = type;
    const bad = await brain.submitJob(ctx, { ...input, requestId: ++id, plan: { output: id } });
    assert.ok(bad.ok);
    assert.equal(bad.value.status, "failed", type);
    assert.deepEqual(bad.value.error, { code: "InvalidOutput", retryable: false });
    assert.equal(bad.value.artifactRefs, undefined);
  }
});
