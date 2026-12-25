import { LIMITS, chunks, compress, compressFromBytes, decoder, fail, inflate, join, ok, Refusal, requireValid, utf8 } from "./common.ts";
import type { Pin, Sql, SqlValue, StatefulBackendAdapter, StorageAdapter } from "./ports.ts";
import type { Outcome } from "./types.ts";

type Meta = { organization: string; canvas: string; workbook: string; format: string; digest: string; value: string };
type Identity = { engine: string; tx: number; value_digest: string };
type Row = { actor: unknown; clock: string; delta: string; digest: string; file?: Uint8Array; index?: () => void };
type Commit = Row & {
  seq: number;
  rid: number;
  fingerprint: string;
  result: string;
  changes: string;
  items: number;
  snapshot?: Uint8Array;
};
type Stored = string | ArrayBuffer;

const receiptReference = 0x00;
const replayBatch = 32;
async function stored(text: string, packing: boolean): Promise<Stored> {
  const packed = packing ? await compress(text) : undefined;
  return packed ? (packed.buffer as ArrayBuffer) : text;
}
function stringOf(value: SqlValue): Promise<string> {
  return typeof value === "string" ? Promise.resolve(value) : inflate(new Uint8Array(value as ArrayBuffer));
}

export class Journal<S> {
  readonly storage: StorageAdapter;
  readonly sql: Sql;
  readonly backend: StatefulBackendAdapter<S>;
  readonly compressDeltas: boolean;
  constructor(storage: StorageAdapter, backend: StatefulBackendAdapter<S>, { compressDeltas = false } = {}) {
    this.storage = storage;
    this.sql = storage.sql;
    this.backend = backend;
    this.compressDeltas = compressDeltas;
  }

  has(name: string) {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length > 0;
  }
  meta() {
    return this.has("meta") ? this.sql.exec<Meta>("SELECT * FROM meta").one() : undefined;
  }
  identity() {
    return this.sql.exec<Identity>("SELECT engine, tx, value_digest FROM identity").one();
  }

