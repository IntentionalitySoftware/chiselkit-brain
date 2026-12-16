import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Artifact, client, type Route } from "./runtime.ts";
import { checkContext, fail } from "./common.ts";
import { mark, stone } from "./lifecycle.ts";
import type { Sql, SqlValue, StorageAdapter } from "./ports.ts";
import type { Brain, BrainOptions } from "./types.ts";

export function nodeStorage(file: string, registry: StorageAdapter["registry"]) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; PRAGMA journal_mode = DELETE");
  let tail: Promise<unknown> = Promise.resolve();
  const sql: Sql = {
    get databaseSize() {
      return statSync(file).size;
    },
    exec<R>(statement: string, ...args: SqlValue[]) {
      const rows = db.prepare(statement).all(...args.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v)));
      for (const row of rows)
        for (const [k, v] of Object.entries(row)) {
          if (v instanceof Uint8Array) Object.assign(row, { [k]: v.slice().buffer });
        }
      return {
        one() {
          if (rows.length !== 1) throw Error("expected one row");
          return rows[0] as R;
        },
        toArray() {
          return rows as R[];
        },
        [Symbol.iterator]() {
          return (rows as R[])[Symbol.iterator]();
        },
      };
    },
  };
  const storage: StorageAdapter & { close(): Promise<void> } = {
    sql,
    registry,
    exclusive(step) {
      const next = tail.then(step, step);
      tail = next.then(
        () => {},
        () => {},
      );
      return next;
    },
    atomic(step) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = step();
        db.exec("COMMIT");
        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async flush() {},
    async deleteAll() {
      db.exec("PRAGMA foreign_keys=OFF");
      try {
        storage.atomic(() => {
          for (const { name } of db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all())
            db.exec(`DROP TABLE "${String(name).replaceAll('"', '""')}"`);
        });
        db.exec("VACUUM");
      } finally {
        db.exec("PRAGMA foreign_keys=ON");
      }
    },
    async close() {
      await tail;
      db.close();
    },
  };
  return storage;
}

export function openNodeBrain(options: BrainOptions & { directory: string }): Brain & { close(): Promise<void> } {
  mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  const owner = new DatabaseSync(join(options.directory, "owner.sqlite"));
  try {
    owner.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
  } catch (e) {
    owner.close();
    throw new Error("Brain requires exclusive ownership of the SQLite directory", { cause: e });
  }
  const stores = new Map<string, ReturnType<typeof nodeStorage>>();
  const artifacts = new Map<string, Artifact>();
  const now = options.now ?? Date.now;
  function store(id: string) {
    const key = createHash("sha256").update(id).digest("hex");
    let s = stores.get(key);
    if (!s) {
      s = nodeStorage(join(options.directory, key + ".sqlite"), (artifact) => {
        const pin = store("tombstone:" + artifact);
        return { markTombstone: (p) => mark(pin, p), tombstonePin: async () => stone(pin) };
      });
      stores.set(key, s);
    }
    return s;
  }
  let closed = false;
  const pending = new Set<Promise<unknown>>();
  const route: Route = async (ctx, method, input) => {
    if (closed) return fail("EngineUnavailable");
    const defect = checkContext(ctx, now()) ?? (method === "fork" ? checkContext(input?.target, now()) : undefined);
    if (defect) return defect;
    const id = method === "fork" ? input.target.artifact : ctx.artifact;
    let artifact = artifacts.get(id);
    if (!artifact) {
      artifact = new Artifact(store("artifact:" + id), {
        ...options,
        now,
        seed: options.seed ?? (() => randomBytes(8).toString("hex")),
        retain() {},
      });
      artifacts.set(id, artifact);
    }
    const call = artifact.call(ctx, method, input, route);
    pending.add(call);
    try {
      return await call;
    } finally {
      pending.delete(call);
    }
  };
  return Object.assign(client(route), {
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled(pending);
      await Promise.all(Array.from(artifacts.values(), (a) => a.drain()));
      await Promise.all(Array.from(stores.values(), (s) => s.close()));
      owner.close();
    },
  });
}
