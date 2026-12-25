import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { jsonBackend, LIMITS, type CallerContext, type Json, type Kit } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { bundleWorker, serveWorker } from "./workerd.ts";

const BASE = "805908b48a58866096b59e4d87d687b60f2e6ec5";

type Grid = { cells: string[] };
type Edit = { fill: number } | { set: number; at: number };
const value = (k: number, i: number) => `v${k}-${(i * 2654435761) % 1000003}`;
const grid: Kit<Grid, Edit, Json[], Grid, Json[]> = {
  version: "grid-v1",
  checkpoint: (s) => ({ cells: [...s.cells] }),
  restore: (s) => ({ cells: [...s.cells] }),
  apply(s, edits) {
    const cells = [...s.cells];
    const changes: Json[] = [];
    const previous: Json[] = [];
    for (const e of edits) {
      const targets = "fill" in e ? cells.map((_, i) => i) : [e.at];
      const k = "fill" in e ? e.fill : e.set;
      for (const i of targets) {
        previous.push({ cell: i, value: cells[i] });
        cells[i] = value(k, i);
        changes.push({ cell: i, value: cells[i] });
      }
    }
    return { ok: true, value: { state: { cells }, changes, previous: [{ restore: previous }] } };
  },
};
const initial = (n: number): Grid => ({ cells: Array.from({ length: n }, (_, i) => value(0, i)) });

