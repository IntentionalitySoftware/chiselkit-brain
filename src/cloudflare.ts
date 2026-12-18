import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { Artifact, type BrainMethod } from "./runtime.ts";
import { checkContext, rejected } from "./common.ts";
import { mark, stone } from "./lifecycle.ts";
import type { Pin, Sql, StorageAdapter } from "./ports.ts";
import type { CallerContext, BrainOptions, Outcome } from "./types.ts";

export function cloudflareStorage(ctx: DurableObjectState, registry: StorageAdapter["registry"]): StorageAdapter {
  return {
    sql: ctx.storage.sql as unknown as Sql,
    exclusive: (step) => ctx.blockConcurrencyWhile(step),
    atomic: (step) => ctx.storage.transactionSync(step),
    flush: () => ctx.storage.sync(),
    deleteAll: () => ctx.storage.deleteAll(),
    registry,
  };
}
function holdsArtifact(ctx: DurableObjectState) {
  return ctx.storage.sql
    .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name<>'tombstone' AND name NOT GLOB '_cf_*' LIMIT 1")
    .toArray().length > 0;
}
export function tombstoneRegistry(ctx: DurableObjectState, registry: boolean) {
  const name = ctx.id.name;
  if (name === undefined ? registry && holdsArtifact(ctx) : name.startsWith("tombstone:") !== registry)
    throw new Error(registry ? "not a tombstone registry" : "a tombstone registry holds no artifact");
}

interface Env {
  ARTIFACTS: DurableObjectNamespace<BrainObject>;
}
export class BrainObject extends DurableObject<Env> {
  #store: StorageAdapter;
  #artifact: Artifact;
  constructor(ctx: DurableObjectState, env: Env, options: BrainOptions = {}) {
    super(ctx, env);
    this.#store = cloudflareStorage(ctx, (id) => env.ARTIFACTS.getByName("tombstone:" + id));
    this.#artifact = new Artifact(this.#store, {
      now: Date.now,
      seed: () => crypto.randomUUID(),
      ...options,
      retain: (task) => ctx.waitUntil(task),
    });
  }
  async call(ctx: CallerContext, method: BrainMethod, input: unknown): Promise<Outcome<unknown>> {
    tombstoneRegistry(this.ctx, false);
    return this.#artifact.call(ctx, method, input, (source, m, i) =>
      this.env.ARTIFACTS.getByName("artifact:" + source.artifact).call(source, m, i),
    );
  }
  async markTombstone(pin: Pin) {
    tombstoneRegistry(this.ctx, true);
    return mark(this.#store, pin);
  }
  async tombstonePin() {
    tombstoneRegistry(this.ctx, true);
    return stone(this.#store);
  }
}
export class BrainService extends WorkerEntrypoint<Env> {
  async call(ctx: CallerContext, method: BrainMethod, input: any = {}): Promise<Outcome<unknown>> {
    try {
      const now = Date.now();
      const defect = checkContext(ctx, now) ?? (method === "fork" ? checkContext(input?.target, now) : undefined);
      if (defect) return defect;
      const id = method === "fork" ? input.target.artifact : ctx.artifact;
      return await this.env.ARTIFACTS.getByName("artifact:" + id).call(ctx, method, input);
    } catch (err) {
      return rejected(err);
    }
  }
}
export default {
  async fetch() {
    return new Response(null, { status: 404 });
  },
};
