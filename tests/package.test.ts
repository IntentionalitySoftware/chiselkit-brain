import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { bundleWorker, serveWorker } from "./workerd.ts";

const root = resolve(".");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_OPTIONS"));
const run = (cwd: string, command: string, args: string[]) =>
  execFileSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 26 });

const kit = `// A kit that never imports Brain.
export type Note = { id: string; text: string };
export type Edit = { add: Note } | { remove: string };
export type Change = { added: string } | { removed: string };
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
export const notes = {
  version: "notes-v1",
  checkpoint: (state: Note[]) => ({ notes: state.map((n) => ({ ...n })) }),
  restore: (checkpoint: { notes: Note[] }) => checkpoint.notes.map((n) => ({ ...n })),
  apply(state: Note[], edits: Edit[]): Outcome<{ state: Note[]; changes: Change[]; previous: Edit[] | null }> {
    let next = [...state];
    const changes: Change[] = [];
    const previous: Edit[] = [];
    for (const edit of edits) {
      if ("add" in edit) {
        if (next.some((n) => n.id === edit.add.id)) return { ok: false, code: "Duplicate", message: edit.add.id };
        next.push({ ...edit.add });
        changes.push({ added: edit.add.id });
        previous.unshift({ remove: edit.add.id });
      } else {
        const gone = next.find((n) => n.id === edit.remove);
        if (!gone) return { ok: false, code: "Missing", message: edit.remove };
        next = next.filter((n) => n.id !== edit.remove);
        changes.push({ removed: edit.remove });
        previous.unshift({ add: gone });
      }
    }
    return { ok: true, value: { state: next, changes, previous } };
  },
};
`;

const host = `import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, jsonBackend, LIMITS, type CallerContext, type Kit } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { assertEditParity } from "@chiselkit/brain/conformance";
import { notes, type Change, type Edit, type Note } from "./kit.ts";

const typed: Kit<Note[], Edit, Change[], { notes: Note[] }> = notes;
const directory = mkdtempSync(join(tmpdir(), "consumer-"));
const inputs = { clockMs: 1704067200000, seed: "7", timeZone: "UTC" };
const ctx = (): CallerContext => ({
  version: 1, issuedAt: Date.now(), organization: "o", canvas: "c", artifact: "notes",
  actor: { kind: "agent", id: "a", label: "A" }, role: "editor",
});
const options = { directory, backend: jsonBackend(typed), now: () => Date.now(), seed: () => inputs.seed, timeZone: "UTC" };
let brain = openNodeBrain(options);
const first: Note[] = [{ id: "n1", text: "hello" }];
const created = await brain.create(ctx(), { state: typed.checkpoint(first) });
if (!created.ok) throw Error(created.code);
let requestId = 0;
const receipts: unknown[] = [];
const hosted = {
  async read() {
    const read = await brain.read(ctx());
    if (!read.ok) throw Error(read.code);
    return read.value.state;
  },
  async apply(edits: Edit[]) {
    const written = await brain.apply(ctx(), { requestId: ++requestId, edits });
    receipts.push(written);
    if (!written.ok) return written;
    return { ok: true as const, value: { changes: written.value.changes!.edits as Change[], previous: written.value.previous as Edit[] | null } };
  },
};
const added = await assertEditParity(typed, first, [{ add: { id: "n2", text: "world" } }], inputs, (s) => typed.checkpoint(s), hosted);
if (!added.ok) throw Error(added.code);
const refused = await assertEditParity(typed, added.value.state, [{ remove: "nope" }], inputs, (s) => typed.checkpoint(s), hosted);
await brain.close();
brain = openNodeBrain(options);
const retry = await brain.apply(ctx(), { requestId: 1, edits: [{ add: { id: "n2", text: "world" } }] });
const result = {
  limits: LIMITS.maxChangesSinceTx,
  canonical: canonical({ b: 1, a: [2] }),
  refused: refused.ok ? null : refused.code,
  retrySame: JSON.stringify(retry) === JSON.stringify(receipts[0]),
  head: await brain.head(ctx()),
  changes: await brain.changesSince(ctx(), { tx: "0" }),
  origin: await brain.read(ctx(), { at: "0" }),
};
await brain.close();
process.stdout.write(JSON.stringify(result));
`;

