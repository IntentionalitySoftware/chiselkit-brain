import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { METHODS } from "../sheet/contract.ts";

// Workers RPC exposes every name on an entrypoint's or Durable Object's prototype chain below the
// base class, including TypeScript `private` and `protected` methods. Only `#private` members,
// instance fields and module functions stay unreachable. Every name found here must be listed.
const ALLOWED: Record<string, string[]> = {
  BrainService: ["call"],
  Sheets: Object.keys(METHODS).sort(),
  BrainObject: ["call", "markTombstone", "tombstonePin"],
  WorkbookObject: ["call", "fork", "markTombstone", "tombstonePin"],
};

const entry = (root: string) => `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { BrainService, BrainObject } from "${root}/src/cloudflare.ts";
import { Sheets, WorkbookObject } from "${root}/sheet/index.ts";
export { BrainService, BrainObject, Sheets, WorkbookObject };
export class Leaky extends WorkerEntrypoint {
  call() { return "call"; }
  private helper() { return "reached"; }
  #hidden() { return "hidden"; }
}
function exposed(cls: Function, base: Function) {
  const names: string[] = [];
  for (let p = cls.prototype; p && p !== base.prototype && p !== Object.prototype; p = Object.getPrototypeOf(p))
    for (const name of Object.getOwnPropertyNames(p)) if (name !== "constructor") names.push(name);
  return names.sort();
}
export default {
  async fetch() {
    return Response.json({
      BrainService: exposed(BrainService, WorkerEntrypoint),
      Sheets: exposed(Sheets, WorkerEntrypoint),
      Leaky: exposed(Leaky, WorkerEntrypoint),
      BrainObject: exposed(BrainObject, DurableObject),
      WorkbookObject: exposed(WorkbookObject, DurableObject),
    });
  },
};
`;

const caller = `export default { async fetch(req, env) {
  const { target, key, name, args, nameless } = await req.json();
  if (target === "PROBE") return env.PROBE.fetch("http://probe/");
  const ns = env[target];
  const stub = key === undefined ? ns : nameless ? ns.get(ns.idFromString(ns.idFromName(key).toString())) : ns.getByName(key);
  try { return Response.json({ value: (await stub[name](...args)) ?? null }); }
  catch (error) { return Response.json({ error: String(error) }); }
} };`;

