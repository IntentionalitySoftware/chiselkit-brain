// The one source of dist/contract.json and dist/contract.ts (build.mjs) and
// of the Worker's limits, method table and error codes. Plain data only.

export const LIMITS = {
  maxRequestBytes: 1048576,
  maxEdits: 500,
  maxReadCells: 10000,
  maxCellText: 32767,
  maxDeltaBytes: 4194304,
  maxResultBytes: 10485760,
  maxFormulaNesting: 64,
  contextMaxAgeMs: 30000,
  contextMaxFutureMs: 5000,
  maxRequestId: 9007199254740991,
  maxStoredValueBytes: 8000000,
  snapshotEvery: 64,
  maxChangeCells: 10000,
  maxChangesSinceTx: 1000,
  maxFormatCells: 10000,
  maxDescribeBudget: 100000,
  maxConflictCells: 100,
  maxCells: 100000,
  maxFormulaCells: 25000,
  maxSheets: 50,
  maxImportBytes: 4194304,
  maxImportExpandedBytes: 33554432,
} as const;

export const ERRORS = {
  InvalidContext: [false, "bad context shape or version, stale or future issuedAt (details.reason)"],
  TenantMismatch: [false, "organization or canvas differs from the workbook's pin"],
  RoleForbidden: [false, "a viewer called a write method"],
  WorkbookNotFound: [false, "the workbook was never created"],
  Deleted: [false, "the workbook was destroyed (tombstone)"],
  WorkbookExists: [false, "the workbook was already created by a different request"],
  InvalidRequest: [false, "bad input shape, field or requestId"],
  RequestTooLarge: [false, "input over maxRequestBytes"],
  RequestMismatch: [false, "requestId reused with different edits"],
  InvalidXlsx: [false, "the XLSX file cannot be imported"],
  InvalidCsv: [false, "the CSV file cannot be imported"],
  ExportFailed: [false, "the workbook cannot be exported"],
  MissingSheet: [false, "unknown tab"],
  InvalidReference: [false, "malformed or out-of-bounds reference"],
  MissingName: [false, "absent name"],
  AmbiguousName: [false, "name defined in several scopes"],
  NonRangeName: [false, "computed or non-fixed name"],
  NotSingleCell: [false, "write target is not exactly one cell"],
  InvalidEdit: [false, "other engine validation failure"],
  BatchLimitExceeded: [false, "over maxEdits edits"],
  ReadLimitExceeded: [false, "area over limit"],
  CellTooLong: [false, "text over maxCellText characters"],
  DeltaTooLarge: [false, "delta over maxDeltaBytes"],
  FormulaNestingExceeded: [false, "formula nesting over maxFormulaNesting"],
  ResultTooLarge: [false, "value over maxResultBytes"],
  EngineMismatch: [true, "this engine cannot reproduce the recorded digest"],
  MigrationFailed: [true, "migration could not complete"],
  EngineUnavailable: [true, "trap, overload, unreachable object or unexpected exception"],
  InvalidStructure: [false, "a structural, tab, name or format entry cannot apply (details.reason)"],
  FormatAreaExceeded: [false, "setFormat over maxFormatCells"],
  Conflict: [false, "changed since baseTx"],
  ChangesUnavailable: [false, "reload instead"],
  BudgetUnverified: [false, "catalogue longer in bytes than the budget"],
  WorkbookTooLarge: [false, "the write would grow a count past a workbook limit (details.limit)"],
  ImportTooLarge: [false, "the file is over maxImportBytes or expands over maxImportExpandedBytes (details.limit)"],
} as const;

const BASE = ["InvalidContext", "TenantMismatch", "InvalidRequest", "EngineUnavailable"];
const COMMON = [...BASE, "Deleted", "EngineMismatch", "MigrationFailed"];
const REF = ["MissingSheet", "InvalidReference", "MissingName", "AmbiguousName", "NonRangeName"];

const ctx = (name: string) => ({ $ref: "#/$defs/" + name });
const str = { type: "string" };
const count = { type: "integer", minimum: 0 };
const decimal = { type: "string", pattern: "^(0|[1-9][0-9]*)$" };
const int = { type: "integer" };
const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const text = { type: "string", minLength: 1, maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f]*$" };

