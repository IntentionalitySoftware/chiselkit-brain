import type { Pin, Sql, StatefulBackendAdapter, StorageAdapter } from "../src/ports.ts";
import { Journal } from "../src/journal.ts";
import { Lifecycle } from "../src/lifecycle.ts";
import { checkContext as validate, Refusal, sha256, utf8, decoder } from "../src/common.ts";
import type { CallerContext } from "../src/types.ts";
import wasmModule from "./engine.wasm";
import { ERRORS, LIMITS, METHODS } from "./contract.ts";
declare const RELEASE: string;

type Code = keyof typeof ERRORS;
export type Method = keyof typeof METHODS;
type Failure = { ok: false; code: Code; message: string; details?: Record<string, unknown> };
export type Outcome = { ok: true; value: unknown } | Failure;
type Actor = { kind: string; id: string; label: string };
export type Context = {
  version: 1;
  issuedAt: number;
  organization: string;
  canvas: string;
  workbook: string;
  actor: Actor;
  role: string;
};
export type Input = Record<string, unknown>;

const SIZE_LIMITS: Partial<Record<Code, keyof typeof LIMITS>> = {
  RequestTooLarge: "maxRequestBytes",
  BatchLimitExceeded: "maxEdits",
  ReadLimitExceeded: "maxReadCells",
  CellTooLong: "maxCellText",
  DeltaTooLarge: "maxDeltaBytes",
  ResultTooLarge: "maxResultBytes",
  FormulaNestingExceeded: "maxFormulaNesting",
  FormatAreaExceeded: "maxFormatCells",
};

export function fail(code: Code, message?: string, details?: Record<string, unknown>): Failure {
  const limit = SIZE_LIMITS[code];
  if (limit) details = { limit, max: LIMITS[limit], ...details };
  const out: Failure = { ok: false, code, message: (message ?? ERRORS[code][1]).slice(0, 1000) || code };
  if (details) out.details = details;
  return out;
}

export function unavailable(message = "the engine is unavailable; retrying is safe"): Failure {
  return fail("EngineUnavailable", message, { retryable: true });
}

type Api = {
  memory: WebAssembly.Memory;
  ck_session_version(): number;
  ck_alloc(bytes: number): number;
  ck_session(ptr: number, json: number, file: number): number;
  ck_out_ptr(): number;
};

/** Close a handle unused for this long when another session starts. */
const IDLE_MS = 60_000;

class Engine {
  private cause?: { error: unknown };
  /** The instance's exports, dropped once it is lost so its memory can be collected. */
  private api?: Api;
  /** Each open handle, the object that owns it, and when it was last used. */
  private readonly handles = new Map<string, { owner: WeakRef<object>; used: number }>();

  constructor() {
    this.api = new WebAssembly.Instance(wasmModule, {}).exports as unknown as Api;
    if (this.guard((api) => api.ck_session_version()) !== 1) throw new Error("expected session ABI 1");
  }

  get lost(): boolean {
    return this.cause !== undefined;
  }

  private guard<T>(f: (api: Api) => T): T {
    if (this.cause || !this.api) throw this.cause?.error ?? new Error("the engine instance is gone");
    try {
      return f(this.api);
    } catch (error) {
      this.cause = { error };
      this.api = undefined;
      this.handles.clear();
      throw error;
    }
  }

  /** One dispatch: raw response bytes, copied out of the instance. */
  raw(request: unknown, file?: Uint8Array): Uint8Array {
    return this.rawText(JSON.stringify(request), file);
  }

  /** One dispatch of request JSON text. */
  rawText(request: string, file?: Uint8Array): Uint8Array {
    const json = utf8.encode(request);
    const length = file?.length ?? 0;
    return this.guard((api) => {
      const ptr = api.ck_alloc(json.length + length) >>> 0;
      const view = new Uint8Array(api.memory.buffer);
      view.set(json, ptr);
      if (file) view.set(file, ptr + json.length);
      const size = api.ck_session(ptr, json.length, length) >>> 0;
      const out = api.ck_out_ptr() >>> 0;
      return new Uint8Array(api.memory.buffer, out, size).slice();
    });
  }

  /** One JSON dispatch: the `ok` payload, or a Refusal with the engine's code. */
  call(request: unknown, file?: Uint8Array): any {
    return this.parse(this.raw(request, file));
  }

  /** One dispatch of request JSON text: the `ok` payload, or a Refusal. */
  callText(request: string): any {
    return this.parse(this.rawText(request));
  }

  private parse(raw: Uint8Array): any {
    const response = JSON.parse(decoder.decode(raw));
    if (response && typeof response === "object" && "ok" in response) return response.ok;
    throw new Refusal(engineFailure(String(response?.error)));
  }

  /**
   * Start a session (create, open or restore) owned by `owner`. First the
   * handles of owners the runtime has collected, and handles unused for
   * IDLE_MS, are closed, so a long-lived isolate does not keep every
   * workbook it served. An owner whose handle was closed reopens (`owns`).
   */
  start(owner: object, request: unknown, file?: Uint8Array): { handle: string; base: unknown } {
    this.sweep();
    const started = this.call(request, file);
    this.handles.set(started.handle, { owner: new WeakRef(owner), used: Date.now() });
    return started;
  }

  /** Whether `handle` is open and owned by `owner`; marks it used. */
  owns(owner: object, handle: string): boolean {
    const entry = this.handles.get(handle);
    if (this.lost || entry?.owner.deref() !== owner) return false;
    entry.used = Date.now();
    return true;
  }

  /** Close one handle; nothing to free once the instance is lost or the handle is closed. */
  close(handle: string) {
    if (!this.handles.delete(handle) || this.lost) return;
    try {
      this.call({ op: "close", handle });
    } catch {
      // A trap here has marked the instance lost.
    }
  }

  private sweep() {
    const idle = Date.now() - IDLE_MS;
    for (const [handle, { owner, used }] of this.handles) {
      if (owner.deref() === undefined || used < idle) this.close(handle);
    }
  }
}