const configuration = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="caller")],
  services = [
    (name="disk",disk=(writable=true)),
    (name="brain",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="brain.mjs",esModule=embed "brain.mjs"),(name="engine.wasm",wasm=embed "engine.wasm")],
      bindings=[(name="ARTIFACTS",durableObjectNamespace="BrainObject"),(name="WORKBOOKS",durableObjectNamespace="WorkbookObject")],
      durableObjectNamespaces=[(className="BrainObject",uniqueKey="surface-brain",enableSql=true),
                               (className="WorkbookObject",uniqueKey="surface-sheet",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="caller",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="caller.mjs",esModule=embed "caller.mjs")],
      bindings=[(name="PROBE",service="brain"),
                (name="BRAIN",service=(name="brain",entrypoint="BrainService")),
                (name="SHEETS",service=(name="brain",entrypoint="Sheets")),
                (name="LEAKY",service=(name="brain",entrypoint="Leaky")),
                (name="ARTIFACTS",durableObjectNamespace=(className="BrainObject",serviceName="brain")),
                (name="WORKBOOKS",durableObjectNamespace=(className="WorkbookObject",serviceName="brain"))]))
  ]
);`;

const UNKNOWN = /does not implement the method/;

test("every RPC-reachable Brain and Sheet class exposes exactly its allow-list over workerd", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "brain-surface-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await build({
    stdin: { resolveDir: process.cwd(), contents: entry(process.cwd()), loader: "ts" },
    bundle: true,
    platform: "browser",
    conditions: ["chiselkit-source"],
    format: "esm",
    external: ["cloudflare:workers", "./engine.wasm"],
    define: { RELEASE: JSON.stringify("chiselkit-sheet-0.2.0") },
    outfile: join(dir, "brain.mjs"),
    logLevel: "silent",
  });
  writeFileSync(join(dir, "engine.wasm"), new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  writeFileSync(join(dir, "caller.mjs"), caller);
  writeFileSync(join(dir, "config.capnp"), configuration);
  let stop = async () => {};
  let port = 0;
  const serve = async () => {
    await stop();
    const child = spawn(resolve("node_modules/.bin/workerd"), ["serve", "config.capnp", "-d", `disk=${dir}`, "--control-fd", "3"], {
      cwd: dir,
      stdio: ["ignore", "ignore", "inherit", "pipe"],
    });
    stop = async () => {
      const ended = once(child, "exit");
      child.kill();
      await ended;
    };
    port = await Promise.race([
      once(child.stdio[3] as Readable, "data").then(([data]) => JSON.parse(String(data)).port),
      once(child, "exit").then(() => 0),
    ]);
    assert.ok(port);
  };
  t.after(() => stop());
  await serve();
  const rpc = async (target: string, name: string, args: unknown[] = [], key?: string, nameless = false): Promise<any> =>
    (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ target, key, name, args, nameless }) })).json();

  const found: Record<string, string[]> = await rpc("PROBE", "");
  assert.deepEqual(found.Leaky, ["call", "helper"], "the check sees a TypeScript private method and not a #private one");
  for (const [name, allowed] of Object.entries(ALLOWED))
    assert.deepEqual(found[name], allowed, `${name} exposes only its allow-list; move helpers to module functions or #private`);

  const now = Date.now();
  const actor = { kind: "person", id: "p", label: "P" };
  const ctx = (artifact: string) => ({ version: 1, organization: "o", canvas: "c", artifact, issuedAt: now, role: "editor", actor });
  const workbook = "wb_" + "0".repeat(32);
  const sheet = { version: 1, organization: "o", canvas: "c", workbook, issuedAt: now, role: "editor", actor };
  const pin = { organization: "evil", canvas: "x", artifact: "victim" };
  const targets: Record<string, [string, string | undefined, Record<string, unknown[]>]> = {
    BrainService: ["BRAIN", undefined, { call: [ctx("probe"), "head", {}] }],
    Sheets: ["SHEETS", undefined, Object.fromEntries(ALLOWED.Sheets.map((m) => [m, [{}, {}]]))],
    BrainObject: ["ARTIFACTS", "artifact:probe", { call: [ctx("probe"), "head", {}] }],
    BrainRegistry: ["ARTIFACTS", "tombstone:probe", { markTombstone: [pin], tombstonePin: [] }],
    WorkbookObject: ["WORKBOOKS", workbook, { call: ["head", sheet, {}], fork: [sheet, { requestId: 1, source: { ...sheet, workbook: "wb_" + "1".repeat(32) } }] }],
    WorkbookRegistry: ["WORKBOOKS", "tombstone:" + workbook, { markTombstone: [pin], tombstonePin: [] }],
  };
  for (const [label, [target, key, calls]] of Object.entries(targets)) {
    for (const [name, args] of Object.entries(calls)) {
      const reply = await rpc(target, name, args, key);
      assert.ok(!("error" in reply), `${label}.${name} answers over RPC: ${JSON.stringify(reply)}`);
    }
    for (const name of ["env", "ctx", "store", "artifact", "backend", "dispatch", "seed", "cloudflareStorage", "tombstoneRegistry", "helper", "#store", "#artifact", "#backend"])
      assert.match((await rpc(target, name, [], key)).error ?? "", UNKNOWN, `${label}.${name} is unreachable`);
  }
  assert.deepEqual(await rpc("LEAKY", "helper"), { value: "reached" }, "control: a TypeScript private method is callable");
  assert.match((await rpc("LEAKY", "#hidden")).error, UNKNOWN);

  // Former gap: a namespace binding could tombstone a live artifact under another tenant's pin
  // (TenantMismatch forever) or open an artifact inside a registry. Registry calls now only
  // answer on registry instances, and artifact calls only on artifact instances.
  assert.equal((await rpc("BRAIN", "call", [ctx("victim"), "create", { state: [] }])).value.ok, true);
  const head = await rpc("BRAIN", "call", [ctx("victim"), "head", {}]);
  for (const [target, key] of [["ARTIFACTS", "artifact:victim"], ["WORKBOOKS", workbook]]) {
    assert.match((await rpc(target, "markTombstone", [pin], key)).error, /not a tombstone registry/);
    assert.match((await rpc(target, "tombstonePin", [], key)).error, /not a tombstone registry/);
  }
  assert.deepEqual(await rpc("BRAIN", "call", [ctx("victim"), "head", {}]), head);
  assert.match((await rpc("ARTIFACTS", "call", [ctx("reg"), "create", { state: [] }], "tombstone:reg")).error, /registry holds no artifact/);
  assert.match((await rpc("WORKBOOKS", "call", ["head", sheet, {}], "tombstone:" + workbook)).error, /registry holds no artifact/);
  assert.deepEqual(await rpc("BRAIN", "call", [ctx("victim"), "destroy", {}]), { value: { ok: true, value: { destroyed: true } } });
  assert.deepEqual(await rpc("ARTIFACTS", "tombstonePin", [], "tombstone:victim"), {
    value: { organization: "o", canvas: "c", artifact: "victim" },
  });
  const gone = { ...sheet, workbook: "wb_" + "2".repeat(32) };
  assert.deepEqual(await rpc("SHEETS", "destroy", [gone, {}]), { value: { ok: true, value: { destroyed: true } } });
  assert.deepEqual(await rpc("WORKBOOKS", "tombstonePin", [], "tombstone:" + gone.workbook), {
    value: { organization: "o", canvas: "c", artifact: gone.workbook },
  });
  assert.equal((await rpc("SHEETS", "head", [gone, {}])).value.code, "Deleted");

  // ctx.id.name is fixed by whichever stub wakes the object: after a cold wake through idFromString
  // it stays undefined, even for later getByName calls. Without a name the object's own storage
  // decides: registry calls are refused once it holds artifact tables, so destroy keeps working.
  const kept = await rpc("BRAIN", "call", [ctx("kept"), "create", { state: [] }]);
  assert.equal(kept.value.ok, true);
  assert.equal((await rpc("BRAIN", "call", [ctx("doomed"), "create", { state: [] }])).value.ok, true);
  await serve();
  assert.match((await rpc("ARTIFACTS", "markTombstone", [pin], "artifact:kept", true)).error, /not a tombstone registry/);
  assert.match((await rpc("ARTIFACTS", "tombstonePin", [], "artifact:kept", true)).error, /not a tombstone registry/);
  assert.deepEqual((await rpc("BRAIN", "call", [ctx("kept"), "head", {}])).value, kept.value);
  assert.deepEqual(await rpc("ARTIFACTS", "tombstonePin", [], "tombstone:doomed", true), { value: null });
  assert.deepEqual(await rpc("BRAIN", "call", [ctx("doomed"), "destroy", {}]), { value: { ok: true, value: { destroyed: true } } });
  assert.deepEqual(await rpc("ARTIFACTS", "tombstonePin", [], "tombstone:doomed", true), {
    value: { organization: "o", canvas: "c", artifact: "doomed" },
  });
  assert.equal((await rpc("BRAIN", "call", [ctx("doomed"), "head", {}])).value.code, "Deleted");
  const dropped = { ...sheet, workbook: "wb_" + "3".repeat(32) };
  assert.deepEqual(await rpc("WORKBOOKS", "tombstonePin", [], "tombstone:" + dropped.workbook, true), { value: null });
  assert.deepEqual(await rpc("SHEETS", "destroy", [dropped, {}]), { value: { ok: true, value: { destroyed: true } } });
  assert.equal((await rpc("SHEETS", "head", [dropped, {}])).value.code, "Deleted");
});
