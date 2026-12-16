import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { jsonBackend, type CallerContext, type Kit } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { assertEditParity } from "./conformance.ts";

type Edit = { add: number };
type Change = { before: number; after: number; label: string };
const counter: Kit<number, Edit, Change[], { count: number }> = {
  version: "counter-v1",
  checkpoint: (count) => ({ count }),
  restore: ({ count }) => count,
  apply(before, edits, { clockMs, seed, timeZone }) {
    if (edits.length !== 1 || !Number.isSafeInteger(edits[0]?.add))
      return { ok: false, code: "InvalidIncrement", message: "Expected one integer" };
    const after = before + edits[0].add;
    const changes = [{ before, after, label: `${clockMs}:${seed}:${timeZone}` }];
    return { ok: true, value: { state: after, changes, previous: [{ add: -edits[0].add }] } };
  },
};

test("jsonBackend preserves kit checkpoints, semantic changes, inverse edits and refusals on replay", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "brain-kit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const inputs = { clockMs: 1704067200000, seed: "7", timeZone: "America/Chicago" };
  const ctx: CallerContext = {
    version: 1,
    organization: "o",
    canvas: "c",
    artifact: "counter",
    issuedAt: inputs.clockMs,
    actor: { kind: "person", id: "p", label: "Editor" },
    role: "editor",
  };
  const options = {
    directory,
    backend: jsonBackend(counter),
    now: () => inputs.clockMs,
    seed: () => inputs.seed,
    timeZone: inputs.timeZone,
  };
  let brain = openNodeBrain(options);
  t.after(() => brain.close());
  assert.ok((await brain.create(ctx, { state: counter.checkpoint(3) })).ok);
  let requestId = 0;
  const hosted = {
    async read() {
      const read = await brain.read(ctx);
      assert.ok(read.ok);
      return read.value.state;
    },
    async apply(edits: Edit[]) {
      const r = await brain.apply(ctx, { requestId: ++requestId, edits });
      if (!r.ok) return r;
      assert.ok(r.value.changes);
      return {
        ok: true as const,
        value: { changes: r.value.changes.edits as Change[], previous: r.value.previous as Edit[] | null },
      };
    },
  };
  const invalid = await assertEditParity(counter, 3, [], inputs, counter.checkpoint, hosted);
  assert.ok(!invalid.ok && invalid.code === "InvalidIncrement");
  const result = await assertEditParity(counter, 3, [{ add: 4 }], inputs, counter.checkpoint, hosted);
  assert.ok(result.ok);
  assert.equal(result.value.state, 7);
  await brain.close();
  brain = openNodeBrain({ ...options, seed: () => "different" });
  assert.deepEqual(await hosted.read(), { count: 7 });
  assert.deepEqual(await brain.changesSince(ctx, { tx: "0" }), {
    ok: true, value: { tx: "1", changes: [{ tx: "1", edits: result.value.changes }] },
  });
});
