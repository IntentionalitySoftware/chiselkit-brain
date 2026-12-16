import { ERRORS, LIMITS } from "./contract.ts";
import type { ChangeSet, Counts, Entry, MutationDiff, Outcome } from "../build/contract.ts";

const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

type Code = keyof typeof ERRORS;
export type Failure = { ok: false; code: Code; message: string; details?: Record<string, unknown> };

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

type Written = {
  delta: { tx_id: string };
  diff: MutationDiff | null;
  diffBytes: number;
  changes: ChangeSet;
  previous: Entry[] | null;
  counts: Counts;
  touched: [number, number, number][];
  structural: boolean;
  after: { cells: number; formulaCells: number; sheets: number };
};

export class SheetWasm {
  private cause?: { error: unknown };
  protected onTrap?: () => void;
  /** The instance's exports, dropped once it is lost so its memory can be collected. */
  private api?: Api;

  constructor(wasmModule: WebAssembly.Module) {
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
      this.onTrap?.();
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

  parse<T>(bytes: Uint8Array): Outcome<T> {
    const response = JSON.parse(decoder.decode(bytes));
    if (!response || !("ok" in response)) return engineFailure(String(response?.error));
    return { ok: true, value: response.ok };
  }

  write(request: unknown, file?: Uint8Array, onPoison?: () => void): Outcome<Written> {
    const result = this.parse<Written | Refused>(this.raw(request, file));
    if (!result.ok) return result;
    const payload = result.value;
    if ("refused" in payload) {
      if (payload.poisoned) onPoison?.();
      return refusedFailure(payload);
    }
    return { ok: true, value: payload };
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

type Refused = { refused: string; reason?: string; message?: string; poisoned?: boolean };
function refusedFailure(p: Refused): Failure {
  if (p.refused === "InvalidStructure")
    return fail("InvalidStructure", "invalid structure: " + p.reason, { reason: p.reason });
  if (p.refused === "InvalidCsv" && p.reason)
    return fail("InvalidCsv", "invalid CSV: " + p.reason, { reason: p.reason });
  if (p.refused === "InvalidEdit" && p.message) return fail("InvalidEdit", "invalid edit: " + p.message);
  return engineFailure(p.refused);
}

export function engineFailure(code: string): Failure {
  if (code === "InvalidTimeZone") return fail("InvalidRequest", "invalid input: timeZone");
  if (code === "ImportTooLarge") return tooLarge("ImportTooLarge", "maxImportExpandedBytes");
  if (PUBLIC_ENGINE_CODES.has(code)) return fail(code as Code);
  return unavailable("unexpected engine refusal " + code.slice(0, 64));
}

export function tooLarge(code: "ImportTooLarge" | "WorkbookTooLarge", limit: keyof typeof LIMITS): Failure {
  return fail(code, undefined, { limit, max: LIMITS[limit] });
}