  private schema() {
    for (const ddl of [
      "meta(organization TEXT NOT NULL, canvas TEXT NOT NULL, workbook TEXT NOT NULL, format TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL)",
      "journal(seq INTEGER PRIMARY KEY, delta TEXT NOT NULL, actor TEXT NOT NULL, clock_ms TEXT NOT NULL)",
      "base_parts(part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)",
      "receipts(request_id INTEGER PRIMARY KEY, tx INTEGER NOT NULL UNIQUE REFERENCES journal(seq), edits TEXT NOT NULL, result TEXT NOT NULL)",
      "receipt_parts(request_id INTEGER NOT NULL REFERENCES receipts(request_id), part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(request_id,part))",
      "identity(engine TEXT NOT NULL, tx INTEGER NOT NULL, value_digest TEXT NOT NULL)",
      "snapshots(tx INTEGER PRIMARY KEY, parts INTEGER NOT NULL, value_digest TEXT NOT NULL, engine TEXT NOT NULL)",
      "snapshot_parts(tx INTEGER NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(tx,part))",
      "changes(seq INTEGER NOT NULL, part INTEGER NOT NULL, cells INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(seq,part))",
      "digests(seq INTEGER PRIMARY KEY, value_digest TEXT NOT NULL)",
      "journal_files(seq INTEGER NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(seq,part))",
      "migrations(seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, at_tx INTEGER NOT NULL, before_digest TEXT NOT NULL, after_digest TEXT NOT NULL, engine TEXT NOT NULL)",
    ])
      this.sql.exec("CREATE TABLE IF NOT EXISTS " + ddl);
  }
  async persist(step: () => void) {
    this.storage.atomic(step);
    await this.storage.flush();
  }
  private identify(seq: number, digest: string) {
    this.sql.exec(
      "INSERT INTO digests(seq,value_digest) VALUES (?,?) ON CONFLICT(seq) DO UPDATE SET value_digest=excluded.value_digest",
      seq,
      digest,
    );
    this.sql.exec("DELETE FROM identity");
    this.sql.exec("INSERT INTO identity(engine,tx,value_digest) VALUES (?,?,?)", this.backend.version, seq, digest);
  }
  private insert(seq: number, row: Row, delta: Stored) {
    this.schema();
    this.sql.exec(
      "INSERT INTO journal(seq,delta,actor,clock_ms) VALUES (?,?,?,?)",
      seq,
      delta,
      JSON.stringify(row.actor),
      row.clock,
    );
    this.identify(seq, row.digest);
    row.index?.();
  }
  async load(pin: Pin, format: string, fingerprint: string, value: string, row: Row) {
    const delta = await stored(row.delta, this.compressDeltas);
    return this.persist(() => {
      this.insert(1, row, delta);
      this.sql.exec(
        "INSERT INTO meta(organization,canvas,workbook,format,digest,value) VALUES (?,?,?,?,?,?)",
        pin.organization,
        pin.canvas,
        pin.artifact,
        format,
        fingerprint,
        value,
      );
      if (row.file)
        chunks(row.file).forEach((part, i) =>
          this.sql.exec("INSERT INTO base_parts(part,bytes) VALUES (?,?)", i, part),
        );
    });
  }
  async append(row: Commit) {
    const { seq, rid, fingerprint, result, changes, items, snapshot } = row;
    const [delta, packed] = await Promise.all([stored(row.delta, this.compressDeltas), compress(result)]);
    const bytes = packed ?? utf8.encode(result);
    const split = bytes.length > LIMITS.partBytes;
    const receipt: Stored = split ? "" : packed ? (packed.buffer as ArrayBuffer) : result;
    const at = changes.length >= compressFromBytes ? result.indexOf(changes) : -1;
    const retained =
      at >= 0
        ? Uint8Array.of(receiptReference, ...utf8.encode(at + ":" + changes.length))
        : ((await compress(changes)) ?? utf8.encode(changes));
    return this.persist(() => {
      this.insert(seq, row, delta);
      if (row.file)
        chunks(row.file).forEach((part, i) =>
          this.sql.exec("INSERT INTO journal_files(seq,part,bytes) VALUES (?,?,?)", seq, i, part),
        );
      this.sql.exec(
        "INSERT INTO receipts(request_id,tx,edits,result) VALUES (?,?,?,?)",
        rid,
        seq,
        fingerprint,
        receipt,
      );
      if (split)
        chunks(bytes).forEach((part, i) =>
          this.sql.exec("INSERT INTO receipt_parts(request_id,part,bytes) VALUES (?,?,?)", rid, i, part),
        );
      chunks(retained).forEach((part, i) =>
        this.sql.exec("INSERT INTO changes(seq,part,cells,data) VALUES (?,?,?,?)", seq, i, items, part),
      );
      this.sql.exec("DELETE FROM changes WHERE seq<=?", seq - LIMITS.maxChangesSinceTx);
      if (snapshot) {
        const parts = chunks(snapshot);
        this.sql.exec("DELETE FROM snapshot_parts");
        this.sql.exec("DELETE FROM snapshots");
        this.sql.exec(
          "INSERT INTO snapshots(tx,parts,value_digest,engine) VALUES (?,?,?,?)",
          seq,
          parts.length,
          row.digest,
          this.backend.version,
        );
        parts.forEach((p, i) => this.sql.exec("INSERT INTO snapshot_parts(tx,part,bytes) VALUES (?,?,?)", seq, i, p));
      }
    });
  }
  async receipt(rid: number) {
    if (!this.has("receipts")) return;
    const [row] = this.sql
      .exec<{
        tx: number;
        edits: string;
        result: SqlValue;
      }>("SELECT tx,edits,result FROM receipts WHERE request_id=?", rid)
      .toArray();
    if (!row) return;
    const result =
      row.result === ""
        ? await inflate(this.parts("SELECT bytes FROM receipt_parts WHERE request_id=? ORDER BY part", rid))
        : await stringOf(row.result);
    return { tx: row.tx, edits: row.edits, result };
  }
  private async retained(seq: number) {
    const bytes = this.parts("SELECT data AS bytes FROM changes WHERE seq=? ORDER BY part", seq);
    if (bytes[0] !== receiptReference) return inflate(bytes);
    const [at, length] = decoder.decode(bytes.subarray(1)).split(":").map(Number);
    const [owner] = this.sql
      .exec<{ request_id: number }>("SELECT request_id FROM receipts WHERE tx=?", seq)
      .toArray();
    requireValid(owner, "EngineMismatch");
    const receipt = await this.receipt(owner.request_id);
    return receipt!.result.slice(at, at + length);
  }
  private parts(sql: string, ...keys: number[]) {
    return join(
      this.sql
        .exec<{ bytes: ArrayBuffer }>(sql, ...keys)
        .toArray()
        .map((r) => r.bytes),
    );
  }
  async changesSince(since: number, head: number): Promise<Outcome<unknown>> {
    if (since > head) return fail("InvalidRequest");
    const missing = (reason: string) => fail("ChangesUnavailable", { headTx: String(head), reason });
    if (head - since > LIMITS.maxChangesSinceTx) return missing("gap");
    const rows = this.has("changes")
      ? this.sql
          .exec<{
            seq: number;
            cells: number;
          }>("SELECT seq,cells FROM changes WHERE seq>? AND part=0 ORDER BY seq", since + 1)
          .toArray()
      : [];
    if (rows.length !== head - since) return missing("release");
    if (rows.some((r) => r.cells < 0) || rows.reduce((n, r) => n + r.cells, 0) > LIMITS.maxChangeItems)
      return missing("size");
    const changes = [];
    let size = 0;
    for (const row of rows) {
      const text = await this.retained(row.seq);
      if ((size += utf8.encode(text).length) > LIMITS.maxResultBytes) return missing("size");
      changes.push(JSON.parse(text));
    }
    const value = { tx: String(head), changes };
    return utf8.encode(JSON.stringify(value)).length > LIMITS.maxResultBytes ? missing("size") : ok(value);
  }
  async restore(last: number, lazy: boolean) {
    const { backend, sql } = this;
    const base = JSON.parse(await stringOf(sql.exec<{ delta: SqlValue }>("SELECT delta FROM journal WHERE seq=1").one().delta));
    const parts = sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM base_parts ORDER BY part").toArray();
    const file = parts.length ? join(parts.map((p) => p.bytes)) : undefined;
    const open = (checkpoint?: string) => backend.restore(base, file, checkpoint, lazy);
    let session: S | undefined;
    let from = 1;
    const [snap] = sql
      .exec<{
        tx: number;
        parts: number;
        value_digest: string;
      }>("SELECT tx,parts,value_digest FROM snapshots WHERE engine=? AND tx<=? ORDER BY tx DESC LIMIT 1", backend.version, last)
      .toArray();
    if (snap && snap.tx >= 1) {
      const parts = sql
        .exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM snapshot_parts WHERE tx=? ORDER BY part", snap.tx)
        .toArray();
      if (parts.length === snap.parts) {
        try {
          session = open(await inflate(join(parts.map((p) => p.bytes))));
          if ((await backend.digest(session)) !== snap.value_digest) throw new Error("snapshot mismatch");
          from = snap.tx;
        } catch {
          if (session !== undefined) backend.close(session);
          session = undefined;
        }
      }
    }
    session ??= open();
    try {
      const files = new Set(
        this.has("journal_files")
          ? sql
              .exec<{ seq: number }>("SELECT DISTINCT seq FROM journal_files WHERE seq>? AND seq<=?", from, last)
              .toArray()
              .map((r) => r.seq)
          : [],
      );
      let seq = from;
      for (let batch; (batch = this.tail(seq, last)).length > 0; )
        for (const row of batch) {
          requireValid(row.seq === ++seq, "EngineMismatch");
          backend.replay(
            session,
            await stringOf(row.delta),
            lazy,
            files.has(seq) ? this.parts("SELECT bytes FROM journal_files WHERE seq=? ORDER BY part", seq) : undefined,
          );
        }
      requireValid(seq === last, "EngineMismatch");
      return { session, snapshotTx: from > 1 ? from : 0 };
    } catch (e) {
      backend.close(session);
      throw e;
    }
  }
  private tail(after: number, last: number) {
    return this.sql
      .exec<{
        seq: number;
        delta: SqlValue;
      }>("SELECT seq,delta FROM journal WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?", after, last, replayBatch)
      .toArray();
  }
  async recover(migrate: boolean, lazy = false): Promise<{ session: S; snapshotTx: number; head: number }> {
    const id = this.identity();
    const { n, first, last } = this.sql
      .exec<{
        n: number;
        first: number;
        last: number;
      }>("SELECT count(*) AS n,min(seq) AS first,max(seq) AS last FROM journal")
      .one();
    requireValid(n === id.tx && first === 1 && last === n, "EngineMismatch");
    const restored = await this.restore(n, lazy);
    try {
      const digest = await this.backend.digest(restored.session);
      if (digest !== id.value_digest) {
        if (lazy) {
          this.backend.close(restored.session);
          return this.recover(migrate, false);
        }
        if (!migrate) throw new Refusal(fail("EngineMismatch", { retryable: true }));
        await this.persist(() => {
          this.schema();
          this.sql.exec(
            "INSERT INTO migrations(kind,at_tx,before_digest,after_digest,engine) VALUES ('engine',?,?,?,?)",
            n,
            id.value_digest,
            digest,
            this.backend.version,
          );
          this.sql.exec("DELETE FROM snapshot_parts");
          this.sql.exec("DELETE FROM snapshots");
          this.identify(n, digest);
        });
        restored.snapshotTx = 0;
      }
      return { ...restored, head: n };
    } catch (e) {
      this.backend.close(restored.session);
      throw e;
    }
  }
}
