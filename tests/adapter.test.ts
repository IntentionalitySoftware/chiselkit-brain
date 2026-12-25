import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { jsonBackend, type CallerContext } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { adapterScenario, plain, tally, type Call } from "./tally.ts";

function context(artifact = "tally"): CallerContext {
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
  const dir = mkdtempSync(join(tmpdir(), "brain-adapter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function nodeCall(brain: ReturnType<typeof openNodeBrain>, artifact?: string): Call {
  return (method, input = {}) => (brain as any)[method](context(artifact), input);
}

function checkScenario(r: Awaited<ReturnType<typeof adapterScenario>>) {
  assert.equal(r.created.ok, true);
  assert.deepEqual(r.refused, { ok: false, code: "EmptyEdit", message: "Expected items" });
  const cut = r.domainTruncated.value;
  assert.equal(cut.tx, "1");
  assert.deepEqual(cut.counts, { edits: 2 });
  assert.deepEqual(cut.domainCounts, { added: 2, cells: 7 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.changes, null);
  const within = r.withinLimit.value;
  assert.deepEqual(within.counts, { edits: 2 });
  assert.deepEqual(within.domainCounts, { added: 2, cells: 2 });
  assert.equal("truncated" in within, false);
  assert.deepEqual(within.changes, { tx: "2", edits: [{ added: "x" }, { added: "y" }] });
  assert.equal(r.brainTruncated.value.truncated, true);
  assert.equal(r.brainTruncated.value.changes, null);
  assert.deepEqual(r.full.value.domainCounts, { added: 1, cells: 1 });
  assert.equal("truncated" in r.full.value, false);
  assert.deepEqual(r.changes.value.changes[0], { tx: "1", edits: [{ added: "abc" }, { added: "defg" }] });
  assert.equal(r.changes.value.tx, "4");
  assert.deepEqual(r.describeRefused, {
    ok: false,
    code: "BudgetTooSmall",
    message: "Budget too small",
    details: { budget: 4 },
  });
  assert.deepEqual(r.describeOk, { ok: true, value: { size: 8 } });
  assert.equal(r.describeOver.code, "BudgetExceeded");
  assert.deepEqual(r.traceOk, { ok: true, value: { index: 2 } });
  assert.deepEqual(r.traceRefused, {
    ok: false,
    code: "MissingItem",
    message: "Missing item",
    details: { item: "nope" },
  });
  assert.deepEqual(r.traceRaw, { ok: true, value: { ok: "yes" } });
  assert.deepEqual(r.traceExtra, { ok: true, value: { ok: true, value: 1, extra: 2 } });
  assert.deepEqual(r.traceNear, { ok: true, value: { ok: false, code: "Near", message: "Near", hint: 1 } });
  assert.deepEqual(r.verify, { ok: true, value: { valid: true, items: 8 } });
  assert.deepEqual(r.read.value.state, { items: ["a", "abc", "defg", "x", "y", "p", "q", "z"] });
}

test("adapter diffLimit, domain counts and Outcome hooks on Node, across reopen", async (t) => {
  const directory = temp(t);
  const options = { directory, backend: jsonBackend(tally) };
  let brain = openNodeBrain(options);
  t.after(() => brain.close());
  const result = await adapterScenario(nodeCall(brain));
  checkScenario(result);
  await brain.close();
  brain = openNodeBrain({ ...options, seed: () => "different" });
  const call = nodeCall(brain);
  assert.deepEqual(await call("read"), result.read);
  assert.deepEqual(
    await call("apply", { requestId: 2, edits: [{ add: ["abc", "defg"] }], diffLimit: 5 }),
    result.domainTruncated,
  );
  assert.equal((await call("apply", { requestId: 2, edits: [{ add: ["abc", "defg"] }] })).code, "RequestMismatch");
  assert.deepEqual(await call("changesSince", { tx: "0" }), result.changes);
  assert.deepEqual(await call("trace", { query: { item: "nope" } }), result.traceRefused);
});

test("kits without optional hooks keep legacy Written and default read-only answers", async (t) => {
  const brain = openNodeBrain({ directory: temp(t), backend: jsonBackend(plain) });
  t.after(() => brain.close());
  const backend = jsonBackend(plain);
  assert.deepEqual(Object.keys(backend).sort(), ["apply", "version"]);
  const call = nodeCall(brain);
  assert.equal((await call("create", { state: { items: [] } })).ok, true);
  const written = await call("apply", { requestId: 1, edits: [{ add: ["abc", "defg"] }], diffLimit: 1 });
  assert.deepEqual(Object.keys(written.value).sort(), [
    "changes",
    "counts",
    "digest",
    "engine",
    "previous",
    "truncated",
    "tx",
  ]);
  assert.deepEqual(written.value.counts, { edits: 2 });
  const kept = await call("apply", { requestId: 2, edits: [{ add: ["x"] }], diffLimit: 5 });
  assert.deepEqual(Object.keys(kept.value).sort(), ["changes", "counts", "digest", "engine", "previous", "tx"]);
  assert.deepEqual(await call("describe", { budget: 100 }), { ok: true, value: { tx: "2", engine: "tally-v1" } });
  assert.deepEqual(await call("verifyIntegrity"), { ok: true, value: { valid: true } });
  assert.equal((await call("trace", { query: {} })).code, "Unsupported");
  const strict = openNodeBrain({
    directory: temp(t),
    backend: {
      ...jsonBackend(plain),
      apply(state, edits, inputs) {
        const result = jsonBackend(tally).apply(state, edits, inputs);
        return result.ok ? { ok: true, value: { ...result.value, counts: { added: -1 } } } : result;
      },
    },
  });
  t.after(() => strict.close());
  const bad = nodeCall(strict);
  assert.equal((await bad("create", { state: { items: [] } })).ok, true);
  assert.equal((await bad("apply", { requestId: 1, edits: [{ add: ["a"] }] })).code, "InvalidBackendResult");
  assert.deepEqual((await bad("read")).value.state, { items: [] });
});

const configuration = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="caller")],
  services = [
    (name="disk",disk=(writable=true)),
    (name="brain",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="brain.mjs",esModule=embed "brain.mjs")],
      bindings=[(name="ARTIFACTS",durableObjectNamespace="TallyObject")],
      durableObjectNamespaces=[(className="TallyObject",uniqueKey="brain-adapter-smoke",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="caller",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="caller.mjs",esModule=embed "caller.mjs")],
      bindings=[(name="BRAIN",service=(name="brain",entrypoint="BrainService"))]))
  ]
);`;

test("private workerd BrainService agrees with Node on adapter hooks and reopens", async (t) => {
  const dir = temp(t);
  await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      import {BrainObject} from "@chiselkit/brain/cloudflare"
      import {jsonBackend} from "@chiselkit/brain"
      import {tally} from "./tests/tally.ts"
      export {BrainService,default} from "@chiselkit/brain/cloudflare"
      export class TallyObject extends BrainObject {
        constructor(ctx,env) { super(ctx,env,{backend:jsonBackend(tally)}) }
      }`,
    },
    bundle: true,
    platform: "browser",
    conditions: ["chiselkit-source"],
    format: "esm",
    external: ["cloudflare:workers"],
    outfile: join(dir, "brain.mjs"),
  });
  writeFileSync(join(dir, "config.capnp"), configuration);
  writeFileSync(
    join(dir, "caller.mjs"),
    `export default {async fetch(req,env) {
    const {ctx,method,input}=await req.json()
    return Response.json(await env.BRAIN.call(ctx,method,input))
  }}`,
  );
  const serve = async () => {
    const child = spawn(
      resolve("node_modules/.bin/workerd"),
      ["serve", "config.capnp", "-d", `disk=${dir}`, "--control-fd", "3"],
      { cwd: dir, stdio: ["ignore", "ignore", "inherit", "pipe"] },
    );
    const stream = child.stdio[3] as Readable;
    const port = await Promise.race([
      once(stream, "data").then(([data]) => JSON.parse(String(data)).port),
      once(child, "exit").then(() => 0),
    ]);
    assert.ok(port);
    const call: Call = async (method, input = {}) => {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify({ ctx: context(), method, input }),
      });
      return response.json();
    };
    return {
      call,
      async stop() {
        const ended = once(child, "exit");
        child.kill();
        await ended;
      },
    };
  };
  let worker = await serve();
  t.after(() => worker.stop());
  const remote = await adapterScenario(worker.call);
  checkScenario(remote);
  const local = openNodeBrain({ directory: join(dir, "local"), backend: jsonBackend(tally) });
  t.after(() => local.close());
  assert.deepEqual(remote, await adapterScenario(nodeCall(local)));
  await worker.stop();
  worker = await serve();
  assert.deepEqual(await worker.call("read"), remote.read);
  assert.deepEqual(
    await worker.call("apply", { requestId: 2, edits: [{ add: ["abc", "defg"] }], diffLimit: 5 }),
    remote.domainTruncated,
  );
  assert.deepEqual(await worker.call("describe", { budget: 4 }), remote.describeRefused);
});
