import {
  checkContext,
  canonical,
  fail,
  hash,
  LIMITS,
  ok,
  rejected,
  request,
  requireValid,
  txNumber,
  utf8,
} from "./common.ts";
import { Jobs } from "./jobs.ts";
import { Journal } from "./journal.ts";
import { Lifecycle } from "./lifecycle.ts";
import type { StorageAdapter, StatefulBackendAdapter } from "./ports.ts";
import type {
  BackendAdapter,
  CallerContext,
  Brain,
  BrainOptions,
  Inputs,
  JobStatus,
  Json,
  Kit,
  Outcome,
  Written,
} from "./types.ts";

export function jsonBackend<S, E extends Json, C extends Json[], P extends Json, I extends Json[] | null>(
  kit: Kit<S, E, C, P, I>,
): BackendAdapter {
  const backend: BackendAdapter = {
    version: kit.version,
    apply(checkpoint, edits, inputs, options) {
      const result = kit.apply(kit.restore(checkpoint as P), edits as E[], inputs, options);
      if (!result.ok) return result;
      const { state, changes, previous, counts, truncated } = result.value;
      return ok({
        state: kit.checkpoint(state),
        edits: changes,
        previous,
        ...(counts === undefined ? {} : { counts }),
        ...(truncated === undefined ? {} : { truncated }),
      });
    },
  };
  const { describe, trace, verifyIntegrity } = kit;
  if (describe) backend.describe = (checkpoint, budget) => describe.call(kit, kit.restore(checkpoint as P), budget);
  if (trace) backend.trace = (checkpoint, query) => trace.call(kit, kit.restore(checkpoint as P), query);
  if (verifyIntegrity)
    backend.verifyIntegrity = (checkpoint) => verifyIntegrity.call(kit, kit.restore(checkpoint as P));
  return backend;
}

function settle(value: Json | Outcome<Json>): Outcome<Json> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value).sort().join(",");
    const v = value as Record<string, unknown>;
    if (v.ok === true && keys === "ok,value") return ok(v.value as Json);
    if (
      v.ok === false &&
      typeof v.code === "string" &&
      typeof v.message === "string" &&
      (keys === "code,message,ok" ||
        (keys === "code,details,message,ok" &&
          !!v.details &&
          typeof v.details === "object" &&
          !Array.isArray(v.details)))
    )
      return value as Outcome<Json>;
  }
  return ok(value as Json);
}