const PUBLIC_ENGINE_CODES = new Set<string>([
  "InvalidXlsx",
  "InvalidCsv",
  "ExportFailed",
  "MissingSheet",
  "InvalidReference",
  "MissingName",
  "AmbiguousName",
  "NonRangeName",
  "NotSingleCell",
  "InvalidEdit",
  "BatchLimitExceeded",
  "ReadLimitExceeded",
  "CellTooLong",
  "DeltaTooLarge",
  "FormulaNestingExceeded",
  "FormatAreaExceeded",
]);

function refusedFailure(p: { refused: string; reason?: string; message?: string }): Failure {
  if (p.refused === "InvalidStructure")
    return fail("InvalidStructure", "invalid structure: " + p.reason, { reason: p.reason });
  if (p.refused === "InvalidCsv" && p.reason)
    return fail("InvalidCsv", "invalid CSV: " + p.reason, { reason: p.reason });
  if (p.refused === "InvalidEdit" && p.message) return fail("InvalidEdit", "invalid edit: " + p.message);
  return engineFailure(p.refused);
}

function engineFailure(code: string): Failure {
  if (code === "InvalidTimeZone") return fail("InvalidRequest", "invalid input: timeZone");
  if (code === "ImportTooLarge") return tooLarge("ImportTooLarge", "maxImportExpandedBytes");
  if (PUBLIC_ENGINE_CODES.has(code)) return fail(code as Code);
  return unavailable("unexpected engine refusal " + code.slice(0, 64));
}

type Counts = { cells: number; formulaCells: number; sheets: number };

function tooLarge(code: "ImportTooLarge" | "WorkbookTooLarge", limit: keyof typeof LIMITS): Failure {
  return fail(code, undefined, { limit, max: LIMITS[limit] });
}

/** M12 §7: the first limit a write passes, growing a count past it; undefined within. */
function overLimit(before: Counts | undefined, after: Counts): Failure | undefined {
  for (const [limit, field] of [
    ["maxSheets", "sheets"],
    ["maxFormulaCells", "formulaCells"],
    ["maxCells", "cells"],
  ] as const) {
    if (after[field] > LIMITS[limit] && after[field] > (before?.[field] ?? 0))
      return tooLarge("WorkbookTooLarge", limit);
  }
  return undefined;
}

let engine: Engine | undefined;
function liveEngine(): Engine {
  if (!engine || engine.lost) engine = new Engine();
  return engine;
}
const WORKBOOK = /^wb_[0-9a-f]{32}$/;

function utf8Length(text: string): number {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x80) bytes += unit < 0x800 || (unit >= 0xd800 && unit < 0xe000) ? 1 : 2;
  }
  return bytes;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return (
    required.every((k) => Object.hasOwn(value, k)) && keys.every((k) => required.includes(k) || optional.includes(k))
  );
}

type Host = {
  load?: { clock_ms: string; seed: string };
  edit?: { clock_ms: string; seed: string };
  m7_trace?: boolean;
  migrate?: string[];
};

function parseHost(text: unknown): Host {
  if (text === undefined) return {};
  if (typeof text !== "string") throw new Error("HOST must be a text binding");
  return JSON.parse(text) as Host;
}

// ---------------------------------------------------------------------------
// Validation (no storage)

