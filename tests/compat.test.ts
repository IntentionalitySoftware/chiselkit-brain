import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { canonical, jsonBackend, type CallerContext, type JobExecutor, type JobSubmission } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { tally } from "./tally.ts";
import { unsafeKeys, unsafeStrings } from "./notes.ts";
import { bundleWorker, serveWorker } from "./workerd.ts";

const BASE = "cba904eebae2fdc41a5ef108d3f50fda5c106e6b";

function context(artifact = "timeline"): CallerContext {
  return {
    version: 1,
    organization: "o",
    canvas: "c",
    artifact,
    issuedAt: Date.now(),
    actor: { kind: "agent", id: "a", label: "A" },
    role: "editor",
  };
}
function temp(t: { after: (cleanup: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "brain-compat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function checkout(dir: string) {
  const tar = execFileSync("git", ["archive", "--format=tar", BASE, "src"], { maxBuffer: 1 << 26 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  return join(dir, "src");
}
const executor = (count: () => void): JobExecutor => ({
  version: "compat-1",
  async execute() {
    count();
    return { ok: true, value: { artifactRefs: [{ sha256: "c".repeat(64), size: 3, mediaType: "video/mp4" }] } };
  },
  async status() {
    return { ok: true, value: { progress: 0 } };
  },
  async cancel() {},
});
const job = (digest: string): JobSubmission => ({
  pinnedRevision: { tx: "0", digest },
  capabilities: { hardware: "cpu", runtime: "test" },
  version: "v1",
  kind: "frame",
  mode: "sync",
  requestId: 1,
  plan: { n: 1, d: 24, label: "meet.google.com/abc" },
  inputRefs: [{ sha256: "a".repeat(64), size: 10, mediaType: "image/png" }],
});
const corpus: unknown[] = [
  0,
  -0,
  1e21,
  1.5e-7,
  -123.25,
  Number.MAX_SAFE_INTEGER,
  "",
  "Room 4B",
  "meet.google.com/abc-defg-hij",
  "é\u2028\u2029\ud800\u0000\"\\",
  null,
  true,
  [],
  {},
  [1, [2, [3, { z: 1, a: [null, false] }]]],
  { b: 1, a: 2, "": 3, "\u00e9": { y: [], x: {} }, "10": 0, "9": 1 },
  { state: { items: ["a", "abc"] }, timeZone: "America/Chicago" },
];

test("canonical() serializes every value it accepted at cba904e byte-for-byte; only the path refusal moved", async (t) => {
  const old = await import(pathToFileURL(join(checkout(temp(t)), "common.ts")).href);
  for (const value of corpus) assert.equal(canonical(value), old.canonical(value), JSON.stringify(value));
  for (const value of [...unsafeStrings, ...unsafeKeys.map((k) => ({ [k]: 1 })), { nest: [{ url: "x" }] }]) {
    assert.throws(() => old.canonical(value));
    assert.equal(typeof canonical(value), "string");
    assert.equal(canonical(value), JSON.stringify(value));
  }
  for (const value of [undefined, NaN, Infinity, () => 0, new Date(0), new Uint8Array(1), [undefined]]) {
    assert.throws(() => old.canonical(value));
    assert.throws(() => canonical(value));
  }
  let deep: unknown = 0;
  for (let i = 0; i < 100; i++) deep = [deep];
  assert.throws(() => old.canonical(deep));
  assert.throws(() => canonical(deep));
});

test("a Node store written at cba904e reopens without migration with the same identity, receipts and jobs", async (t) => {
  const dir = temp(t);
  const src = checkout(dir);
  const old = await import(pathToFileURL(join(src, "node.ts")).href);
  const oldIndex = await import(pathToFileURL(join(src, "index.ts")).href);
  const plainDir = join(dir, "plain");
  const kitDir = join(dir, "kit");
  let calls = 0;
  const count = () => calls++;
  const ctx = context();

  let h = old.openNodeBrain({ directory: plainDir, executor: executor(count) });
  const created = await h.create(ctx, { state: { title: "Standup", room: "Room 4B" } });
  assert.ok(created.ok);
  const receipts = [];
  for (let i = 1; i <= 66; i++) receipts.push(await h.apply(ctx, { requestId: i, edits: [{ n: i, at: "meet.google.com/x" }] }));
  const jobStatus = await h.submitJob(ctx, job(created.value.digest));
  assert.equal(jobStatus.value?.status, "completed");
  const before = {
    head: await h.head(ctx),
    read: await h.read(ctx),
    readAt: await h.read(ctx, { at: "10" }),
    changes: await h.changesSince(ctx, { tx: "60" }),
    conflict: await h.apply(ctx, { requestId: 99, baseTx: "3", edits: [0] }),
    verify: await h.verifyIntegrity(ctx),
  };
  await h.close();
  const k = old.openNodeBrain({ directory: kitDir, backend: oldIndex.jsonBackend(tally) });
  const kitCreated = await k.create(ctx, { state: { items: ["a"] } });
  const kitWritten = await k.apply(ctx, { requestId: 1, edits: [{ add: ["abc", "defg"] }], diffLimit: 5 });
  const kitBefore = { head: await k.head(ctx), read: await k.read(ctx), changes: await k.changesSince(ctx, { tx: "0" }) };
  await k.close();

  h = openNodeBrain({ directory: plainDir, executor: executor(count) });
  assert.deepEqual(await h.head(ctx), before.head);
  assert.deepEqual(before.head.value.engine, "head-json-v1");
  assert.deepEqual(await h.read(ctx), before.read);
  assert.deepEqual(await h.read(ctx, { at: "10" }), before.readAt);
  assert.deepEqual(await h.changesSince(ctx, { tx: "60" }), before.changes);
  assert.deepEqual(await h.apply(ctx, { requestId: 99, baseTx: "3", edits: [0] }), before.conflict);
  assert.deepEqual(await h.verifyIntegrity(ctx), before.verify);
  for (const [i, receipt] of receipts.entries())
    assert.deepEqual(await h.apply(ctx, { requestId: i + 1, edits: [{ n: i + 1, at: "meet.google.com/x" }] }), receipt);
  assert.deepEqual(await h.submitJob(ctx, { ...job(created.value.digest), requestId: 2 }), jobStatus);
  assert.deepEqual(await h.jobStatus(ctx, { key: jobStatus.value.key }), jobStatus);
  assert.equal(calls, 1);
  const next = await h.apply(ctx, { requestId: 67, baseTx: "66", edits: [{ url: "https://zoom.us/j/1" }] });
  assert.ok(next.ok);
  assert.equal(next.value.tx, "67");
  await h.close();

  const kit = openNodeBrain({ directory: kitDir, backend: jsonBackend(tally) });
  assert.deepEqual(await kit.head(ctx), kitBefore.head);
  assert.deepEqual(await kit.read(ctx), kitBefore.read);
  assert.deepEqual(await kit.changesSince(ctx, { tx: "0" }), kitBefore.changes);
  assert.deepEqual(await kit.apply(ctx, { requestId: 1, edits: [{ add: ["abc", "defg"] }], diffLimit: 5 }), kitWritten);
  const origin = await kit.read(ctx, { at: "0" });
  assert.ok(origin.ok);
  assert.equal(origin.value.digest, kitCreated.value.digest);
  await kit.close();

  for (const directory of [plainDir, kitDir]) {
    const files = execFileSync("ls", [directory], { encoding: "utf8" }).split("\n").filter(Boolean);
    for (const file of files) {
      const db = new DatabaseSync(join(directory, file));
      const migrations = db.prepare("SELECT name FROM sqlite_master WHERE name='migrations'").get();
      if (migrations) assert.equal(db.prepare("SELECT count(*) AS n FROM migrations").get()?.n, 0);
      db.close();
    }
  }
});

test("a workerd store written at cba904e reopens under the new runtime with the same identity and jobs", async (t) => {
  const dir = temp(t);
  const src = checkout(dir);
  const work = join(dir, "worker");
  mkdirSync(work);
  const entry = (from: string) => `
    import {BrainObject} from ${JSON.stringify(from)}
    export {BrainService,default} from ${JSON.stringify(from)}
    export class TestObject extends BrainObject {
      constructor(ctx,env) {
        super(ctx,env,{executor:{version:"compat-1",async status(){return {ok:true,value:{progress:0}}},async cancel(){},
          async execute() { return {ok:true,value:{artifactRefs:[{sha256:"${"c".repeat(64)}",size:3,mediaType:"video/mp4"}]}} }}})
      }
    }`;
  await bundleWorker(work, entry(join(src, "cloudflare.ts")), "brain-compat-smoke");
  let worker = await serveWorker(work, () => context());
  t.after(() => worker.stop());
  const created = await worker.call("create", { state: { title: "Standup" } });
  assert.ok(created.ok, JSON.stringify(created));
  const written = await worker.call("apply", { requestId: 1, edits: [{ room: "Room 4B" }] });
  assert.ok(written.ok);
  const submitted = await worker.call("submitJob", job(created.value.digest));
  assert.equal(submitted.value?.status, "completed");
  const before = { head: await worker.call("head"), read: await worker.call("read"), changes: await worker.call("changesSince", { tx: "0" }) };
  await worker.stop();

  await bundleWorker(work, entry("@chiselkit/brain/cloudflare"), "brain-compat-smoke");
  worker = await serveWorker(work, () => context());
  assert.deepEqual(await worker.call("head"), before.head);
  assert.deepEqual(await worker.call("read"), before.read);
  assert.deepEqual(await worker.call("changesSince", { tx: "0" }), before.changes);
  assert.deepEqual(await worker.call("apply", { requestId: 1, edits: [{ room: "Room 4B" }] }), written);
  assert.deepEqual(await worker.call("submitJob", { ...job(created.value.digest), requestId: 2 }), submitted);
  assert.deepEqual(await worker.call("jobStatus", { key: submitted.value.key }), submitted);
  const next = await worker.call("apply", { requestId: 2, baseTx: "1", edits: [{ url: "https://zoom.us/j/1" }] });
  assert.equal(next.value?.tx, "2", JSON.stringify(next));
});
