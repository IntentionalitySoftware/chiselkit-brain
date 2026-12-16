import assert from "node:assert/strict";
import type { Inputs, Kit, Outcome } from "../src/types.ts";

export async function assertEditParity<S, E, C, P, I, View>(
  kit: Kit<S, E, C, P, I>,
  initial: S,
  edits: E[],
  inputs: Inputs,
  observe: (state: S) => View,
  hosted: {
    read(): Promise<View>;
    apply(edits: E[], inputs: Inputs): Promise<Outcome<{ changes: C; previous: I }>>;
  },
) {
  const direct = kit.restore(structuredClone(kit.checkpoint(initial)));
  const before = observe(initial);
  assert.deepEqual(observe(direct), before);
  assert.deepEqual(await hosted.read(), before);
  const result = kit.apply(direct, structuredClone(edits), structuredClone(inputs));
  const recorded = await hosted.apply(structuredClone(edits), structuredClone(inputs));
  if (!result.ok) {
    assert.deepEqual(recorded, result);
    assert.deepEqual(observe(direct), before);
    assert.deepEqual(await hosted.read(), before);
    return result;
  }
  assert.ok(recorded.ok);
  const { state, changes, previous } = result.value;
  assert.deepEqual(recorded.value.changes, changes);
  assert.deepEqual(recorded.value.previous, previous);
  assert.deepEqual(await hosted.read(), observe(state));
  return result;
}
