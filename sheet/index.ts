import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { METHODS } from "./contract.ts";
import type * as C from "../build/contract.ts";
interface Env {
  WORKBOOKS: DurableObjectNamespace<WorkbookObject>;
  HOST?: unknown;
}

import {
  SheetBackend,
  checkContext,
  checkInput,
  fail,
  unavailable,
  type Context,
  type Method,
  type Outcome,
  type Input,
} from "./backend.ts";
import { cloudflareStorage, tombstoneRegistry } from "../src/cloudflare.ts";
import { mark, stone } from "../src/lifecycle.ts";
import type { Pin, StorageAdapter } from "../src/ports.ts";
function seed(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return (value & 0x7fff_ffff_ffff_ffffn).toString();
}

async function dispatch(env: Env, method: Method, ctx: unknown, input: unknown): Promise<Outcome> {
  try {
    const context = checkContext(ctx);
    if (context) return context;
    const refused = checkInput(method, input);
    if (refused) return refused;
    const c = ctx as Context;
    if (METHODS[method].write && c.role === "viewer") return fail("RoleForbidden");
    if (method === "fork") {
      // M12 §2: the target object runs the fork; it asks the source for its state.
      const { target, ...rest } = input as Input;
      const defect = checkContext(target);
      if (defect) return fail("InvalidContext", defect.message, { ...defect.details, field: "target" });
      const t = target as Context;
      if (t.role === "viewer") return fail("RoleForbidden");
      if (t.workbook === c.workbook) return fail("InvalidRequest", "invalid input: the target is the source");
      const stub = env.WORKBOOKS.get(env.WORKBOOKS.idFromName(t.workbook));
      return (await stub.fork(t, { ...rest, source: c })) as Outcome;
    }
    const stub = env.WORKBOOKS.get(env.WORKBOOKS.idFromName(c.workbook));
    const outcome = await stub.call(method, c, input as Input);
    return outcome as Outcome;
  } catch {
    return unavailable();
  }
}

// ---------------------------------------------------------------------------
// The entrypoint

type Reply<T> = Promise<C.Outcome<T>>;

export class Sheets extends WorkerEntrypoint<Env> implements C.SheetsContract {
  create(ctx: C.SheetContext, input: C.CreateInput): Reply<C.CreateValue> {
    return dispatch(this.env, "create", ctx, input) as Reply<C.CreateValue>;
  }
  open(ctx: C.SheetContext, input: C.OpenInput): Reply<C.OpenValue> {
    return dispatch(this.env, "open", ctx, input) as Reply<C.OpenValue>;
  }
  inspect(ctx: C.SheetContext, input: C.InspectInput): Reply<C.InspectValue> {
    return dispatch(this.env, "inspect", ctx, input) as Reply<C.InspectValue>;
  }
  resolve(ctx: C.SheetContext, input: C.ResolveInput): Reply<C.ResolveValue> {
    return dispatch(this.env, "resolve", ctx, input) as Reply<C.ResolveValue>;
  }
  read(ctx: C.SheetContext, input: C.ReadInput): Reply<C.ReadValue> {
    return dispatch(this.env, "read", ctx, input) as Reply<C.ReadValue>;
  }
  apply(ctx: C.SheetContext, input: C.ApplyInput): Reply<C.ApplyValue> {
    return dispatch(this.env, "apply", ctx, input) as Reply<C.ApplyValue>;
  }
  export(ctx: C.SheetContext, input: C.ExportInput): Reply<C.ExportValue> {
    return dispatch(this.env, "export", ctx, input) as Reply<C.ExportValue>;
  }
  lastEdited(ctx: C.SheetContext, input: C.LastEditedInput): Reply<C.LastEditedValue> {
    return dispatch(this.env, "lastEdited", ctx, input) as Reply<C.LastEditedValue>;
  }
  destroy(ctx: C.SheetContext, input: C.DestroyInput): Reply<C.DestroyValue> {
    return dispatch(this.env, "destroy", ctx, input) as Reply<C.DestroyValue>;
  }
  revertTo(ctx: C.SheetContext, input: C.RevertToInput): Reply<C.RevertToValue> {
    return dispatch(this.env, "revertTo", ctx, input) as Reply<C.RevertToValue>;
  }
  changesSince(ctx: C.SheetContext, input: C.ChangesSinceInput): Reply<C.ChangesSinceValue> {
    return dispatch(this.env, "changesSince", ctx, input) as Reply<C.ChangesSinceValue>;
  }
  head(ctx: C.SheetContext, input: C.HeadInput): Reply<C.HeadValue> {
    return dispatch(this.env, "head", ctx, input) as Reply<C.HeadValue>;
  }
  describe(ctx: C.SheetContext, input: C.DescribeInput): Reply<C.DescribeValue> {
    return dispatch(this.env, "describe", ctx, input) as Reply<C.DescribeValue>;
  }
  traceCell(ctx: C.SheetContext, input: C.TraceCellInput): Reply<C.TraceCellValue> {
    return dispatch(this.env, "traceCell", ctx, input) as Reply<C.TraceCellValue>;
  }
  verifyIntegrity(ctx: C.SheetContext, input: C.VerifyIntegrityInput): Reply<C.VerifyIntegrityValue> {
    return dispatch(this.env, "verifyIntegrity", ctx, input) as Reply<C.VerifyIntegrityValue>;
  }
  fork(ctx: C.SheetContext, input: C.ForkInput): Reply<C.ForkValue> {
    return dispatch(this.env, "fork", ctx, input) as Reply<C.ForkValue>;
  }
  importCsv(ctx: C.SheetContext, input: C.ImportCsvInput): Reply<C.ImportCsvValue> {
    return dispatch(this.env, "importCsv", ctx, input) as Reply<C.ImportCsvValue>;
  }
  stats(ctx: C.SheetContext, input: C.StatsInput): Reply<C.StatsValue> {
    return dispatch(this.env, "stats", ctx, input) as Reply<C.StatsValue>;
  }
  digest(ctx: C.SheetContext, input: C.DigestInput): Reply<C.DigestValue> {
    return dispatch(this.env, "digest", ctx, input) as Reply<C.DigestValue>;
  }
}

// ---------------------------------------------------------------------------

export class WorkbookObject extends DurableObject<Env> {
  readonly #store: StorageAdapter;
  readonly #backend: SheetBackend;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = cloudflareStorage(ctx, (id) => env.WORKBOOKS.getByName("tombstone:" + id));
    this.#backend = new SheetBackend(this.#store, seed, Date.now, env.HOST);
  }
  async markTombstone(pin: Pin) {
    tombstoneRegistry(this.ctx, true);
    return mark(this.#store, pin);
  }
  async tombstonePin() {
    tombstoneRegistry(this.ctx, true);
    return stone(this.#store);
  }
  async call(method: Method, ctx: Context, input: Input): Promise<Outcome> {
    tombstoneRegistry(this.ctx, false);
    return this.#backend.call(method, ctx, input) as Promise<Outcome>;
  }
  async fork(ctx: Context, input: Input): Promise<Outcome> {
    tombstoneRegistry(this.ctx, false);
    const source = input.source as Context;
    return this.#backend.fork(ctx, input, async () => {
      const stub = this.env.WORKBOOKS.getByName(source.workbook);
      return stub.call("forkSource" as Method, source, input.at === undefined ? {} : { at: input.at });
    }) as Promise<Outcome>;
  }
}
export default {
  async fetch(): Promise<Response> {
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
