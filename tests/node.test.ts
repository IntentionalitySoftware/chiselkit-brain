import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { openNodeBrain } from "@chiselkit/brain/node";
import {
  hash,
  replacementBackend,
  type CallerContext,
  type JobExecutor,
  type JobSubmission,
  type MediaRef,
  type Outcome,
} from "@chiselkit/brain";

function context(artifact = "timeline"): CallerContext {
  return {
    version: 1,
    organization: "one",
    canvas: "canvas",
    artifact,
    issuedAt: Date.now(),
    actor: { kind: "agent", id: "a", label: "A" },
    role: "editor",
  };
}
function unwrap<T>(result: Outcome<T>) {
  if (!result.ok) assert.fail(result.code);
  return result.value;
}
function refused(result: Outcome<unknown>, code: string) {
  assert.equal(!result.ok && result.code, code);
}
const media: MediaRef = { sha256: "a".repeat(64), size: 10, mediaType: "image/png" };
const control = {
  async status() {
    return { ok: true as const, value: { progress: 0 } };
  },
  async cancel() {},
};
const output: MediaRef = { ...media, sha256: "b".repeat(64) };
function frame(rev: { tx: string; digest: string }): JobSubmission {
  return {
    pinnedRevision: { tx: rev.tx, digest: rev.digest },
    capabilities: { hardware: "cpu", runtime: "test" },
    version: "v1",
    kind: "frame",
    mode: "sync",
    requestId: 1,
    plan: { n: 1, d: 24 },
    inputRefs: [media],
  };
}
function temp(t: { after: (cleanup: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "brain-runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function inspect(directory: string, step: (db: DatabaseSync) => void) {
  for (const file of readdirSync(directory)) {
    const db = new DatabaseSync(join(directory, file));
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='journal'").get()) return step(db);
    } finally {
      db.close();
    }
  }
  assert.fail("No journal");
}

test("cold replay, conflict, changes, exact receipts, historical fork and permanent deletion", async (t) => {
  const directory = temp(t);
  let h = openNodeBrain({ directory });
  assert.throws(() => openNodeBrain({ directory }), /exclusive ownership/);
  const ctx = context();
  refused(await h.create({ ...ctx, issuedAt: ctx.issuedAt - 30001 }, { state: 0 }), "InvalidContext");
  unwrap(await h.create(ctx, { state: 0 }));
  refused(await h.read({ ...ctx, canvas: "other" }), "TenantMismatch");
  refused(await h.apply({ ...ctx, role: "viewer" }, { requestId: 1, edits: [1] }), "RoleForbidden");
  const input = { requestId: 1, edits: [1], baseTx: "0", diffLimit: 0 };
  const replies = await Promise.all(Array.from({ length: 8 }, () => h.apply(ctx, input)));
  assert.ok(replies.every((r) => unwrap(r).tx === "1" && unwrap(r).truncated));
  refused(await h.apply(ctx, { ...input, edits: [2] }), "RequestMismatch");
  refused(await h.apply(ctx, { ...input, requestId: 2 }), "Conflict");
  assert.deepEqual(unwrap(await h.changesSince(ctx, { tx: "0" })).changes, [{ tx: "1", edits: [1] }]);
  assert.equal(unwrap(await h.revertTo(ctx, { tx: "0", requestId: 2 })).tx, "2");
  const target = { ...context("clone"), organization: "two" };
  const fork = { target, requestId: 3, at: "1" };
  const copy = unwrap(await h.fork(ctx, fork));
  assert.equal(copy.sourceTx, "1");
  assert.equal(unwrap(await h.read(target)).state, 1);
  const crossing = await Promise.all([
    h.fork(ctx, { requestId: 4, target }),
    h.fork(target, { requestId: 4, target: ctx }),
  ]);
  crossing.forEach((r) => refused(r, "ArtifactExists"));
  unwrap(await h.destroy(ctx));
  await h.close();
  h = openNodeBrain({ directory });
  refused(await h.create(ctx, { state: 0 }), "Deleted");
  assert.deepEqual(unwrap(await h.fork(ctx, fork)), copy);
  assert.equal(unwrap(await h.read(target)).state, 1);
  await h.close();
});

test("a process exit during execution leaves a resumable durable claim and stable key", async (t) => {
  const directory = temp(t);
  const ctx = context();
  const init = openNodeBrain({ directory });
  const input = frame(unwrap(await init.create(ctx, { state: 0 })));
  await init.close();
  const processResult = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openNodeBrain } from "@chiselkit/brain/node";
    import { writeSync } from "node:fs";
    const h = openNodeBrain({directory:${JSON.stringify(directory)},executor:{
      version:"crash-test", async execute(req) { writeSync(1,req.key); process.exit(23) }
    }});
    await h.submitJob(${JSON.stringify(ctx)},${JSON.stringify(input)});
  `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(processResult.status, 23, processResult.stderr);
  const key = processResult.stdout;
  assert.match(key, /^[a-f0-9]{64}$/);
  let calls = 0;
  const executor: JobExecutor = {
    version: "crash-test",
    ...control,
    async execute(req) {
      calls++;
      assert.equal(req.key, key);
      return { ok: true, value: { artifactRefs: [output] } };
    },
  };
  const recovered = openNodeBrain({ directory, executor });
  assert.equal(unwrap(await recovered.jobStatus(ctx, { key })).status, "running");
  unwrap(await recovered.resumeJob(ctx, { key }));
  await recovered.close();
  const last = openNodeBrain({ directory, executor });
  assert.equal(unwrap(await last.submitJob(ctx, input)).status, "completed");
  assert.equal(calls, 1);
  await last.close();
  inspect(directory, (db) => {
    const row = db.prepare("SELECT data FROM jobs WHERE key=?").get(key);
    assert.equal(JSON.parse(String(row?.data)).attempt, 2);
  });
});

function noise(length: number, seed: number) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let x = seed >>> 0 || 1;
  let out = "";
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out += alphabet[(x >>> 0) & 63];
  }
  return out;
}
test("multi-part receipts survive restart without reapplying the write", async (t) => {
  const directory = temp(t);
  const ctx = context();
  let h = openNodeBrain({ directory });
  const content = noise(3_000_000, 1);
  const edit = { requestId: 1, edits: [noise(3_000_000, 2)] };
  unwrap(await h.create(ctx, { state: content }));
  const first = unwrap(await h.apply(ctx, edit));
  await h.close();
  inspect(directory, (db) => {
    const row = db.prepare("SELECT count(*) AS n,max(length(bytes)) AS bytes FROM receipt_parts").get();
    assert.equal(row?.n, 2);
    assert.equal(row?.bytes, 4_000_000);
  });
  h = openNodeBrain({ directory });
  assert.deepEqual(unwrap(await h.apply(ctx, edit)), first);
  assert.equal(unwrap(await h.head(ctx)).tx, "1");
  await h.close();
});

test("destroy races a late result without writing anything back into the tombstone", async (t) => {
  const directory = temp(t);
  const ctx = context();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const executor: JobExecutor = {
    version: "late",
    ...control,
    async execute() {
      started.resolve();
      await finish.promise;
      return { ok: true, value: { artifactRefs: [output] } };
    },
  };
  const h = openNodeBrain({ directory, executor });
  const input = frame(unwrap(await h.create(ctx, { state: 0 })));
  const job = h.submitJob(ctx, input);
  await started.promise;
  unwrap(await h.destroy(ctx));
  finish.resolve();
  refused(await job, "Deleted");
  await h.close();
  const next = openNodeBrain({ directory, executor });
  refused(await next.submitJob(ctx, input), "Deleted");
  await next.close();
  for (const file of readdirSync(directory)) {
    const db = new DatabaseSync(join(directory, file));
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name!='tombstone'").all(), []);
    db.close();
  }
});

test("JSON snapshot digest fallback and explicit engine migration", async (t) => {
  const directory = temp(t);
  const ctx = context();
  let h = openNodeBrain({ directory });
  unwrap(await h.create(ctx, { state: 0 }));
  for (let i = 1; i <= 65; i++) unwrap(await h.apply(ctx, { requestId: i, edits: [i] }));
  await h.close();
  inspect(directory, (db) => {
    assert.equal(db.prepare("SELECT tx FROM snapshots").get()?.tx, 64);
    db.prepare("UPDATE snapshot_parts SET bytes=?").run(Buffer.from('{"timeZone":"UTC","state":-1}'));
    db.exec("UPDATE snapshots SET value_digest='invalid'");
  });
  h = openNodeBrain({ directory });
  assert.equal(unwrap(await h.read(ctx, { at: "63" })).state, 63);
  assert.equal(unwrap(await h.read(ctx)).state, 65);
  await h.close();
  const backend = {
    ...replacementBackend,
    version: "v2",
    apply(_state: unknown, edits: any[]) {
      return { ok: true as const, value: { state: edits[0] + 1, edits, previous: null } };
    },
  };
  h = openNodeBrain({ directory, backend });
  refused(await h.read(ctx), "EngineMismatch");
  await h.close();
  h = openNodeBrain({ directory, backend, migrate: true });
  assert.equal(unwrap(await h.read(ctx)).state, 66);
  assert.equal(unwrap(await h.apply(ctx, { requestId: 65, edits: [65] })).tx, "65");
  await h.close();
  inspect(directory, (db) => assert.equal(db.prepare("SELECT count(*) AS n FROM migrations").get()?.n, 1));
});

test("stable pinned plans, per-tenant cache, revision and content boundaries, persistence", async (t) => {
  const directory = temp(t);
  const ctx = context();
  let calls = 0;
  const executor: JobExecutor = {
    version: "fake-1",
    ...control,
    async execute(job) {
      calls++;
      assert.equal(job.pinnedRevision.tx, "0");
      return { ok: true, value: { artifactRefs: [output] } };
    },
  };
  let h = openNodeBrain({ directory, executor });
  const input = frame(unwrap(await h.create(ctx, { state: { media } })));
  unwrap(await h.apply(ctx, { requestId: 1, edits: [{}] }));
  const results = await Promise.all([h.submitJob(ctx, input), h.submitJob(ctx, { ...input, plan: { d: 24, n: 1 } })]);
  const result = unwrap(results[0]);
  assert.equal(result.status, "completed");
  assert.deepEqual(result.artifactRefs, [output]);
  assert.deepEqual(unwrap(results[1]), result);
  assert.equal(calls, 1);
  refused(await h.submitJob(ctx, { ...input, kind: "export" }), "RequestMismatch");
  refused(
    await h.submitJob(ctx, { ...input, pinnedRevision: { tx: "0", digest: "0".repeat(64) } }),
    "RevisionMismatch",
  );
  refused(await h.submitJob(ctx, { ...input, plan: { path: "/tmp/input.mp4" } }), "InvalidRequest");
  refused(await h.submitJob(ctx, { ...input, plan: Buffer.from("raw") as never }), "InvalidRequest");
  refused(await h.submitJob(ctx, { ...input, inputRefs: [{ ...media, size: -1 }] }), "InvalidRequest");
  refused(await h.submitJob({ ...ctx, role: "viewer" }, input), "RoleForbidden");
  const tenant = { ...context("another"), organization: "other" };
  unwrap(await h.create(tenant, { state: { media } }));
  const separate = unwrap(await h.submitJob(tenant, input));
  assert.notEqual(separate.key, result.key);
  assert.equal(separate.planHash, result.planHash);
  assert.equal(calls, 2);
  await h.close();
  h = openNodeBrain({ directory, executor });
  assert.deepEqual(unwrap(await h.submitJob(ctx, { ...input, requestId: 2 })), result);
  assert.equal(calls, 2);
  await h.close();
});

test("async progress and cancellation do not lock writes; late completion is fenced", async (t) => {
  const directory = temp(t);
  const ctx = context();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let cancelled = false;
  let progress = 0.45;
  const h = openNodeBrain({
    directory,
    executor: {
      version: "fake",
      async status() {
        return { ok: true, value: { progress } };
      },
      async cancel() {
        cancelled = true;
      },
      async execute() {
        started.resolve();
        await release.promise;
        return { ok: true, value: { artifactRefs: [output] } };
      },
    },
  });
  const input = frame(unwrap(await h.create(ctx, { state: 0 })));
  const { key } = unwrap(await h.submitJob(ctx, { ...input, kind: "preview", mode: "async" }));
  await started.promise;
  assert.equal(unwrap(await h.jobStatus(ctx, { key })).progress, 0.45);
  progress = 0.1;
  assert.equal(unwrap(await h.jobStatus(ctx, { key })).progress, 0.45);
  unwrap(await h.apply(ctx, { requestId: 1, edits: [1] }));
  refused(await h.cancelJob({ ...ctx, role: "viewer" }, { key }), "RoleForbidden");
  assert.equal(unwrap(await h.cancelJob(ctx, { key })).status, "cancelled");
  assert.ok(cancelled);
  release.resolve();
  await h.close();
  const reopened = openNodeBrain({ directory });
  const end = unwrap(await reopened.jobStatus(ctx, { key }));
  assert.equal(end.status, "cancelled");
  assert.equal(end.artifactRefs, undefined);
  await reopened.close();
});

test("retryable export failures are redacted, explicitly resumable, and version-pinned", async (t) => {
  const directory = temp(t);
  const ctx = context();
  let failed = true;
  const executor: JobExecutor = {
    version: "1",
    ...control,
    async execute() {
      return failed
        ? { ok: false, code: "IOError", message: "/private/source", details: { retryable: true } }
        : { ok: true, value: { artifactRefs: [output] } };
    },
  };
  let h = openNodeBrain({ directory, executor });
  const input = frame(unwrap(await h.create(ctx, { state: 0 })));
  const result = unwrap(await h.submitJob(ctx, { ...input, kind: "export" }));
  assert.deepEqual(result.error, { code: "IOError", retryable: true });
  await h.close();
  inspect(directory, (db) => assert.doesNotMatch(String(db.prepare("SELECT data FROM jobs").get()?.data), /private/));
  const key = result.key;
  h = openNodeBrain({ directory, executor: { ...executor, version: "2" } });
  refused(await h.resumeJob(ctx, { key }), "BackendMismatch");
  await h.close();
  failed = false;
  h = openNodeBrain({ directory, executor });
  unwrap(await h.resumeJob(ctx, { key }));
  await h.close();
  h = openNodeBrain({ directory });
  assert.equal(unwrap(await h.jobStatus(ctx, { key })).status, "completed");
  assert.equal(await hash({ a: 1, b: 2 }), await hash({ b: 2, a: 1 }));
  await h.close();
});

test("semantic executor versions separate the durable cache", async (t) => {
  const directory = temp(t);
  const ctx = context();
  let calls = 0;
  const host = (version: string) =>
    openNodeBrain({
      directory,
      executor: {
        ...control,
        version,
        async execute(req) {
          calls++;
          assert.equal(req.capabilities.runtime, "test");
          return { ok: true, value: { artifactRefs: [output] } };
        },
      },
    });
  let h = host("engine-1");
  const input = frame(unwrap(await h.create(ctx, { state: null })));
  const first = unwrap(await h.submitJob(ctx, input));
  await h.close();
  h = host("engine-1");
  assert.deepEqual(unwrap(await h.submitJob(ctx, input)), first);
  assert.equal(calls, 1);
  await h.close();
  h = host("engine-2");
  refused(await h.submitJob(ctx, input), "RequestMismatch");
  const changed = unwrap(await h.submitJob(ctx, { ...input, requestId: 2 }));
  assert.notEqual(first.key, changed.key);
  assert.notEqual(first.planHash, changed.planHash);
  assert.equal(calls, 2);
  await h.close();
});