export function pin(ctx: Context): Pin {
  return { organization: ctx.organization, canvas: ctx.canvas, artifact: ctx.workbook };
}
export function checkContext(ctx: unknown): Failure | undefined {
  if (
    !isPlain(ctx) ||
    !exactKeys(ctx, ["version", "issuedAt", "organization", "canvas", "workbook", "actor", "role"]) ||
    typeof ctx.workbook !== "string" ||
    !WORKBOOK.test(ctx.workbook) ||
    !isPlain(ctx.actor)
  )
    return fail("InvalidContext", "invalid caller context", { reason: "shape" });
  const { workbook, ...fields } = ctx;
  return validate({ ...fields, artifact: workbook } as CallerContext, Date.now()) as Failure | undefined;
}
export function checkInput(method: Method, input: unknown): Failure | undefined {
  const bad = (what: string) => fail("InvalidRequest", "invalid input: " + what);
  if (!isPlain(input)) return bad("expected a plain object");
  if (method !== "open") {
    let size: number;
    try {
      size = utf8Length(JSON.stringify(method === "importCsv" ? { ...input, bytes: null } : input) ?? "");
    } catch {
      return bad("not serializable");
    }
    if (size > LIMITS.maxRequestBytes) return fail("RequestTooLarge");
  }
  const optional = (key: string) => input[key] === undefined;
  const isBytes = (v: unknown) => v instanceof Uint8Array && Object.getPrototypeOf(v) === Uint8Array.prototype;
  const isRid = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 1;
  const badLimit = () =>
    !optional("diffLimit") &&
    !(
      Number.isInteger(input.diffLimit) &&
      (input.diffLimit as number) >= 0 &&
      (input.diffLimit as number) <= LIMITS.maxChangeCells
    );
  const tooBig = () =>
    (input.bytes as Uint8Array).length > LIMITS.maxImportBytes
      ? tooLarge("ImportTooLarge", "maxImportBytes")
      : undefined;
  switch (method) {
    case "destroy":
    case "head":
    case "verifyIntegrity":
    case "stats":
      return exactKeys(input, []) ? undefined : bad("unexpected field");
    case "create":
      if (!exactKeys(input, [], ["timeZone"])) return bad("unexpected field");
      return optional("timeZone") || typeof input.timeZone === "string" ? undefined : bad("timeZone");
    case "digest":
      return exactKeys(input, ["at"]) && isDecimal(input.at) ? undefined : bad("at");
    case "inspect":
    case "export":
      if (!exactKeys(input, [], method === "inspect" ? ["at", "settings"] : ["at"])) return bad("unexpected field");
      if (!optional("settings") && typeof input.settings !== "boolean") return bad("settings");
      return optional("at") || isDecimal(input.at) ? undefined : bad("at");
    case "fork":
      if (!exactKeys(input, ["requestId", "target"], ["at"])) return bad("expected requestId and target");
      if (!isRid(input.requestId)) return bad("requestId");
      return optional("at") || isDecimal(input.at) ? undefined : bad("at");
    case "importCsv":
      if (!exactKeys(input, ["requestId", "ref", "bytes"], ["baseTx", "diffLimit"]))
        return bad("expected requestId, ref and bytes");
      if (!isRid(input.requestId)) return bad("requestId");
      if (typeof input.ref !== "string") return bad("ref");
      if (!isBytes(input.bytes)) return bad("bytes");
      if (!optional("baseTx") && !isDecimal(input.baseTx)) return bad("baseTx");
      if (badLimit()) return bad("diffLimit");
      return tooBig();
    case "changesSince":
      return exactKeys(input, ["tx"]) && isDecimal(input.tx) ? undefined : bad("tx");
    case "describe":
      if (!exactKeys(input, [], ["budget"])) return bad("unexpected field");
      return optional("budget") ||
        (Number.isInteger(input.budget) &&
          (input.budget as number) >= 1 &&
          (input.budget as number) <= LIMITS.maxDescribeBudget)
        ? undefined
        : bad("budget");
    case "traceCell":
      return exactKeys(input, ["ref"]) && typeof input.ref === "string" ? undefined : bad("ref");
    case "revertTo":
      if (!exactKeys(input, ["requestId", "tx"], ["baseTx", "diffLimit"])) return bad("expected requestId and tx");
      if (badLimit()) return bad("diffLimit");
      if (!Number.isSafeInteger(input.requestId) || (input.requestId as number) < 1) return bad("requestId");
      if (!isDecimal(input.tx)) return bad("tx");
      return optional("baseTx") || isDecimal(input.baseTx) ? undefined : bad("baseTx");
    case "open":
      if (!exactKeys(input, ["format", "bytes"], ["timeZone"])) return bad("expected format and bytes");
      if (input.format !== "xlsx" && input.format !== "csv") return bad("format");
      if (!isBytes(input.bytes)) return bad("bytes");
      if (!optional("timeZone") && typeof input.timeZone !== "string") return bad("timeZone");
      return tooBig();
    case "resolve":
      return exactKeys(input, ["ref"]) && typeof input.ref === "string" ? undefined : bad("ref");
    case "read":
    case "lastEdited": {
      const extra = method === "read" ? ["limit", "formulas", "display", "formats", "spills", "at"] : ["limit"];
      if (!exactKeys(input, ["ref"], extra) || typeof input.ref !== "string") return bad("ref");
      if (
        !optional("limit") &&
        !(
          Number.isInteger(input.limit) &&
          (input.limit as number) >= 1 &&
          (input.limit as number) <= LIMITS.maxReadCells
        )
      )
        return bad("limit");
      for (const flag of ["formulas", "display", "formats", "spills"]) {
        if (method === "read" && !optional(flag) && typeof input[flag] !== "boolean") return bad(flag);
      }
      if (method === "read" && !optional("at") && !isDecimal(input.at)) return bad("at");
      return undefined;
    }
    case "apply": {
      if (!exactKeys(input, ["requestId", "edits"], ["baseTx", "diffLimit"]))
        return bad("expected requestId and edits");
      if (!optional("baseTx") && !isDecimal(input.baseTx)) return bad("baseTx");
      if (badLimit()) return bad("diffLimit");
      if (!Number.isSafeInteger(input.requestId) || (input.requestId as number) < 1) return bad("requestId");
      if (!Array.isArray(input.edits) || Object.getPrototypeOf(input.edits) !== Array.prototype) return bad("edits");
      for (let i = 0; i < input.edits.length; i++) {
        if (!(i in input.edits)) return bad("edits");
        const edit = input.edits[i];
        if (!checkEntry(edit)) return bad("edit");
      }
      if (input.edits.length > LIMITS.maxEdits) return fail("BatchLimitExceeded");
      return undefined;
    }
  }
}

function isDecimal(value: unknown): boolean {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,15})$/.test(value) && Number.isSafeInteger(Number(value));
}

const isStr = (v: unknown) => typeof v === "string";
const isIndex = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;

function checkEntry(e: unknown): boolean {
  if (!isPlain(e)) return false;
  if (!Object.hasOwn(e, "op")) return exactKeys(e, ["ref", "input"]) && isStr(e.ref) && isStr(e.input);
  switch (e.op) {
    case "setFormat":
      return (
        exactKeys(e, ["op", "ref", "format"]) &&
        isStr(e.ref) &&
        isStr(e.format) &&
        [...(e.format as string)].length >= 1 &&
        [...(e.format as string)].length <= 255
      );
    case "insertRows":
    case "deleteRows":
    case "insertColumns":
    case "deleteColumns":
      return exactKeys(e, ["op", "ref"]) && isStr(e.ref);
    case "addSheet":
      return (
        exactKeys(e, ["op", "name"], ["index", "id"]) &&
        isStr(e.name) &&
        (e.index === undefined || isIndex(e.index)) &&
        (e.id === undefined || (Number.isInteger(e.id) && (e.id as number) >= 1 && (e.id as number) <= 65535))
      );
    case "renameSheet":
      return exactKeys(e, ["op", "sheet", "name"]) && isStr(e.sheet) && isStr(e.name);
    case "deleteSheet":
      return exactKeys(e, ["op", "sheet"]) && isStr(e.sheet);
    case "moveSheet":
      return exactKeys(e, ["op", "sheet", "index"]) && isStr(e.sheet) && isIndex(e.index);
    case "defineName":
      return (
        exactKeys(e, ["op", "name", "scope", "definition"]) &&
        isStr(e.name) &&
        (e.scope === null || isStr(e.scope)) &&
        isStr(e.definition)
      );
    case "deleteName":
      return exactKeys(e, ["op", "name", "scope"]) && isStr(e.name) && (e.scope === null || isStr(e.scope));
    case "setTimeZone":
      return exactKeys(e, ["op", "timeZone"]) && isStr(e.timeZone);
  }
  return false;
}

