import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { openNodeBrain } from "@chiselkit/brain/node";
import type { CallerContext, JobSubmission, JobExecutor } from "@chiselkit/brain";

const configuration = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="caller")],
  services = [
    (name="disk",disk=(writable=true)),
    (name="brain",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="brain.mjs",esModule=embed "brain.mjs")],
      bindings=[(name="ARTIFACTS",durableObjectNamespace="TestObject")],
      durableObjectNamespaces=[(className="TestObject",uniqueKey="head-local-smoke",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="caller",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="caller.mjs",esModule=embed "caller.mjs")],
      bindings=[(name="BRAIN",service=(name="brain",entrypoint="BrainService"))]))
  ]
);`;

test("private BrainService over workerd SQLite agrees with Node on pins, hashes, receipts, fork and deletion", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "brain-cloudflare-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = { sha256: "1".repeat(64), mediaType: "image/png", size: 101 };
  const executor: JobExecutor = {
    version: "fake",
    async execute() {
      return { ok: true, value: { artifactRefs: [output] } };
    },
    async status() {
      return { ok: true, value: { progress: 0 } };
    },
    async cancel() {},
  };
  const local = openNodeBrain({ directory: join(dir, "local"), executor });
  t.after(() => local.close());
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      import {BrainObject} from "@chiselkit/brain/cloudflare"
      export {BrainService,default} from "@chiselkit/brain/cloudflare"
      export class TestObject extends BrainObject {
        constructor(ctx,env) {
          super(ctx,env,{executor:{version:"fake",async status(){return {ok:true,value:{progress:0}}},async cancel(){},async execute() {
            return {ok:true,value:{artifactRefs:[${JSON.stringify(output)}]}}
          }}})
        }
      }
    `,
    },
    bundle: true,
    platform: "browser",
    conditions: ["chiselkit-source"],
    format: "esm",
    external: ["cloudflare:workers"],
    metafile: true,
    outfile: join(dir, "brain.mjs"),
  });
  assert.ok(Object.keys(result.metafile.inputs).every((k) => !k.includes("sheet/") && !k.includes("node.ts")));
  writeFileSync(join(dir, "config.capnp"), configuration);
  writeFileSync(
    join(dir, "caller.mjs"),
    `export default {async fetch(req,env) {
    const {ctx,method,input}=await req.json()
    return Response.json(await env.BRAIN.call(ctx,method,input))
  }}`,
  );
  const ctx: CallerContext = {
    version: 1,
    organization: "o",
    canvas: "c",
    artifact: "test",
    issuedAt: Date.now(),
    role: "editor",
    actor: { kind: "person", id: "id", label: "A" },
  };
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
    return {
      async call(method: string, input: unknown = {}, caller = ctx) {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          method: "POST",
          body: JSON.stringify({ ctx: caller, method, input }),
        });
        return response.json() as Promise<any>;
      },
      async stop() {
        const ended = once(child, "exit");
        child.kill();
        await ended;
      },
    };
  };
  let worker = await serve();
  t.after(() => worker.stop());
  const created = await worker.call("create", { state: [] });
  assert.equal(created.ok, true);
  assert.deepEqual(created, await local.create(ctx, { state: [] }));
  assert.ok(created.ok);
  const edit = { edits: [[2]], requestId: 1 };
  const written = await worker.call("apply", edit);
  assert.deepEqual(written, await local.apply(ctx, edit));
  assert.ok(written.ok);
  const revision = { ok: true, value: { tx: "1", digest: written.value.digest, engine: "head-json-v1" } };
  assert.deepEqual(await local.head(ctx), revision);
  assert.deepEqual(await worker.call("head"), revision);
  const request: JobSubmission = {
    kind: "frame",
    mode: "sync",
    plan: { time: [1, 24] },
    inputRefs: [],
    capabilities: { hardware: "cpu", runtime: "test" },
    version: "v1",
    requestId: 1,
    pinnedRevision: { tx: "0", digest: created.value.digest },
  };
  const job = await worker.call("submitJob", request);
  assert.equal(job.value?.status, "completed", JSON.stringify(job));
  assert.deepEqual(job, await local.submitJob(ctx, request));
  assert.ok(job.ok);
  const target = { ...ctx, artifact: "clone", canvas: "another" };
  const fork = { target, requestId: 2, at: "0" };
  assert.deepEqual(await worker.call("fork", fork), await local.fork(ctx, fork));
  assert.equal((await worker.call("head", {}, { ...ctx, organization: "other" })).code, "TenantMismatch");
  assert.deepEqual(await worker.call("destroy", {}, target), await local.destroy(target));
  await worker.stop();
  worker = await serve();
  assert.deepEqual(await worker.call("apply", edit), written);
  assert.deepEqual(await worker.call("head"), revision);
  assert.deepEqual(await worker.call("jobStatus", { key: job.value.key }), job);
  assert.equal((await worker.call("create", { state: [] }, target)).code, "Deleted");
});
