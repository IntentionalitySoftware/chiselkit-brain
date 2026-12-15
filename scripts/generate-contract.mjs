import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function generateContract({
  domain,
  context,
  service,
  commit,
  engine: RELEASE,
  dist,
  source: { LIMITS, ERRORS, DEFS, METHODS },
}) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw Error("expected pinned SHA");
  const contract = {
    version: 1,
    commit,
    engine: RELEASE,
    context: { $ref: `#/$defs/${context}` },
    methods: METHODS,
    errors: Object.fromEntries(
      Object.entries(ERRORS).map(([code, [retryable, description]]) => [code, { retryable, description }]),
    ),
    limits: LIMITS,
    $defs: DEFS,
  };
  writeFileSync(join(dist, "contract.json"), JSON.stringify(contract, null, 2) + "\n");

  function tsType(schema) {
    if (schema.$ref) return schema.$ref.split("/").pop();
    if ("const" in schema) return JSON.stringify(schema.const);
    if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
    if (schema.oneOf || schema.anyOf)
      return (schema.oneOf ?? schema.anyOf).map((s) => "(" + tsType(s) + ")").join(" | ");
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    return types
      .map((type) => {
        switch (type) {
          case "string":
            return "string";
          case "integer":
          case "number":
            return "number";
          case "boolean":
            return "boolean";
          case "null":
            return "null";
          case "bytes":
            return "Uint8Array";
          case "array":
            if (schema.prefixItems) return "[" + schema.prefixItems.map(tsType).join(", ") + "]";
            return "Array<" + tsType(schema.items) + ">";
          case "object": {
            const required = new Set(schema.required ?? []);
            const fields = Object.entries(schema.properties ?? {}).map(
              ([k, s]) => `${k}${required.has(k) ? "" : "?"}: ${tsType(s)}`,
            );
            return fields.length ? "{ " + fields.join("; ") + " }" : "Record<string, never>";
          }
          default:
            throw new Error("schema type " + type);
        }
      })
      .join(" | ");
  }
  const cap = (name) => name[0].toUpperCase() + name.slice(1);
  const names = Object.keys(METHODS);
  const codes = Object.keys(ERRORS);
  const lines = [
    `// Generated from ${domain} at commit ${commit}. Do not edit.`,
    "",
    ...Object.entries(DEFS).map(([name, schema]) => `export type ${name} = ${tsType(schema)};`),
    `export type ErrorCode = ${codes.map((c) => JSON.stringify(c)).join(" | ")};`,
    "export type Outcome<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; message: string; details?: Record<string, unknown> };",
    ...names.flatMap((name) => [
      `export type ${cap(name)}Input = ${tsType(METHODS[name].input)};`,
      `export type ${cap(name)}Value = ${tsType(METHODS[name].output)};`,
    ]),
    `export interface ${service}Contract {`,
    ...names.map(
      (name) => `  ${name}(ctx: ${context}, input: ${cap(name)}Input): Promise<Outcome<${cap(name)}Value>>;`,
    ),
    "}",
    `export const CONTRACT_COMMIT = ${JSON.stringify(commit)};`,
    `export const ENGINE = ${JSON.stringify(RELEASE)};`,
    `export const METHODS = ${JSON.stringify(names)} as const;`,
    `export const WRITE_METHODS = ${JSON.stringify(names.filter((n) => METHODS[n].write))} as const;`,
    `export const ERROR_CODES = ${JSON.stringify(codes)} as const;`,
    `export const RETRYABLE = ${JSON.stringify(codes.filter((c) => ERRORS[c][0]))} as const;`,
    `export const LIMITS = ${JSON.stringify(LIMITS)} as const;`,
    "",
  ];
  writeFileSync(join(dist, "contract.ts"), lines.join("\n"));
}