type Entry = Record<string, unknown>;

/** The entry with its keys in a fixed order (receipts compare the text). */
function normalize(e: Entry): Entry {
  if (!Object.hasOwn(e, "op")) return { ref: e.ref, input: e.input };
  const order = ["op", "ref", "input", "format", "sheet", "name", "index", "id", "scope", "definition", "timeZone"];
  const out: Entry = {};
  for (const k of order) if (e[k] !== undefined) out[k] = e[k];
  return out;
}

/** The field count of each record of a CSV, scanned as the engine parses it (M12 §6.1 conflicts). */
function csvExtent(bytes: Uint8Array): { rows: number; cols: number; has(r: number, c: number): boolean } {
  const lengths: number[] = [];
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let fields = 1;
  let quoted = false;
  let open = i < bytes.length;
  for (; i < bytes.length; i++) {
    const b = bytes[i];
    if (quoted) {
      if (b === 0x22) {
        if (bytes[i + 1] === 0x22) i++;
        else quoted = false;
      }
    } else if (b === 0x22) {
      quoted = true;
    } else if (b === 0x2c) {
      fields++;
    } else if (b === 0x0a || b === 0x0d) {
      if (b === 0x0d && bytes[i + 1] === 0x0a) i++;
      lengths.push(fields);
      fields = 1;
      open = i + 1 < bytes.length;
    }
  }
  if (open) lengths.push(fields);
  const cols = lengths.reduce((m, n) => Math.max(m, n), 0);
  return { rows: lengths.length, cols, has: (r, c) => r < lengths.length && c < lengths[r] };
}

function columnName(col: number): string {
  let name = "";
  for (let c = col; c > 0; c = Math.floor((c - 1) / 26)) name = String.fromCharCode(65 + ((c - 1) % 26)) + name;
  return name;
}
type Session = { engine: Engine; handle: string };

export class SheetBackend implements StatefulBackendAdapter<Session> {
  readonly version = RELEASE;
  private readonly sql: Sql;
  private readonly journal: Journal<Session>;
  readonly life: Lifecycle<Session>;
  private readonly config: Host;
  private session?: Session;
  private head = 0;
  private snapshotTx = 0;
  private mismatch?: Failure;
  private stamp = { clock_ms: "0", seed: "0" };
  private randomSeed: () => string;
  private now: () => number;
  constructor(storage: StorageAdapter, randomSeed: () => string, now: () => number, host?: unknown) {
    this.randomSeed = randomSeed;
    this.now = now;
    this.config = parseHost(host);
    this.sql = storage.sql;
    this.journal = new Journal<Session>(storage, this);
    this.life = new Lifecycle(this.journal, () => this.drop());
  }
  private host() {
    return this.config;
  }
  restore(base: unknown, file: Uint8Array | undefined, checkpoint: string | undefined, lazy: boolean) {
    const engine = liveEngine();
    const request = { op: "restore", base, deltas: [], ...(checkpoint === undefined ? {} : { checkpoint, lazy }) };
    return { engine, handle: engine.start(this, request, file).handle };
  }
  replay({ engine, handle }: Session, delta: string, lazy: boolean, file?: Uint8Array) {
    if (file) engine.call({ op: "replay", handle, lazy, delta: JSON.parse(delta) }, file);
    else
      engine.callText(
        '{"op":"replay","handle":' + JSON.stringify(handle) + (lazy ? ',"lazy":true' : "") + ',"delta":' + delta + "}",
      );
  }
  digest({ engine, handle }: Session): string {
    return engine.call({ op: "digest", handle });
  }
  checkpoint({ engine, handle }: Session) {
    return utf8.encode(engine.call({ op: "checkpoint", handle, ...this.stamp }));
  }
  close({ engine, handle }: Session) {
    engine.close(handle);
  }
  async call(method: Method, ctx: Context, input: Input) {
    return this.life.run(pin(ctx), method, () => this.serve(method, ctx, input));
  }
  async fork(ctx: Context, input: Input, source: () => Promise<Outcome>) {
    return this.life.fork(
      pin(input.source as Context),
      pin(ctx),
      input.requestId as number,
      input.at as string | undefined,
      source,
      (value, key) => {
        const { image, sourceTx } = value as { image: Uint8Array; sourceTx: string };
        return this.load(ctx, "fork", image, key, undefined, sourceTx);
      },
      "WorkbookExists",
    );
  }
  private trace(action: string, rid: number, tx: number) {
    if (this.host().m7_trace === true) console.log("M7 " + JSON.stringify({ action, state: { rid, tx } }));
  }

