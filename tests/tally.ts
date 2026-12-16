import type { Json, Kit, Outcome } from "../src/types.ts";

type Edit = { add: string[] };
type Change = { added: string };
type Checkpoint = { items: string[] };

export const tally: Kit<string[], Edit, Change[], Checkpoint> = {
  version: "tally-v1",
  checkpoint: (items) => ({ items: [...items] }),
  restore: ({ items }) => [...items],
  apply(items, edits, _inputs, options) {
    const added = edits.flatMap((edit) => edit.add);
    if (added.length === 0 || !added.every((item) => typeof item === "string" && item.length > 0))
      return { ok: false, code: "EmptyEdit", message: "Expected items" };
    const cells = added.reduce((n, item) => n + item.length, 0);
    const changes = added.map((item) => ({ added: item }));
    const truncated = options?.diffLimit !== undefined && cells > options.diffLimit;
    return {
      ok: true,
      value: {
        state: [...items, ...added],
        changes,
        previous: null,
        counts: { added: added.length, cells },
        ...(truncated ? { truncated: true as const } : {}),
      },
    };
  },
  describe(items, budget) {
    if (budget < 8) return { ok: false, code: "BudgetTooSmall", message: "Budget too small", details: { budget } };
    return { ok: true, value: { size: items.length } };
  },
  trace(items, query): Json | Outcome<Json> {
    const item = (query as { item?: unknown } | null)?.item;
    if (item === "raw") return { ok: "yes" };
    if (item === "extra") return { ok: true, value: 1, extra: 2 };
    if (item === "near") return { ok: false, code: "Near", message: "Near", hint: 1 };
    const index = items.indexOf(item as string);
    if (index < 0) return { ok: false, code: "MissingItem", message: "Missing item", details: { item: String(item) } };
    return { ok: true, value: { index } };
  },
  verifyIntegrity: (items) => ({ valid: items.every((item) => item.length > 0), items: items.length }),
};

export const plain: Kit<string[], Edit, Change[], Checkpoint> = {
  version: tally.version,
  checkpoint: tally.checkpoint,
  restore: tally.restore,
  apply(items, edits, inputs) {
    const result = tally.apply(items, edits, inputs);
    if (!result.ok) return result;
    const { state, changes, previous } = result.value;
    return { ok: true, value: { state, changes, previous } };
  },
};

export type Call = (method: string, input?: unknown) => Promise<any>;
export async function adapterScenario(call: Call) {
  return {
    created: await call("create", { state: { items: ["a"] } }),
    refused: await call("apply", { requestId: 1, edits: [{ add: [] }] }),
    domainTruncated: await call("apply", { requestId: 2, edits: [{ add: ["abc", "defg"] }], diffLimit: 5 }),
    withinLimit: await call("apply", { requestId: 3, edits: [{ add: ["x", "y"] }], diffLimit: 2 }),
    brainTruncated: await call("apply", { requestId: 5, edits: [{ add: ["p", "q"] }], diffLimit: 1 }),
    full: await call("apply", { requestId: 4, edits: [{ add: ["z"] }] }),
    changes: await call("changesSince", { tx: "0" }),
    describeRefused: await call("describe", { budget: 4 }),
    describeOk: await call("describe", { budget: 12 }),
    describeOver: await call("describe", { budget: 9 }),
    traceOk: await call("trace", { query: { item: "defg" } }),
    traceRefused: await call("trace", { query: { item: "nope" } }),
    traceRaw: await call("trace", { query: { item: "raw" } }),
    traceExtra: await call("trace", { query: { item: "extra" } }),
    traceNear: await call("trace", { query: { item: "near" } }),
    verify: await call("verifyIntegrity"),
    read: await call("read"),
  };
}
