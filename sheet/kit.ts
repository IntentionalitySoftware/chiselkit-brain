import { ENGINE, LIMITS } from "../build/contract.ts";
import type { ChangeSet, Entry, MutationDiff, Outcome, ReadValue } from "../build/contract.ts";
import { SheetWasm, unavailable } from "./wasm.ts";

type Inputs = { clockMs: number; seed: string; timeZone: string };
type Stamp = { clock_ms: string; seed: string };
type SheetState = { engine: SheetWasm; handle: string; base: unknown; stamp: Stamp };
type Checkpoint = { base: unknown; image: string; stamp: Stamp };
type Applied = { state: SheetState; changes: ChangeSet; previous: Entry[] | null; diff: MutationDiff | null };

function stamp(inputs: Inputs): Stamp {
  return { clock_ms: String(inputs.clockMs), seed: inputs.seed };
}

function query<T>(engine: SheetWasm, request: unknown): T {
  const result = engine.parse<T>(engine.raw(request));
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

export function createSheetKit(module: WebAssembly.Module) {
  function start(request: unknown, stamp: Stamp): SheetState {
    const engine = new SheetWasm(module);
    const { handle, base } = query<{ handle: string; base: unknown }>(engine, request);
    return { engine, handle, base, stamp };
  }

  return {
    version: ENGINE,
    create(inputs: Inputs) {
      return start({ op: "create", ...stamp(inputs), tz: inputs.timeZone }, stamp(inputs));
    },
    checkpoint({ engine, handle, base, stamp }: SheetState): Checkpoint {
      const image = query<string>(engine, { op: "checkpoint", handle, ...stamp });
      return { base: structuredClone(base), image, stamp: { ...stamp } };
    },
    restore({ base, image, stamp }: Checkpoint) {
      const state = start({ op: "restore", base, deltas: [], checkpoint: image }, { ...stamp });
      state.base = structuredClone(base);
      return state;
    },
    apply(state: SheetState, edits: Entry[], inputs: Inputs): Outcome<Applied> {
      const next = stamp(inputs);
      try {
        const result = state.engine.write({
          op: "apply2",
          handle: state.handle,
          entries: edits,
          unbounded: false,
          ...next,
        });
        if (!result.ok) return result;
        state.stamp = next;
        const { changes, previous, diff } = result.value;
        return { ok: true, value: { state, changes, previous, diff } };
      } catch {
        return unavailable();
      }
    },
    read({ engine, handle }: SheetState, ref: string) {
      const request = { op: "read", handle, ref, limit: LIMITS.maxReadCells, formulas: true, display: true };
      const { rows, cols, values, formulas, display } = query<Omit<ReadValue, "tx">>(engine, request);
      return { rows, cols, values, formulas, display };
    },
    digest({ engine, handle }: SheetState) {
      return query<string>(engine, { op: "digest", handle });
    },
    close({ engine, handle }: SheetState) {
      query(engine, { op: "close", handle });
    },
  };
}