  private drop() {
    const session = this.session;
    this.session = undefined;
    session?.engine.close(session.handle);
  }
  private async serve(method: Method, ctx: Context, input: Input): Promise<Outcome> {
    const meta = this.journal.meta();
    if (method === "create" || method === "open") {
      const format = method === "create" ? "empty" : (input.format as string);
      const bytes = method === "create" ? new Uint8Array() : (input.bytes as Uint8Array);
      const tz = input.timeZone as string | undefined;
      const digest = (await sha256(bytes)) + (tz === undefined ? "" : ":" + tz);
      if (meta) {
        await this.ensureOpen();
        if (meta.format === format && meta.digest === digest) return { ok: true, value: JSON.parse(meta.value) };
        return fail("WorkbookExists");
      }
      return this.load(ctx, format, bytes, digest, tz);
    }
    if (!meta) return fail("WorkbookNotFound");
    // head, stats and digest answer from storage (M12 §3, §4).
    if (method === "head" || method === "stats" || method === "digest") {
      if (this.mismatch) return this.mismatch;
      const id = this.sql
        .exec<{ engine: string; tx: number; value_digest: string }>("SELECT engine, tx, value_digest FROM identity")
        .one();
      const tx = String(id.tx - 1);
      if (method === "head") return this.sized({ tx, digest: id.value_digest, engine: id.engine });
      if (method === "stats") {
        const counts = this.storedCounts() ?? this.facts(await this.ensureOpen());
        const clock = this.sql
          .exec<{ clock_ms: string }>("SELECT clock_ms FROM journal WHERE seq = ?", id.tx)
          .one().clock_ms;
        return this.sized({
          tx,
          cells: counts.cells,
          formulaCells: counts.formulaCells,
          sheets: counts.sheets,
          bytes: this.sql.databaseSize,
          lastWriteMs: clock,
        });
      }
      const at = Number(input.at);
      if (at > id.tx - 1) return fail("InvalidRequest", "at is past the head");
      let digest =
        at === id.tx - 1
          ? id.value_digest
          : this.journal.has("digests")
            ? this.sql
                .exec<{ value_digest: string }>("SELECT value_digest FROM digests WHERE seq = ?", at + 1)
                .toArray()[0]?.value_digest
            : undefined;
      if (digest === undefined) {
        // A transaction committed before M12 recorded digests: replayed.
        const session = await this.ensureOpen();
        const past = await this.pastHandle(at);
        try {
          digest = session.engine.call({ op: "digest", handle: past }) as string;
        } finally {
          session.engine.close(past);
        }
      }
      return this.sized({ tx, at: input.at, digest });
    }
    const session = await this.ensureOpen();
    const tx = String(this.head - 1);
    if (input.at !== undefined && (method === "read" || method === "inspect" || method === "export")) {
      const at = Number(input.at);
      if (at > this.head - 1) return fail("InvalidRequest", "at is past the head");
      if (at < this.head - 1) {
        const past = await this.pastHandle(at);
        try {
          return await this.serveRead(method, { engine: session.engine, handle: past }, tx, input);
        } finally {
          session.engine.close(past);
        }
      }
    }
    switch (method) {
      case "inspect":
      case "read":
      case "export":
        return this.serveRead(method, session, tx, input);
      case "changesSince":
        return this.journal.changesSince(Number(input.tx), this.head - 1) as Outcome;
      case "describe": {
        const budget = (input.budget as number | undefined) ?? 4000;
        const p = session.engine.call({ op: "describe", handle: session.handle, budget });
        if (p.refused) {
          const d = p.details ?? {};
          return fail("BudgetUnverified", undefined, { budget, upperBoundBytes: d.upper_bound_bytes ?? d.required });
        }
        return this.sized({ tx, catalogue: JSON.parse(p.catalogue) });
      }
      case "traceCell": {
        const p = session.engine.call({ op: "trace", handle: session.handle, ref: input.ref });
        if (p.refused) return fail("InvalidRequest", String(p.message ?? "the lineage is not exact"));
        return this.sized({ tx, proof: p.proof });
      }
      case "verifyIntegrity": {
        const p = session.engine.call({ op: "integrity", handle: session.handle });
        return this.sized({ tx, flags: p.flags });
      }
      case "revertTo":
        return this.revertTo(session, ctx, input);
      case "importCsv":
        return this.importCsv(session, ctx, input);
      case "forkSource" as Method: {
        const at = input.at === undefined ? this.head - 1 : Number(input.at);
        if (at > this.head - 1) return fail("InvalidRequest", "at is past the head");
        const handle = at < this.head - 1 ? await this.pastHandle(at) : session.handle;
        try {
          const image = session.engine.call({ op: "checkpoint", handle, clock_ms: "0", seed: "0" }) as string;
          return { ok: true, value: { image: utf8.encode(image), sourceTx: String(at) } };
        } finally {
          if (handle !== session.handle) session.engine.close(handle);
        }
      }
    }
    switch (method) {
      case "resolve": {
        const p = session.engine.call({ op: "resolve", handle: session.handle, ref: input.ref });
        return this.sized({
          sheet_id: p.sheet_id,
          top: p.top,
          left: p.left,
          bottom: p.bottom,
          right: p.right,
          canonical: p.canonical,
        });
      }
      case "lastEdited":
        return this.lastEdited(session, tx, input);
      case "apply":
        return this.apply(session, ctx, input);
    }
    return fail("InvalidRequest");
  }