export const DEFS = {
  SheetContext: obj({
    version: { const: 1 },
    issuedAt: { type: "integer" },
    organization: text,
    canvas: text,
    workbook: { type: "string", pattern: "^wb_[0-9a-f]{32}$" },
    actor: ctx("Actor"),
    role: { enum: ["viewer", "participant", "editor", "manager", "system"] },
  }),
  Actor: obj({
    kind: { enum: ["person", "agent", "grant", "visitor", "system"] },
    id: text,
    label: text,
  }),
  CellValue: {
    oneOf: [
      { type: "array", prefixItems: [{ const: "blank" }], minItems: 1, maxItems: 1 },
      { type: "array", prefixItems: [{ const: "boolean" }, { type: "boolean" }], minItems: 2, maxItems: 2 },
      { type: "array", prefixItems: [{ const: "text" }, str], minItems: 2, maxItems: 2 },
      { type: "array", prefixItems: [{ const: "error" }, str], minItems: 2, maxItems: 2 },
      { type: "array", prefixItems: [{ const: "number" }, { type: "string", pattern: "^[0-9a-f]{16}$" }], minItems: 2, maxItems: 2 },
    ],
  },
  CellChange: obj({
    sheet_id: int,
    row: int,
    col: int,
    before: ctx("CellValue"),
    after: ctx("CellValue"),
    formula_hash: { type: ["string", "null"] },
  }),
  MutationDiff: obj({
    tx_id: decimal,
    changed_inputs: { type: "array", items: ctx("CellChange") },
    recomputed_dependents: { type: "array", items: ctx("CellChange") },
  }),
  Edit: obj({ ref: str, input: str }),
  Json: { anyOf: [{ type: ["string", "number", "boolean", "null"] }, { type: "array", items: { $ref: "#/$defs/Json" } }] },
  Entry: {
    oneOf: [
      obj({ ref: str, input: str }),
      obj({ op: { const: "setFormat" }, ref: str, format: { type: "string", minLength: 1, maxLength: 255 } }),
      obj({ op: { enum: ["insertRows", "deleteRows", "insertColumns", "deleteColumns"] }, ref: str }),
      obj({ op: { const: "addSheet" }, name: str, index: { type: "integer", minimum: 0 }, id: { type: "integer", minimum: 1, maximum: 65535 } }, ["op", "name"]),
      obj({ op: { const: "renameSheet" }, sheet: str, name: str }),
      obj({ op: { const: "deleteSheet" }, sheet: str }),
      obj({ op: { const: "moveSheet" }, sheet: str, index: { type: "integer", minimum: 0 } }),
      obj({ op: { const: "defineName" }, name: str, scope: { type: ["string", "null"] }, definition: str }),
      obj({ op: { const: "deleteName" }, name: str, scope: { type: ["string", "null"] } }),
      obj({ op: { const: "setTimeZone" }, timeZone: str }),
    ],
  },
  InspectName: obj({ name: str, scope: { type: ["integer", "null"] }, definition: str, hidden: { type: "boolean" } }),
  Structural: {
    oneOf: [
      obj({ op: { enum: ["insertRows", "deleteRows", "insertColumns", "deleteColumns"] }, sheet_id: int, at: int, count: int }),
      obj({ op: { enum: ["addSheet", "deleteSheet"] }, sheet_id: int }),
    ],
  },
  CellState: obj({
    sheet_id: int, row: int, col: int, value: ctx("CellValue"), formula: { type: ["string", "null"] }, format: str, display: str,
    spill: { anyOf: [{ type: "null" }, obj({ rows: int, cols: int })] },
  }),
  ChangeSet: obj({
    tx: decimal,
    structure: { type: "array", items: ctx("Structural") },
    sheets: { type: "array", items: { type: "array", prefixItems: [int, str], minItems: 2, maxItems: 2 } },
    names: { type: "array", items: ctx("InspectName") },
    cells: { anyOf: [{ type: "null" }, { type: "array", items: ctx("CellState") }] },
    truncated: { const: true },
    timeZone: str,
  }, ["tx", "structure", "cells"]),
  Counts: obj({ inputs: count, recomputed: count, cells: count }),
  Provenance: {
    anyOf: [
      { type: "null" },
      obj({ tx: decimal, clock_ms: { type: "string", pattern: "^(0|-?[1-9][0-9]*)$" }, actor: ctx("Actor") }),
    ],
  },
};