function context(artifact = "grid"): CallerContext {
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
  const dir = mkdtempSync(join(tmpdir(), "brain-storage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function artifactDb<T>(directory: string, step: (db: DatabaseSync, file: string) => T): T {
  for (const file of readdirSync(directory)) {
    const db = new DatabaseSync(join(directory, file));
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='journal'").get()) return step(db, join(directory, file));
    } finally {
      db.close();
    }
  }
  assert.fail("No journal");
}
function checkout(dir: string) {
  const tar = execFileSync("git", ["archive", "--format=tar", BASE, "src"], { maxBuffer: 1 << 26 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  return join(dir, "src");
}
async function history(h: ReturnType<typeof openNodeBrain>, ctx: CallerContext, edits: number, sinces: string[]) {
  return {
    head: await h.head(ctx),
    read: await h.read(ctx),
    readAt: await h.read(ctx, { at: "1" }),
    changes: await Promise.all(sinces.map((tx) => h.changesSince(ctx, { tx }))),
    edits,
  };
}

test("wide edits store compressed receipts and journal rows and reference changes from the receipt", async (t) => {
  const directory = temp(t);
  const ctx = context();
  const cells = 2000;
  const edits = 40;
  let h = openNodeBrain({ directory, backend: jsonBackend(grid) });
  assert.ok((await h.create(ctx, { state: grid.checkpoint(initial(cells)) })).ok);
  const receipts = [];
  for (let k = 1; k <= edits; k++) receipts.push(await h.apply(ctx, { requestId: k, edits: [{ fill: k }] }));
  const narrow = await h.apply(ctx, { requestId: edits + 1, edits: [{ set: 99, at: 3 }] });
  receipts.push(narrow);
  assert.ok(receipts.every((r) => r.ok));
  const before = await history(h, ctx, edits, ["0", String(edits - 2)]);
  await h.close();

  const stateBytes = JSON.stringify(initial(cells)).length;
  artifactDb(directory, (db, file) => {
    const kinds = db.prepare("SELECT typeof(result) AS kind, count(*) AS n FROM receipts GROUP BY kind ORDER BY kind").all();
    assert.deepEqual(kinds.map((r) => [r.kind, r.n]), [["blob", edits], ["text", 1]]);
    const refs = db.prepare("SELECT count(*) AS n FROM changes WHERE hex(substr(data,1,1))='00'").get();
    assert.equal(refs?.n, edits);
    const retained = db.prepare("SELECT max(length(data)) AS n FROM changes WHERE hex(substr(data,1,1))='00'").get();
    assert.ok(Number(retained?.n) < 32);
    assert.equal(db.prepare("SELECT typeof(delta) AS kind FROM journal WHERE seq=1").get()?.kind, "blob");
    assert.ok(statSync(file).size / edits < 1.5 * stateBytes, `${statSync(file).size / edits} bytes per edit`);
  });

  h = openNodeBrain({ directory, backend: jsonBackend(grid), seed: () => "other" });
  assert.deepEqual(await history(h, ctx, edits, ["0", String(edits - 2)]), before);
  for (const [i, receipt] of receipts.entries()) {
    const edit: Edit = i < edits ? { fill: i + 1 } : { set: 99, at: 3 };
    assert.deepEqual(await h.apply(ctx, { requestId: i + 1, edits: [edit] }), receipt);
  }
  const mismatch = await h.apply(ctx, { requestId: 1, edits: [{ fill: 2 }] });
  assert.equal(!mismatch.ok && mismatch.code, "RequestMismatch");
  const reverted = await h.revertTo(ctx, { requestId: 100, tx: "0" });
  assert.equal(!reverted.ok && reverted.code, "Unsupported");
  const forked = await h.fork(ctx, { requestId: 101, at: "7", target: context("copy") });
  assert.ok(forked.ok);
  const copy = await h.read(context("copy"));
  const seven = await h.read(ctx, { at: "7" });
  assert.ok(copy.ok && seven.ok);
  assert.deepEqual(copy.value.state, seven.value.state);
  await h.close();
});

test("changes outside the changesSince window are pruned while the window, receipts and history stay intact", async (t) => {
  const directory = temp(t);
  const ctx = context();
  const window = LIMITS.maxChangesSinceTx;
  const edits = window + 6;
  let h = openNodeBrain({ directory });
  assert.ok((await h.create(ctx, { state: 0 })).ok);
  const first = await h.apply(ctx, { requestId: 1, edits: [1] });
  for (let k = 2; k <= edits; k++) assert.ok((await h.apply(ctx, { requestId: k, edits: [k] })).ok);
  const head = String(edits);
  const oldest = String(edits - window);
  const full = await h.changesSince(ctx, { tx: oldest });
  assert.ok(full.ok);
  assert.equal(full.value.changes.length, window);
  assert.deepEqual(full.value.changes[0], { tx: String(edits - window + 1), edits: [edits - window + 1] });
  assert.deepEqual(full.value.changes.at(-1), { tx: head, edits: [edits] });
  const gap = await h.changesSince(ctx, { tx: String(edits - window - 1) });
  assert.deepEqual(gap, { ok: false, code: "ChangesUnavailable", message: "ChangesUnavailable", details: { headTx: head, reason: "gap" } });
  await h.close();

  artifactDb(directory, (db) => {
    const rows = db.prepare("SELECT count(DISTINCT seq) AS n, min(seq) AS low FROM changes").get();
    assert.equal(rows?.n, window);
    assert.equal(rows?.low, edits - window + 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM receipts").get()?.n, edits);
    assert.equal(db.prepare("SELECT count(*) AS n FROM journal").get()?.n, edits + 1);
  });

  h = openNodeBrain({ directory });
  assert.deepEqual(await h.changesSince(ctx, { tx: oldest }), full);
  assert.deepEqual(await h.apply(ctx, { requestId: 1, edits: [1] }), first);
  const old = await h.read(ctx, { at: "1" });
  assert.ok(old.ok);
  assert.equal(old.value.state, 1);
  await h.close();
});

test("a store with wide edits written at 805908b reopens with identical receipts, changes and history, then appends", async (t) => {
  const dir = temp(t);
  const src = checkout(dir);
  const old = await import(pathToFileURL(join(src, "node.ts")).href);
  const oldIndex = await import(pathToFileURL(join(src, "index.ts")).href);
  const directory = join(dir, "store");
  const ctx = context();
  const edits = 6;
  let h = old.openNodeBrain({ directory, backend: oldIndex.jsonBackend(grid) });
  assert.ok((await h.create(ctx, { state: grid.checkpoint(initial(500)) })).ok);
  const receipts = [];
  for (let k = 1; k <= edits; k++) receipts.push(await h.apply(ctx, { requestId: k, edits: [{ fill: k }] }));
  const before = await history(h, ctx, edits, ["0", "3"]);
  await h.close();
  artifactDb(directory, (db) =>
    assert.equal(db.prepare("SELECT count(*) AS n FROM receipts WHERE typeof(result)='blob'").get()?.n, 0),
  );

  h = openNodeBrain({ directory, backend: jsonBackend(grid) });
  assert.deepEqual(await history(h, ctx, edits, ["0", "3"]), before);
  for (const [i, receipt] of receipts.entries())
    assert.deepEqual(await h.apply(ctx, { requestId: i + 1, edits: [{ fill: i + 1 }] }), receipt);
  const next = await h.apply(ctx, { requestId: edits + 1, edits: [{ fill: 70 }] });
  assert.ok(next.ok);
  const all = await h.changesSince(ctx, { tx: "0" });
  assert.ok(all.ok && before.changes[0].ok);
  assert.deepEqual(all.value.changes.slice(0, edits), before.changes[0].value.changes);
  await h.close();
});

test("a store with only small rows keeps the prior format and still opens at 805908b", async (t) => {
  const dir = temp(t);
  const src = checkout(dir);
  const old = await import(pathToFileURL(join(src, "node.ts")).href);
  const directory = join(dir, "store");
  const ctx = context();
  let h = openNodeBrain({ directory });
  assert.ok((await h.create(ctx, { state: { title: "Standup" } })).ok);
  const receipts = [];
  for (let k = 1; k <= 5; k++) receipts.push(await h.apply(ctx, { requestId: k, edits: [{ title: "Standup " + k }] }));
  const before = await history(h, ctx, 5, ["0"]);
  await h.close();
  artifactDb(directory, (db) => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM journal WHERE typeof(delta)<>'text'").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM receipts WHERE typeof(result)<>'text'").get()?.n, 0);
  });
  h = old.openNodeBrain({ directory });
  assert.deepEqual(await history(h, ctx, 5, ["0"]), before);
  for (const [i, receipt] of receipts.entries())
    assert.deepEqual(await h.apply(ctx, { requestId: i + 1, edits: [{ title: "Standup " + (i + 1) }] }), receipt);
  await h.close();
});

test("workerd Durable Object SQLite stores and serves compressed rows across a restart", async (t) => {
  const dir = temp(t);
  const work = join(dir, "worker");
  mkdirSync(work);
  await bundleWorker(
    work,
    `import {BrainObject} from "@chiselkit/brain/cloudflare"
    export {BrainService,default} from "@chiselkit/brain/cloudflare"
    export class TestObject extends BrainObject {}`,
    "brain-storage",
  );
  let worker = await serveWorker(work, () => context());
  t.after(() => worker.stop());
  const state = initial(1500);
  assert.ok((await worker.call("create", { state })).ok);
  const receipts = [];
  for (let k = 1; k <= 4; k++)
    receipts.push(await worker.call("apply", { requestId: k, edits: [{ cells: state.cells.map((_, i) => value(k, i)) }] }));
  assert.ok(receipts.every((r) => r.ok));
  const before = { read: await worker.call("read"), at: await worker.call("read", { at: "2" }), changes: await worker.call("changesSince", { tx: "1" }) };
  assert.equal(before.changes.value.changes.length, 3);
  await worker.stop();
  worker = await serveWorker(work, () => context());
  assert.deepEqual(await worker.call("read"), before.read);
  assert.deepEqual(await worker.call("read", { at: "2" }), before.at);
  assert.deepEqual(await worker.call("changesSince", { tx: "1" }), before.changes);
  for (const [i, receipt] of receipts.entries())
    assert.deepEqual(
      await worker.call("apply", { requestId: i + 1, edits: [{ cells: state.cells.map((_, j) => value(i + 1, j)) }] }),
      receipt,
    );
});