  private async serveRead(method: Method, session: Session, tx: string, input: Input): Promise<Outcome> {
    switch (method) {
      case "inspect": {
        const payload = session.engine.call({ op: "inspect", handle: session.handle });
        const value: Record<string, unknown> = { tx, sheets: payload.sheets, names: payload.names };
        if (input.settings === true) value.settings = { timeZone: this.facts(session).timeZone };
        return this.sized(value);
      }
      case "read": {
        const flags = {
          formulas: input.formulas === true,
          display: input.display === true,
          formats: input.formats === true,
          spills: input.spills === true,
        };
        const p = session.engine.call({
          op: "read",
          handle: session.handle,
          ref: input.ref,
          limit: input.limit ?? LIMITS.maxReadCells,
          ...flags,
        });
        const value: Record<string, unknown> = { tx, rows: p.rows, cols: p.cols, values: p.values };
        if (flags.formulas) value.formulas = p.formulas;
        if (flags.display) value.display = p.display;
        if (flags.formats) value.formats = p.formats;
        if (flags.spills) value.spills = p.spills;
        return this.sized(value);
      }
      default: {
        const bytes = session.engine.raw({ op: "export", handle: session.handle });
        if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
          const response = JSON.parse(decoder.decode(bytes));
          return engineFailure(String(response?.error));
        }
        const size = utf8Length(JSON.stringify({ tx, bytes: "" })) - 2 + bytes.length;
        if (size > LIMITS.maxResultBytes) return fail("ResultTooLarge");
        return { ok: true, value: { tx, bytes } };
      }
    }
  }

  private async pastHandle(tx: number): Promise<string> {
    return (await this.journal.restore(tx + 1, false)).session.handle;
  }
  private storedCounts(): Counts | undefined {
    if (!this.journal.has("counts")) return undefined;
    return this.sql.exec<Counts>("SELECT cells, formulas AS formulaCells, sheets FROM counts").toArray()[0];
  }

  private facts(session: Session): Counts & { timeZone: string } {
    return session.engine.call({ op: "facts", handle: session.handle });
  }

  private writeCounts(counts: Counts) {
    this.sql.exec("DELETE FROM counts");
    this.sql.exec(
      "INSERT INTO counts(cells, formulas, sheets) VALUES (?, ?, ?)",
      counts.cells,
      counts.formulaCells,
      counts.sheets,
    );
  }

  /** The sheet catalog of the head, by ID. */
  private tabNames(session: Session): Map<number, string> {
    const p = session.engine.call({ op: "inspect", handle: session.handle });
    return new Map((p.sheets as [number, string][]).map(([id, name]) => [id, name]));
  }

  /** M11 §5: Conflict when a transaction after `base` touched structure, or a cell this write targets. */
  private conflict(
    session: Session,
    base: number,
    entries: Entry[],
    csv?: { ref: string; extent: ReturnType<typeof csvExtent> },
  ): Failure | undefined {
    if (base >= this.head - 1) return undefined;
    const after = base + 1;
    const structuralWrite = entries.some((e) => e.op !== undefined && e.op !== "setFormat");
    const structural =
      this.journal.has("structs") &&
      this.sql.exec("SELECT 1 FROM structs WHERE seq > ? LIMIT 1", after).toArray().length > 0;
    const found = new Map<string, [number, number, number]>();
    const targets: Entry[] = csv ? [{ ref: csv.ref }] : structuralWrite ? [] : entries;
    for (const e of targets) {
      let r: { sheet_id: number; top: number; left: number; bottom: number; right: number };
      try {
        r = session.engine.call({ op: "resolve", handle: session.handle, ref: e.ref });
      } catch (error) {
        if (error instanceof Refusal) continue;
        throw error;
      }
      const bottom = csv ? r.top + csv.extent.rows - 1 : r.bottom;
      const right = csv ? r.left + csv.extent.cols - 1 : r.right;
      for (const c of this.sql.exec<{ sheet_id: number; row: number; col: number }>(
        "SELECT sheet_id, row, col FROM cells WHERE sheet_id = ? AND row BETWEEN ? AND ? AND col BETWEEN ? AND ? AND seq > ?",
        r.sheet_id,
        r.top,
        bottom,
        r.left,
        right,
        after,
      )) {
        if (csv && !csv.extent.has(c.row - r.top, c.col - r.left)) continue;
        found.set(c.sheet_id + ":" + c.row + ":" + c.col, [c.sheet_id, c.row, c.col]);
      }
    }
    if (!structural && !structuralWrite && found.size === 0) return undefined;
    const names = this.tabNames(session);
    const cells = [...found.values()]
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
      .slice(0, LIMITS.maxConflictCells)
      .map(([s, r, c]) => "'" + (names.get(s) ?? "").replace(/'/g, "''") + "'!$" + columnName(c) + "$" + r);
    return fail("Conflict", "the workbook changed since baseTx", { headTx: String(this.head - 1), cells, structural });
  }

  private async revertTo(session: Session, ctx: Context, input: Input): Promise<Outcome> {
    const rid = input.requestId as number;
    const keyed: Record<string, unknown> = { revertTo: input.tx, baseTx: input.baseTx ?? null };
    if (input.diffLimit !== undefined) keyed.diffLimit = input.diffLimit;
    const editsText = JSON.stringify(keyed);
    const stored = this.journal.receipt(rid);
    if (stored) {
      if (stored.edits !== editsText) return fail("RequestMismatch");
      return { ok: true, value: JSON.parse(stored.result) };
    }
    const target = Number(input.tx);
    if (target > this.head - 1) return fail("InvalidRequest", "tx is past the head");
    if (input.baseTx !== undefined && Number(input.baseTx) > this.head - 1)
      return fail("InvalidRequest", "baseTx is past the head");
    const past = await this.pastHandle(target);
    let entries: Entry[];
    try {
      entries = session.engine.call({ op: "transition", handle: session.handle, target: past });
    } finally {
      session.engine.close(past);
    }
    if (input.baseTx !== undefined) {
      const refused = this.conflict(session, Number(input.baseTx), entries);
      if (refused) return refused;
    }
    return this.commit(
      session,
      ctx,
      rid,
      editsText,
      { op: "apply2", entries, unbounded: true },
      input.diffLimit as number | undefined,
    );
  }

  /** M12 §6.1: a CSV written from its anchor as one transaction, in apply's key space. */
  private async importCsv(session: Session, ctx: Context, input: Input): Promise<Outcome> {
    const rid = input.requestId as number;
    const bytes = input.bytes as Uint8Array;
    const editsText = JSON.stringify({
      importCsv: input.ref,
      sha256: await sha256(bytes),
      baseTx: input.baseTx ?? null,
      diffLimit: input.diffLimit ?? null,
    });
    const stored = this.journal.receipt(rid);
    if (stored) {
      if (stored.edits !== editsText) return fail("RequestMismatch");
      return { ok: true, value: JSON.parse(stored.result) };
    }
    if (input.baseTx !== undefined) {
      const base = Number(input.baseTx);
      if (base > this.head - 1) return fail("InvalidRequest", "baseTx is past the head");
      const refused = this.conflict(session, base, [], { ref: input.ref as string, extent: csvExtent(bytes) });
      if (refused) return refused;
    }
    return this.commit(
      session,
      ctx,
      rid,
      editsText,
      { op: "import", ref: input.ref },
      (input.diffLimit as number | undefined) ?? LIMITS.maxChangeCells,
      bytes,
    );
  }

  private sized(value: unknown): Outcome {
    if (utf8Length(JSON.stringify(value)) > LIMITS.maxResultBytes) return fail("ResultTooLarge");
    return { ok: true, value };
  }

  private lastEdited(session: Session, tx: string, input: Input): Outcome {
    const where = session.engine.call({ op: "resolve", handle: session.handle, ref: input.ref });
    const shape = session.engine.call({
      op: "read",
      handle: session.handle,
      ref: input.ref,
      limit: input.limit ?? LIMITS.maxReadCells,
      formulas: false,
    });
    const rows: number = shape.rows;
    const cols: number = shape.cols;
    const cells: unknown[][] = Array.from({ length: rows }, () => new Array(cols).fill(null));
    if (rows > 0 && cols > 0) {
      const found = this.sql
        .exec<{
          row: number;
          col: number;
          seq: number;
          clock_ms: string;
          actor: string;
        }>("SELECT c.row AS row, c.col AS col, c.seq AS seq, j.clock_ms AS clock_ms, j.actor AS actor FROM cells c JOIN journal j ON j.seq = c.seq WHERE c.sheet_id = ? AND c.row BETWEEN ? AND ? AND c.col BETWEEN ? AND ?", where.sheet_id, where.top, where.top + rows - 1, where.left, where.left + cols - 1)
        .toArray();
      for (const cell of found) {
        cells[cell.row - where.top][cell.col - where.left] = {
          tx: String(cell.seq - 1),
          clock_ms: cell.clock_ms,
          actor: JSON.parse(cell.actor),
        };
      }
    }
    return this.sized({ tx, rows, cols, cells });
  }

  // -- loading and replay ---------------------------------------------------

  private async load(
    ctx: Context,
    format: string,
    bytes: Uint8Array,
    digest: string,
    tz?: string,
    sourceTx?: string,
  ): Promise<Outcome> {
    const host = this.host();
    const clock = host.load?.clock_ms ?? String(this.now());
    const entropy = host.load?.seed ?? this.randomSeed();
    const engine = liveEngine();
    const op = format === "empty" ? "create" : format === "fork" ? "fork" : "open";
    const request: Record<string, unknown> = { op, clock_ms: clock, seed: entropy };
    if (format === "csv") request.format = "csv";
    if (format === "xlsx") request.maxExpanded = LIMITS.maxImportExpandedBytes;
    if (tz !== undefined) request.tz = tz;
    const started = engine.start(this, request, format === "empty" ? undefined : bytes);
    const session = { engine, handle: started.handle };
    const counts = this.facts(session);
    const over = overLimit(undefined, counts);
    if (over) {
      engine.close(started.handle);
      return over;
    }
    this.drop();
    this.session = session;
    this.trace("LoadApply", 0, 1);
    const value = sourceTx === undefined ? { tx: "0", engine: RELEASE } : { tx: "0", engine: RELEASE, sourceTx };
    try {
      await this.commitLoad(ctx, session, format, bytes, digest, clock, started.base, JSON.stringify(value), counts);
    } catch (error) {
      this.drop();
      throw error;
    }
    this.head = 1;
    this.snapshotTx = 0;
    this.trace("LoadAppend", 0, 1);
    return { ok: true, value };
  }

  private async commitLoad(
    ctx: Context,
    session: Session,
    format: string,
    bytes: Uint8Array,
    digest: string,
    clock: string,
    base: unknown,
    value: string,
    counts: Counts,
  ) {
    const { engine } = session;
    const cells: [number, number, number][] = engine.call({ op: "cells", handle: session.handle });
    const valueDigest: string = engine.call({ op: "digest", handle: session.handle });

    await this.journal.load(pin(ctx), format, digest, value, {
      actor: ctx.actor,
      clock,
      delta: JSON.stringify(base),
      digest: valueDigest,
      file: format === "empty" ? undefined : bytes,
      index: () => {
        this.createTables();
        for (const [s, r, c] of cells)
          this.sql.exec("INSERT INTO cells(sheet_id, row, col, seq) VALUES (?, ?, ?, 1)", s, r, c);
        this.writeCounts(counts);
      },
    });
  }
  private createTables() {
    for (const statement of [
      "CREATE TABLE IF NOT EXISTS cells(sheet_id INTEGER NOT NULL, row INTEGER NOT NULL, col INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (sheet_id, row, col)) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS structs(seq INTEGER PRIMARY KEY)",
      "CREATE TABLE IF NOT EXISTS counts(cells INTEGER NOT NULL, formulas INTEGER NOT NULL, sheets INTEGER NOT NULL)",
    ])
      this.sql.exec(statement);
  }

  private async ensureOpen(): Promise<Session> {
    if (this.mismatch) throw new Refusal(this.mismatch);
    if (this.session && this.session.engine.owns(this, this.session.handle)) return this.session;
    this.session = undefined;

    try {
      const { session, head, snapshotTx } = await this.journal.recover(!!this.host().migrate?.includes("engine"), true);
      this.head = head;
      this.snapshotTx = snapshotTx;
      this.session = session;
      this.trace("Restart", 0, head);
      return session;
    } catch (error) {
      if (error instanceof Refusal && error.failure.code === "EngineMismatch") this.mismatch = error.failure as Failure;
      throw error;
    }
  }
  private async apply(session: Session, ctx: Context, input: Input): Promise<Outcome> {
    const rid = input.requestId as number;
    const entries = (input.edits as Entry[]).map(normalize);
    const cellOnly = entries.every((e) => e.op === undefined);
    const keyed: Record<string, unknown> = { edits: entries, baseTx: input.baseTx ?? null };
    if (input.diffLimit !== undefined) keyed.diffLimit = input.diffLimit;
    const editsText =
      cellOnly && input.baseTx === undefined && input.diffLimit === undefined
        ? JSON.stringify(entries)
        : JSON.stringify(keyed);
    const stored = this.journal.receipt(rid);
    if (stored) {
      if (stored.edits !== editsText) return fail("RequestMismatch");
      this.trace("Reuse", rid, stored.tx);
      this.trace("Ack", rid, stored.tx);
      return { ok: true, value: JSON.parse(stored.result) };
    }
    if (input.baseTx !== undefined) {
      const base = Number(input.baseTx);
      if (base > this.head - 1) return fail("InvalidRequest", "baseTx is past the head");
      const refused = this.conflict(session, base, entries);
      if (refused) return refused;
    }
    return this.commit(
      session,
      ctx,
      rid,
      editsText,
      { op: "apply2", entries, unbounded: false },
      input.diffLimit as number | undefined,
    );
  }

  /**
   * One write (apply2 or import) committed. Without `diffLimit` its value is
   * M11's (§4 size rule). With it (M12 §5), the value as M11 would answer
   * carries `counts` and is cut to the limit; either way the change set
   * stored for changesSince is the one without the limit.
   */
  private async commit(
    session: Session,
    ctx: Context,
    rid: number,
    editsText: string,
    write: Record<string, unknown>,
    diffLimit: number | undefined,
    file?: Uint8Array,
  ): Promise<Outcome> {
    const host = this.host();
    const clock = host.edit?.clock_ms ?? String(this.now());
    const entropy = host.edit?.seed ?? this.randomSeed();
    const before = this.storedCounts() ?? this.facts(session);
    const request = {
      ...write,
      handle: session.handle,
      clock_ms: clock,
      seed: entropy,
      ...(diffLimit === undefined ? {} : { diffLimit }),
    };
    const raw = session.engine.raw(request, file);
    const text = decoder.decode(raw);
    const response = JSON.parse(text);
    if (!response || !("ok" in response)) return engineFailure(String(response?.error));
    const p = response.ok;
    if (p.poisoned) this.drop();
    if (p.refused) return refusedFailure(p);
    // The engine has applied the edits: until the commit is durable, any failure discards the session.
    try {
      const over = overLimit(before, p.after);
      if (over) {
        this.drop();
        return over;
      }
      const seq = this.head + 1;
      const tx = String(seq - 1);
      if (p.delta.tx_id !== tx) throw new Error("the engine's head is not the journal's");
      const cut = (changes: Record<string, unknown>) => ({ ...changes, cells: null, truncated: true });
      // M11 §4 on the value as it is without diffLimit (its diff counted, not built, when cut).
      const size = (changes: unknown, previous: unknown) =>
        utf8Length(JSON.stringify({ tx, diff: null, previous, changes })) - 4 + (p.diffBytes as number);
      let { changes, previous } = p;
      if (size(changes, previous) > LIMITS.maxResultBytes && changes.cells !== null) changes = cut(changes);
      if (size(changes, previous) > LIMITS.maxResultBytes) previous = null;
      let value: Record<string, unknown> = { tx, diff: p.diff, previous, changes };
      if (diffLimit === undefined) {
        if (size(changes, previous) > LIMITS.maxResultBytes) {
          this.drop();
          return fail("ResultTooLarge");
        }
      } else {
        const shown = changes.cells !== null && p.counts.cells > diffLimit ? cut(changes) : changes;
        value = { tx, diff: p.diff, previous, changes: shown, counts: p.counts };
        if (shown.truncated || p.diff === null) value.truncated = true;
      }
      const result = JSON.stringify(value);
      if (utf8Length(result) > LIMITS.maxResultBytes) {
        this.drop();
        return fail("ResultTooLarge");
      }
      this.trace("Apply", rid, seq);
      const delta = JSON.stringify(p.delta);
      const changesText = JSON.stringify(changes);
      const touched = p.touched as [number, number, number][];
      const structure = changes.structure as { op: string; sheet_id: number; at?: number; count?: number }[];
      const valueDigest: string = session.engine.call({ op: "digest", handle: session.handle });

      this.stamp = { clock_ms: clock, seed: entropy };
      const snapshot = seq - this.snapshotTx >= LIMITS.snapshotEvery ? this.checkpoint(session) : undefined;
      await this.journal.append({
        seq,
        rid,
        delta,
        actor: ctx.actor,
        clock,
        file,
        digest: valueDigest,
        fingerprint: editsText,
        result,
        changes: changesText,
        items: changes.cells === null ? -1 : changes.cells.length,
        snapshot,
        index: () => {
          this.createTables();
          for (const st of structure) this.shiftCells(st);
          for (const [s, r, c] of touched) {
            this.sql.exec(
              "INSERT INTO cells(sheet_id, row, col, seq) VALUES (?, ?, ?, ?) ON CONFLICT(sheet_id, row, col) DO UPDATE SET seq = excluded.seq",
              s,
              r,
              c,
              seq,
            );
          }
          if (p.structural) this.sql.exec("INSERT INTO structs(seq) VALUES (?)", seq);
          this.writeCounts(p.after);
        },
      });
      this.head = seq;
      this.trace("JournalAppend", rid, seq);
      if (snapshot) {
        this.snapshotTx = seq;
        this.trace("Snapshot", 0, seq);
      }
      this.trace("Ack", rid, seq);
      return { ok: true, value: JSON.parse(result) };
    } catch (error) {
      this.drop();
      throw error;
    }
  }

  /** Moves the provenance rows the way a structural change moved their cells. */
  private shiftCells(st: { op: string; sheet_id: number; at?: number; count?: number }) {
    const at = st.at ?? 0;
    const n = st.count ?? 0;
    const line = st.op.endsWith("Rows") ? "row" : "col";
    switch (st.op) {
      case "deleteSheet":
        this.sql.exec("DELETE FROM cells WHERE sheet_id = ?", st.sheet_id);
        return;
      case "insertRows":
      case "insertColumns":
        this.sql.exec(
          `UPDATE cells SET ${line} = -(${line} + ?) WHERE sheet_id = ? AND ${line} >= ?`,
          n,
          st.sheet_id,
          at,
        );
        break;
      case "deleteRows":
      case "deleteColumns":
        this.sql.exec(`DELETE FROM cells WHERE sheet_id = ? AND ${line} BETWEEN ? AND ?`, st.sheet_id, at, at + n - 1);
        this.sql.exec(
          `UPDATE cells SET ${line} = -(${line} - ?) WHERE sheet_id = ? AND ${line} >= ?`,
          n,
          st.sheet_id,
          at + n,
        );
        break;
      default:
        return;
    }
    this.sql.exec(`UPDATE cells SET ${line} = -${line} WHERE ${line} < 0`);
  }
}