test("a packed tarball installs without git and serves a structural kit on Node, the browser core and workerd", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "brain-package-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [packed] = JSON.parse(run(root, "npm", ["pack", "--json", "--pack-destination", dir]));
  const files: string[] = packed.files.map((f: { path: string }) => f.path).sort();
  assert.ok(files.includes("lib/index.js") && files.includes("lib/index.d.ts") && files.includes("lib/conformance.js"));
  for (const file of files)
    assert.match(file, /^(lib\/\w+\.(js|d\.ts)|package\.json|README\.md|RELEASES\.md|SPEC\.md|NOTICE|LICENSE(-MIT|-APACHE)?)$/, file);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(manifest.private, true);
  assert.deepEqual(manifest.dependencies ?? {}, {});

  const consumer = join(dir, "consumer");
  mkdirSync(consumer);
  copyFileSync(join(dir, packed.filename), join(consumer, packed.filename));
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ name: "consumer", private: true, type: "module", dependencies: { "@chiselkit/brain": "file:./" + packed.filename } }),
  );
  run(consumer, "npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]);
  const lock = readFileSync(join(consumer, "package-lock.json"), "utf8");
  assert.doesNotMatch(lock, /git\+|github|chiselkit-brain\.git/);
  const entry = JSON.parse(lock).packages["node_modules/@chiselkit/brain"];
  assert.equal(entry.resolved, "file:" + packed.filename);
  assert.equal(entry.integrity, packed.integrity);

  writeFileSync(join(consumer, "kit.ts"), kit);
  writeFileSync(join(consumer, "host.ts"), host);
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2023", module: "nodenext", lib: ["es2024"], strict: true, noEmit: true,
        allowImportingTsExtensions: true, erasableSyntaxOnly: true, skipLibCheck: false,
        types: ["node"], typeRoots: [join(root, "node_modules/@types")],
      },
      include: ["kit.ts", "host.ts"],
    }),
  );
  run(consumer, process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", "."]);
  const kitBundle = await build({ entryPoints: [join(consumer, "kit.ts")], bundle: true, write: false, metafile: true, platform: "neutral" });
  assert.deepEqual(Object.keys(kitBundle.metafile.inputs).map((f) => f.split("/").pop()), ["kit.ts"]);
  assert.deepEqual(Object.values(kitBundle.metafile.outputs)[0].imports, []);

  const result = JSON.parse(run(consumer, process.execPath, ["host.ts"]));
  assert.equal(result.limits, 1000);
  assert.equal(result.canonical, '{"a":[2],"b":1}');
  assert.equal(result.refused, "Missing");
  assert.equal(result.retrySame, true);
  assert.equal(result.head.value.tx, "1");
  assert.deepEqual(result.changes.value.changes, [{ tx: "1", edits: [{ added: "n2" }] }]);
  assert.deepEqual(result.origin.value.state, { notes: [{ id: "n1", text: "hello" }] });

  const core = await build({
    stdin: { resolveDir: consumer, contents: 'export * from "@chiselkit/brain"' },
    bundle: true, write: false, metafile: true, platform: "browser", format: "esm",
  });
  const inputs = Object.keys(core.metafile.inputs).filter((f) => f !== "<stdin>");
  assert.ok(inputs.length > 0 && inputs.every((f) => f.includes("node_modules/@chiselkit/brain/lib/")), inputs.join());
  assert.deepEqual(Object.values(core.metafile.outputs)[0].imports, []);

  const work = join(dir, "worker");
  mkdirSync(work);
  await bundleWorker(
    work,
    `import {BrainObject} from "@chiselkit/brain/cloudflare"
    export {BrainService,default} from "@chiselkit/brain/cloudflare"
    export class TestObject extends BrainObject {}`,
    "brain-package",
    { resolveDir: consumer, conditions: [] },
  );
  const worker = await serveWorker(work, () => ({
    version: 1, issuedAt: Date.now(), organization: "o", canvas: "c", artifact: "packed",
    actor: { kind: "agent", id: "a", label: "A" }, role: "editor",
  }));
  t.after(() => worker.stop());
  assert.ok((await worker.call("create", { state: { title: "Standup" } })).ok);
  const written = await worker.call("apply", { requestId: 1, edits: [{ title: "Retro" }] });
  assert.equal(written.value?.tx, "1", JSON.stringify(written));
  assert.deepEqual(await worker.call("apply", { requestId: 1, edits: [{ title: "Retro" }] }), written);
});
