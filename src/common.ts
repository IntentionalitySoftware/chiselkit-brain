import type { Failure, Outcome, CallerContext } from "./types.ts";

export const utf8: { encode(input: string): Uint8Array } = new TextEncoder();
export const decoder: { decode(input: Uint8Array): string } = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
export const LIMITS = {
  maxRequestBytes: 1_048_576,
  maxDeltaBytes: 4_194_304,
  maxResultBytes: 10_485_760,
  snapshotEvery: 64,
  maxChangesSinceTx: 1000,
  maxChangeItems: 10000,
  partBytes: 4_000_000,
  contextMaxAgeMs: 30000,
  contextMaxFutureMs: 5000,
} as const;
export function fail(code: string, details?: Record<string, unknown>): Failure {
  return { ok: false, code, message: code, ...(details ? { details } : {}) };
}
export function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}
export class Refusal {
  failure: Failure;
  constructor(failure: Failure) {
    this.failure = failure;
  }
}
export function requireValid(test: unknown, code = "InvalidRequest"): asserts test {
  if (!test) throw new Refusal(fail(code));
}
export function rejected(error: unknown): Failure {
  return error instanceof Refusal ? error.failure : fail("EngineUnavailable", { retryable: true });
}
export function checkContext(ctx: CallerContext, now: number): Failure | undefined {
  const shape = fail("InvalidContext", { reason: "shape" });
  if (!ctx || typeof ctx !== "object" || Object.keys(ctx).length !== 7) return shape;
  if (ctx.version !== 1) return fail("InvalidContext", { reason: "version" });
  const text = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s);
  if (
    !text(ctx.artifact) ||
    !text(ctx.organization) ||
    !text(ctx.canvas) ||
    !Number.isSafeInteger(ctx.issuedAt) ||
    !ctx.actor ||
    Object.keys(ctx.actor).length !== 3 ||
    !text(ctx.actor.id) ||
    !text(ctx.actor.label) ||
    !["person", "agent", "grant", "visitor", "system"].includes(ctx.actor.kind) ||
    !["viewer", "participant", "editor", "manager", "system"].includes(ctx.role)
  )
    return shape;
  if (now - ctx.issuedAt > LIMITS.contextMaxAgeMs) return fail("InvalidContext", { reason: "stale" });
  if (ctx.issuedAt - now > LIMITS.contextMaxFutureMs) return fail("InvalidContext", { reason: "future" });
}
export function txNumber(tx: string): number {
  requireValid(typeof tx === "string" && /^(0|[1-9]\d*)$/.test(tx) && Number.isSafeInteger(Number(tx)));
  return Number(tx);
}
export function request(id: number) {
  requireValid(Number.isSafeInteger(id) && id > 0);
}
export function canonical(value: unknown): string {
  const visit = (v: unknown, depth: number): string => {
    requireValid(depth < 100);
    if (typeof v === "string" || v === null || typeof v === "boolean" || Number.isFinite(v)) return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + Array.from(v, (item) => visit(item, depth + 1)).join(",") + "]";
    requireValid(typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype);
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + visit((v as Record<string, unknown>)[k], depth + 1))
        .join(",") +
      "}"
    );
  };
  return visit(value, 0);
}
export function requireNoPaths(value: unknown) {
  const text = (s: string) =>
    requireValid(
      !/^(?:[a-zA-Z]:[\\/]|\/|~\/|\.\.?\/|file:|data:|https?:\/\/|\\\\)/i.test(s) &&
        !/^(?:[\w .-]+[\\/])+[\w .-]+\.[\w-]{1,12}$/.test(s),
    );
  const visit = (v: unknown, depth: number) => {
    requireValid(depth < 100);
    if (typeof v === "string") text(v);
    else if (Array.isArray(v)) Array.from(v, (item) => visit(item, depth + 1));
    else if (v && typeof v === "object")
      for (const [k, item] of Object.entries(v)) {
        requireValid(!/^(?:path|filePath|localPath|bytes|base64|url)$/i.test(k));
        text(k);
        visit(item, depth + 1);
      }
  };
  visit(value, 0);
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export const hash = (v: unknown) => sha256(utf8.encode(canonical(v)));
export function chunks(bytes: Uint8Array): ArrayBuffer[] {
  const parts: ArrayBuffer[] = [];
  for (let start = 0; start < bytes.length || parts.length === 0; start += LIMITS.partBytes)
    parts.push(bytes.slice(start, start + LIMITS.partBytes).buffer);
  return parts;
}
async function through(bytes: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>) {
  const piped = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}
export const compressFromBytes = 1024;
export async function compress(text: string): Promise<Uint8Array | undefined> {
  const bytes = utf8.encode(text);
  if (bytes.length < compressFromBytes) return undefined;
  const packed = await through(bytes, new CompressionStream("gzip"));
  return packed.length < bytes.length ? packed : undefined;
}
export function gzipped(bytes: Uint8Array) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}
export async function inflate(bytes: Uint8Array): Promise<string> {
  return decoder.decode(gzipped(bytes) ? await through(bytes, new DecompressionStream("gzip")) : bytes);
}
export function join(parts: ArrayBuffer[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(new Uint8Array(part), at);
    at += part.byteLength;
  }
  return out;
}
