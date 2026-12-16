import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { test } from "node:test";
import { build } from "esbuild";
import type { ApplyValue, Entry, Outcome, SheetsContract } from "../build/contract.ts";
import type { createSheetKit } from "../sheet/kit.ts";
import { assertEditParity } from "./conformance.ts";

const inputs = { clockMs: 1704067200000, seed: "7", timeZone: "America/Chicago" };
const seed: Entry[] = [
  { ref: "A1", input: "3" },
  { ref: "B1", input: "=A1*2" },
  { ref: "C1", input: "=RAND()" },
  { ref: "D1", input: "=NOW()" },
];
const ref = "A1:D1";

function success<T>(outcome: Outcome<T>) {
  assert.ok(outcome.ok, JSON.stringify(outcome));
  return outcome.value;
}

async function standalone() {
  const bundle = await build({
    entryPoints: ["sheet/kit.ts"], bundle: true, write: false, metafile: true, platform: "browser", format: "esm",
  });
  assert.deepEqual(Object.keys(bundle.metafile.inputs).sort(), [
    "build/contract.ts", "sheet/contract.ts", "sheet/kit.ts", "sheet/wasm.ts",
  ]);
  assert.deepEqual(Object.values(bundle.metafile.outputs)[0].imports, []);
  const url = "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64");
  const factory: typeof createSheetKit = (await import(url)).createSheetKit;
  const nodeWasm = WebAssembly as typeof WebAssembly & { compile(bytes: Uint8Array): Promise<WebAssembly.Module> };
  const module = await nodeWasm.compile(readFileSync("sheet/engine.wasm"));
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  return factory(module);
}

const config = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="caller")],
  services = [
    (name="disk",disk=(writable=true)),
    (name="sheet",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="sheets.mjs",esModule=embed "sheets.mjs"),(name="engine.wasm",wasm=embed "engine.wasm")],
      bindings=[(name="WORKBOOKS",durableObjectNamespace="WorkbookObject"),(name="HOST",text=embed "inputs.json")],
      durableObjectNamespaces=[(className="WorkbookObject",uniqueKey="sheet-parity",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="caller",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="caller.mjs",esModule=embed "caller.mjs")],
      bindings=[(name="SHEET",service=(name="sheet",entrypoint="Sheets"))]))
  ]
);`;

async function serve(dir: string) {
  const child = spawn(resolve("node_modules/.bin/workerd"), [
    "serve", "config.capnp", "-d", `disk=${dir}`, "--control-fd", "3",
  ], { cwd: dir, stdio: ["ignore", "ignore", "inherit", "pipe"] });
  const exited = once(child, "exit");
  const port = await Promise.race([
    once(child.stdio[3] as Readable, "data").then(([data]) => JSON.parse(String(data)).port),
    exited.then(() => 0),
  ]);
  assert.ok(port);
  return {
    async call<K extends keyof SheetsContract>(method: K, input: Parameters<SheetsContract[K]>[1]) {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify({ method, input }),
      });
      return response.json() as ReturnType<SheetsContract[K]>;
    },
    async stop() {
      child.kill();
      await exited;
    },
  };
}

test("standalone Sheet and private Brain agree on checkpoint, edits, values, refusals and recovery", async (t) => {
  const kit = await standalone();
  const state = kit.create(inputs);
  assert.ok(kit.apply(state, seed, inputs).ok);
  const observe = (s: typeof state) => ({ digest: kit.digest(s), ...kit.read(s, ref) });
  const before = observe(state);
  assert.deepEqual(before.display, [["3", "6", "0.778278777", "12/31/2023, 6:00 PM"]]);

  const dir = mkdtempSync(resolve("build/sheet-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["sheets.mjs", "engine.wasm"]) linkSync(join("dist", name), join(dir, name));
  writeFileSync(join(dir, "config.capnp"), config);
  const fixed = { clock_ms: String(inputs.clockMs), seed: inputs.seed };
  writeFileSync(join(dir, "inputs.json"), JSON.stringify({ load: fixed, edit: fixed }));
  writeFileSync(join(dir, "caller.mjs"), `export default {async fetch(req, env) {
    const {method, input} = await req.json();
    const ctx = {version:1, issuedAt:Date.now(), organization:"org", canvas:"c", workbook:"wb_"+"a".repeat(32),
      actor:{kind:"person",id:"p",label:"Editor"}, role:"editor"};
    return Response.json(await env.SHEET[method](ctx, input));
  }}`);
  let worker = await serve(dir);
  t.after(() => worker.stop());
  assert.equal(success(await worker.call("create", { timeZone: inputs.timeZone })).engine, kit.version);
  success(await worker.call("apply", { requestId: 1, edits: seed }));

  let requestId = 1;
  let receipt: ApplyValue | undefined;
  const hosted = {
    async read() {
      const { digest } = success(await worker.call("head", {}));
      const { rows, cols, values, formulas, display } = success(
        await worker.call("read", { ref, formulas: true, display: true }),
      );
      return { digest, rows, cols, values, formulas, display };
    },
    async apply(edits: Entry[], deterministic: typeof inputs) {
      assert.deepEqual(deterministic, inputs);
      const out = await worker.call("apply", { requestId: ++requestId, baseTx: "1", edits });
      if (!out.ok) return out;
      receipt = out.value;
      const { changes, previous } = out.value;
      assert.ok(changes && previous !== undefined);
      return { ok: true as const, value: { changes, previous } };
    },
  };
  const refused = await assertEditParity(kit, state, [{ ref: "A1:B1", input: "8" }], inputs, observe, hosted);
  assert.ok(!refused.ok && refused.code === "NotSingleCell");
  const edits = [{ ref: "A1", input: "8" }];
  const result = await assertEditParity(kit, state, edits, inputs, observe, hosted);
  assert.ok(result.ok);
  const next = result.value.state;
  const after = observe(next);
  assert.deepEqual(after.display?.[0].slice(0, 2), ["8", "16"]);
  assert.equal(after.formulas?.[0][1], "=A1*2");
  assert.notEqual(after.digest, before.digest);
  const restored = kit.restore(kit.checkpoint(next));
  assert.deepEqual(observe(restored), after);
  for (const session of [state, next, restored]) kit.close(session);

  const request = { requestId, baseTx: "1", edits };
  assert.ok(receipt);
  assert.equal(receipt.tx, "2");
  assert.ok("diff" in result.value);
  assert.deepEqual(receipt.diff, result.value.diff);
  assert.ok(receipt.diff?.recomputed_dependents.some((cell) => cell.col === 2));
  assert.deepEqual(receipt.changes?.cells?.map((cell) => cell.col), [1, 2, 3]);
  assert.deepEqual(success(await worker.call("apply", request)), receipt);
  await worker.stop();
  writeFileSync(join(dir, "inputs.json"), JSON.stringify({ edit: { clock_ms: "1", seed: "99" } }));
  worker = await serve(dir);
  assert.deepEqual(await hosted.read(), after);
  assert.deepEqual(success(await worker.call("apply", request)), receipt);
  assert.deepEqual(success(await worker.call("changesSince", { tx: "1" })), { tx: "2", changes: [receipt.changes] });
  const mismatch = await worker.call("apply", { ...request, edits: seed });
  assert.ok(!mismatch.ok && mismatch.code === "RequestMismatch");
  assert.equal(success(await worker.call("head", {})).tx, "2");
  t.diagnostic(`Sheet ${before.digest} -> ${after.digest}; ${JSON.stringify(after.display)}`);
});