export const replacementBackend: BackendAdapter = {
  version: "head-json-v1",
  apply(state, edits) {
    if (edits.length !== 1) return fail("InvalidRequest");
    return ok({ state: edits[0], edits, previous: [state] });
  },
};
type Session = { state: Json; timeZone: string };
function sessions(backend: BackendAdapter): StatefulBackendAdapter<Session> {
  return {
    version: backend.version,
    restore(base, _file, checkpoint) {
      return checkpoint === undefined ? (base as Session) : JSON.parse(checkpoint);
    },
    replay(session, text) {
      const { edits, inputs } = JSON.parse(text);
      const applied = backend.apply(session.state, edits, inputs);
      requireValid(applied.ok, "EngineMismatch");
      session.state = applied.value.state;
    },
    digest: (s) => hash(s),
    checkpoint: (s) => utf8.encode(canonical(s)),
    close() {},
  };
}
export type BrainMethod = keyof Brain;
export type Route = (ctx: CallerContext, method: BrainMethod, input: any) => Promise<Outcome<unknown>>;
export function client(route: Route): Brain {
  const methods: BrainMethod[] = [
    "create",
    "head",
    "read",
    "apply",
    "revertTo",
    "changesSince",
    "describe",
    "trace",
    "verifyIntegrity",
    "lastEdited",
    "fork",
    "destroy",
    "submitJob",
    "jobStatus",
    "cancelJob",
    "resumeJob",
  ];
  return Object.fromEntries(
    methods.map((method) => [
      method,
      async (ctx: CallerContext, input = {}) => {
        try {
          return await route(structuredClone(ctx), method, structuredClone(input));
        } catch (e) {
          return rejected(e);
        }
      },
    ]),
  ) as unknown as Brain;
}
export type RuntimeOptions = BrainOptions & {
  now: () => number;
  seed: () => string;
  retain: (task: Promise<unknown>) => void;
};
export class Artifact {
  private opts: RuntimeOptions;
  private backend: BackendAdapter;
  private journal: Journal<Session>;
  private life: Lifecycle<Session>;
  private jobs: Jobs<Session>;
  private cached?: { session: Session; snapshotTx: number; head: number };
  constructor(storage: StorageAdapter, options: RuntimeOptions) {
    this.opts = options;
    this.backend = options.backend ?? replacementBackend;
    this.journal = new Journal(storage, sessions(this.backend), { compressDeltas: true });
    this.life = new Lifecycle(this.journal, () => {
      this.cached = undefined;
    });
    this.jobs = new Jobs(this.life, options.executor, options.retain);
  }
  drain() {
    return this.jobs.drain();
  }
  private async open() {
    return (this.cached ??= await this.journal.recover(!!this.opts.migrate));
  }
  private async load(ctx: CallerContext, session: Session, sourceTx?: string, key?: string) {
    const delta = canonical(session);
    requireValid(utf8.encode(delta).length <= LIMITS.maxDeltaBytes, "DeltaTooLarge");
    const digest = await hash(session);
    const meta = this.journal.meta();
    if (meta)
      return meta.format === "json" && meta.digest === digest ? ok(JSON.parse(meta.value)) : fail("ArtifactExists");
    const value = { tx: "0", digest, engine: this.backend.version, ...(sourceTx ? { sourceTx } : {}) };
    await this.journal.load(ctx, key ? "fork" : "json", key ?? digest, JSON.stringify(value), {
      delta,
      digest,
      actor: ctx.actor,
      clock: String(this.opts.now()),
    });
    this.cached = { session, head: 1, snapshotTx: 0 };
    return ok(value);
  }
  async call(ctx: CallerContext, method: BrainMethod, input: any, source?: Route): Promise<Outcome<unknown>> {
    try {
      const defect = checkContext(ctx, this.opts.now());
      if (defect) return defect;
      if (
        ctx.role === "viewer" &&
        ["create", "apply", "revertTo", "fork", "destroy", "submitJob", "cancelJob", "resumeJob"].includes(method)
      )
        return fail("RoleForbidden");
      requireValid(input && typeof input === "object");
      if (method === "fork") {
        const target = input.target as CallerContext;
        const bad = checkContext(target, this.opts.now());
        if (bad) return bad;
        if (target.role === "viewer") return fail("RoleForbidden");
        request(input.requestId);
        requireValid(source && target.artifact !== ctx.artifact);
        return await this.life.fork(
          ctx,
          target,
          input.requestId,
          input.at,
          () => source(ctx, "read", input.at === undefined ? {} : { at: input.at }),
          async (value, key) => {
            const image = value as { state: Json; tx: string; timeZone: string };
            return this.load(target, { state: image.state, timeZone: image.timeZone }, image.tx, key);
          },
        );
      }
      const result = await this.life.run(ctx, method, () => this.serve(ctx, method, input));
      if (result.ok && method === "destroy") await this.jobs.abort();
      if (result.ok && method === "cancelJob" && (result.value as JobStatus).status === "cancelled")
        await this.jobs.cancel(input.key);
      if (result.ok && method === "jobStatus") return await this.jobs.progress(ctx, result.value as JobStatus);
      if (result.ok && (method === "submitJob" || method === "resumeJob"))
        return await this.jobs.dispatch(ctx, result.value as JobStatus, input.mode === "sync", method === "resumeJob");
      return result;
    } catch (e) {
      return rejected(e);
    }
  }
  private async serve(ctx: CallerContext, method: BrainMethod, input: any): Promise<Outcome<unknown>> {
    const j = this.journal;
    if (method === "create") return this.load(ctx, { state: input.state, timeZone: this.opts.timeZone ?? "UTC" });
    if (!j.meta()) return fail("ArtifactNotFound");
    const id = j.identity();
    if (method === "head" && id.engine === this.backend.version)
      return ok({ tx: String(id.tx - 1), digest: id.value_digest, engine: id.engine });
    if (method === "cancelJob" || method === "jobStatus" || method === "resumeJob")
      return this.jobs.lookup(input.key, method === "cancelJob");
    const live = await this.open();
    const head = live.head - 1;
    const tx = String(head);
    const at = input.at === undefined ? head : txNumber(input.at);
    requireValid(at <= head);
    const session = live.session;
    switch (method) {
      case "head":
        return ok({ tx, digest: j.identity().value_digest, engine: this.backend.version });
      case "submitJob":
        return this.jobs.accept(ctx, input);
      case "read": {
        const view = at === head ? session : (await j.restore(at + 1, false)).session;
        const digest = await hash(view);
        const stored = j.sql
          .exec<{ value_digest: string }>("SELECT value_digest FROM digests WHERE seq=?", at + 1)
          .one();
        requireValid(stored.value_digest === digest, "EngineMismatch");
        return ok({
          tx: String(at),
          digest,
          engine: this.backend.version,
          state: structuredClone(view.state),
          timeZone: view.timeZone,
        });
      }
      case "lastEdited": {
        const row = j.sql
          .exec<{ actor: string; clock_ms: string }>("SELECT actor,clock_ms FROM journal WHERE seq=?", at + 1)
          .one();
        return ok({ tx: String(at), actor: JSON.parse(row.actor), clockMs: Number(row.clock_ms) });
      }
      case "describe": {
        requireValid(Number.isSafeInteger(input.budget) && input.budget > 0 && input.budget <= 100000);
        const info = settle(
          this.backend.describe?.(structuredClone(session.state), input.budget) ?? {
            tx,
            engine: this.backend.version,
          },
        );
        if (!info.ok) return info;
        return utf8.encode(canonical(info.value)).length <= input.budget ? info : fail("BudgetExceeded");
      }
      case "verifyIntegrity":
        return settle(
          this.backend.verifyIntegrity?.(structuredClone(session.state)) ?? {
            valid: (await hash(session)) === id.value_digest,
          },
        );
      case "trace":
        return this.backend.trace
          ? settle(this.backend.trace(structuredClone(session.state), input.query))
          : fail("Unsupported");
      case "changesSince":
        return j.changesSince(txNumber(input.tx), head);
      case "revertTo":
      case "apply": {
        const rid = input.requestId;
        request(rid);
        const fingerprint = await hash({ method, input });
        const prior = await j.receipt(rid);
        if (prior) return prior.edits === fingerprint ? ok(JSON.parse(prior.result)) : fail("RequestMismatch");
        if (input.baseTx !== undefined && txNumber(input.baseTx) !== head) return fail("Conflict", { headTx: tx });
        if (input.diffLimit !== undefined) requireValid(Number.isSafeInteger(input.diffLimit) && input.diffLimit >= 0);
        let edits = input.edits;
        if (method === "revertTo") {
          const target = txNumber(input.tx);
          requireValid(target <= head);
          const state = (await j.restore(target + 1, false)).session.state;
          if (this.backend === replacementBackend) edits = [state];
          else {
            if (!this.backend.transition) return fail("Unsupported");
            edits = this.backend.transition(structuredClone(session.state), state);
          }
        }
        requireValid(Array.isArray(edits));
        const inputs: Inputs = { clockMs: this.opts.now(), seed: this.opts.seed(), timeZone: session.timeZone };
        const delta = canonical({ edits, inputs });
        requireValid(utf8.encode(delta).length <= LIMITS.maxDeltaBytes, "DeltaTooLarge");
        const applied = this.backend.apply(
          structuredClone(session.state),
          edits,
          inputs,
          input.diffLimit === undefined ? {} : { diffLimit: input.diffLimit },
        );
        if (!applied.ok) return applied;
        const domain = applied.value.counts;
        requireValid(
          domain === undefined ||
            (!!domain &&
              typeof domain === "object" &&
              Object.getPrototypeOf(domain) === Object.prototype &&
              Object.values(domain).every((n) => Number.isSafeInteger(n) && n >= 0)),
          "InvalidBackendResult",
        );
        requireValid(applied.value.truncated === undefined || applied.value.truncated === true, "InvalidBackendResult");
        const next = { state: applied.value.state, timeZone: session.timeZone };
        requireValid(utf8.encode(canonical(next)).length <= LIMITS.maxDeltaBytes, "ResultTooLarge");
        const digest = await hash(next);
        const seq = live.head + 1;
        const changes = { tx: String(seq - 1), edits: applied.value.edits };
        const items = changes.edits.length;
        const truncated = items > (input.diffLimit ?? LIMITS.maxChangeItems) || applied.value.truncated === true;
        const written: Written = {
          tx: changes.tx,
          engine: this.backend.version,
          digest,
          counts: { edits: items },
          ...(domain === undefined ? {} : { domainCounts: { ...domain } }),
          previous: applied.value.previous,
          changes: truncated ? null : changes,
          ...(truncated ? { truncated: true } : {}),
        };
        if (utf8.encode(canonical(written)).length > LIMITS.maxResultBytes) written.previous = null;
        const result = canonical(written);
        const retained = canonical(changes);
        requireValid(
          utf8.encode(result).length <= LIMITS.maxResultBytes && utf8.encode(retained).length <= LIMITS.maxResultBytes,
          "ResultTooLarge",
        );
        const snapshot = seq - live.snapshotTx >= LIMITS.snapshotEvery ? j.backend.checkpoint(next) : undefined;
        await j.append({
          seq,
          rid,
          delta,
          digest,
          fingerprint,
          result,
          changes: retained,
          items,
          actor: ctx.actor,
          clock: String(inputs.clockMs),
          snapshot,
        });
        this.cached = { session: next, head: seq, snapshotTx: snapshot ? seq : live.snapshotTx };
        return ok(JSON.parse(result));
      }
      default:
        return fail("InvalidRequest");
    }
  }
}