const loaded = obj({ tx: { const: "0" }, engine: str });
const requestId = { type: "integer", minimum: 1, maximum: LIMITS.maxRequestId };
const diffLimit = { type: "integer", minimum: 0, maximum: LIMITS.maxChangeCells };
const nullable = (schema: unknown) => ({ anyOf: [{ type: "null" }, schema] });
const written = (required: string[]) => obj({ tx: decimal, diff: nullable(ctx("MutationDiff")), previous, changes: ctx("ChangeSet"),
  counts: ctx("Counts"), truncated: { const: true } }, required);
const previous = { anyOf: [{ type: "null" }, { type: "array", items: ctx("Entry") }] };
const matrix = (items: unknown) => ({ type: "array", items: { type: "array", items } });
const limit = { type: "integer", minimum: 1, maximum: LIMITS.maxReadCells };

export const METHODS = {
  create: { write: true, input: obj({ timeZone: str }, []), output: loaded, errors: [...COMMON, "RoleForbidden", "WorkbookExists", "RequestTooLarge"] },
  open: {
    write: true,
    input: obj({ format: { enum: ["xlsx", "csv"] }, bytes: { type: "bytes" }, timeZone: str }, ["format", "bytes"]),
    output: loaded,
    errors: [...COMMON, "RoleForbidden", "WorkbookExists", "InvalidXlsx", "InvalidCsv", "CellTooLong", "FormulaNestingExceeded",
      "ImportTooLarge", "WorkbookTooLarge"],
  },
  inspect: {
    write: false,
    input: obj({ at: decimal, settings: { type: "boolean" } }, []),
    output: obj({
      tx: decimal,
      sheets: { type: "array", items: { type: "array", prefixItems: [int, str], minItems: 2, maxItems: 2 } },
      names: {
        type: "array",
        items: obj({ name: str, scope: { type: ["integer", "null"] }, definition: str, hidden: { type: "boolean" } }),
      },
      settings: obj({ timeZone: str }),
    }, ["tx", "sheets", "names"]),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ResultTooLarge"],
  },
  resolve: {
    write: false,
    input: obj({ ref: str }),
    output: obj({ sheet_id: int, top: int, left: int, bottom: int, right: int, canonical: str }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", ...REF],
  },
  read: {
    write: false,
    input: obj({ ref: str, limit, formulas: { type: "boolean" }, display: { type: "boolean" }, formats: { type: "boolean" },
      spills: { type: "boolean" }, at: decimal }, ["ref"]),
    output: obj({
      tx: decimal,
      rows: int,
      cols: int,
      values: { type: "array", items: { type: "array", items: ctx("CellValue") } },
      formulas: { type: "array", items: { type: "array", items: { type: ["string", "null"] } } },
      display: matrix(str),
      formats: matrix(str),
      spills: matrix({ anyOf: [{ type: "null" }, obj({ rows: int, cols: int })] }),
    }, ["tx", "rows", "cols", "values"]),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ReadLimitExceeded", "ResultTooLarge", ...REF],
  },
  apply: {
    write: true,
    input: obj({
      requestId,
      edits: { type: "array", items: ctx("Entry") },
      baseTx: decimal,
      diffLimit,
    }, ["requestId", "edits"]),
    output: written(["tx", "diff"]),
    errors: [...COMMON, "RoleForbidden", "WorkbookNotFound", "RequestTooLarge", "RequestMismatch", "NotSingleCell", "InvalidEdit",
      "BatchLimitExceeded", "CellTooLong", "DeltaTooLarge", "FormulaNestingExceeded", "ResultTooLarge", ...REF,
      "InvalidStructure", "FormatAreaExceeded", "Conflict", "WorkbookTooLarge"],
  },
  revertTo: {
    write: true,
    input: obj({ requestId, tx: decimal, baseTx: decimal, diffLimit }, ["requestId", "tx"]),
    output: written(["tx", "diff", "previous", "changes"]),
    errors: [...COMMON, "RoleForbidden", "WorkbookNotFound", "RequestTooLarge", "RequestMismatch",
      "DeltaTooLarge", "FormulaNestingExceeded", "ResultTooLarge", ...REF, "InvalidStructure", "Conflict", "WorkbookTooLarge"],
  },
  destroy: {
    write: true,
    input: obj({}),
    output: obj({ destroyed: { const: true } }),
    errors: [...BASE, "RoleForbidden", "RequestTooLarge"],
  },
  export: {
    write: false,
    input: obj({ at: decimal }, []),
    output: obj({ tx: decimal, bytes: { type: "bytes" } }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ExportFailed", "ResultTooLarge"],
  },
  lastEdited: {
    write: false,
    input: obj({ ref: str, limit }, ["ref"]),
    output: obj({
      tx: decimal,
      rows: int,
      cols: int,
      cells: { type: "array", items: { type: "array", items: ctx("Provenance") } },
    }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ReadLimitExceeded", "ResultTooLarge", ...REF],
  },
  changesSince: {
    write: false,
    input: obj({ tx: decimal }),
    output: obj({ tx: decimal, changes: { type: "array", items: ctx("ChangeSet") } }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ResultTooLarge", "ChangesUnavailable"],
  },
  head: {
    write: false,
    input: obj({}),
    output: obj({ tx: decimal, digest: { type: "string", pattern: "^[0-9a-f]{64}$" }, engine: str }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ResultTooLarge"],
  },
  describe: {
    write: false,
    input: obj({ budget: { type: "integer", minimum: 1, maximum: LIMITS.maxDescribeBudget } }, []),
    output: obj({ tx: decimal, catalogue: obj({ s: { type: "array", items: ctx("Json") }, n: { type: "array", items: ctx("Json") }, p: { type: "array", items: ctx("Json") }, k: { type: "array", items: ctx("Json") }, t: { type: "array", items: ctx("Json") }, f: { type: "array", items: ctx("Json") } }) }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ResultTooLarge", "BudgetUnverified"],
  },
  traceCell: {
    write: false,
    input: obj({ ref: str }),
    output: obj({ tx: decimal, proof: obj({ target: { type: "array", items: ctx("Json") }, nodes: { type: "array", items: obj({ cell: { type: "array", items: ctx("Json") }, value: ctx("CellValue"), formula: { type: ["string", "null"] }, reads: { type: "array", items: ctx("Json") }, last_tx: { type: ["integer", "null"] } }) } }) }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ResultTooLarge", ...REF, "NotSingleCell"],
  },
  verifyIntegrity: {
    write: false,
    input: obj({}),
    output: obj({ tx: decimal, flags: { type: "array", items: obj({ kind: str, cells: { type: "array", items: ctx("Json") }, certainty: { const: "possible" } }, ["kind", "cells"]) } }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "ResultTooLarge"],
  },
  fork: {
    write: true,
    input: obj({ requestId, at: decimal, target: ctx("SheetContext") }, ["requestId", "target"]),
    output: obj({ tx: { const: "0" }, engine: str, sourceTx: decimal }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge", "RoleForbidden", "WorkbookExists", "WorkbookTooLarge"],
  },
  importCsv: {
    write: true,
    input: obj({ requestId, ref: str, bytes: { type: "bytes" }, baseTx: decimal, diffLimit }, ["requestId", "ref", "bytes"]),
    output: written(["tx", "diff", "previous", "changes", "counts"]),
    errors: [...COMMON, "RoleForbidden", "WorkbookNotFound", "RequestMismatch", "NotSingleCell", "CellTooLong",
      "FormulaNestingExceeded", "ResultTooLarge", ...REF, "Conflict", "InvalidCsv", "ImportTooLarge", "WorkbookTooLarge"],
  },
  stats: {
    write: false,
    input: obj({}),
    output: obj({ tx: decimal, cells: count, formulaCells: count, sheets: count, bytes: count,
      lastWriteMs: { type: "string", pattern: "^(0|-?[1-9][0-9]*)$" } }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge"],
  },
  digest: {
    write: false,
    input: obj({ at: decimal }),
    output: obj({ tx: decimal, at: decimal, digest: { type: "string", pattern: "^[0-9a-f]{64}$" } }),
    errors: [...COMMON, "WorkbookNotFound", "RequestTooLarge"],
  },
};
