import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { build } from "esbuild";

const configuration = (unique: string) => `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="caller")],
  services = [
    (name="disk",disk=(writable=true)),
    (name="brain",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="brain.mjs",esModule=embed "brain.mjs")],
      bindings=[(name="ARTIFACTS",durableObjectNamespace="TestObject")],
      durableObjectNamespaces=[(className="TestObject",uniqueKey="${unique}",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="caller",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="caller.mjs",esModule=embed "caller.mjs")],
      bindings=[(name="BRAIN",service=(name="brain",entrypoint="BrainService"))]))
  ]
);`;

export async function bundleWorker(
  dir: string,
  contents: string,
  unique: string,
  { resolveDir = process.cwd(), conditions = ["chiselkit-source"] } = {},
) {
  await build({
    stdin: { resolveDir, contents },
    bundle: true,
    platform: "browser",
    conditions,
    format: "esm",
    external: ["cloudflare:workers"],
    outfile: join(dir, "brain.mjs"),
    logLevel: "silent",
  });
  writeFileSync(join(dir, "config.capnp"), configuration(unique));
  writeFileSync(
    join(dir, "caller.mjs"),
    `export default {async fetch(req,env) {
    const {ctx,method,input}=await req.json()
    return Response.json(await env.BRAIN.call(ctx,method,input))
  }}`,
  );
}

export async function serveWorker(dir: string, context: () => unknown) {
  const child = spawn(
    resolve("node_modules/.bin/workerd"),
    ["serve", "config.capnp", "-d", `disk=${dir}`, "--control-fd", "3"],
    { cwd: dir, stdio: ["ignore", "ignore", "inherit", "pipe"] },
  );
  const stream = child.stdio[3] as Readable;
  const port = await Promise.race([
    once(stream, "data").then(([data]) => JSON.parse(String(data)).port),
    once(child, "exit").then(() => 0),
  ]);
  assert.ok(port);
  let running = true;
  return {
    async call(method: string, input: unknown = {}, ctx = context()): Promise<any> {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify({ ctx, method, input }),
      });
      return response.json();
    },
    async stop() {
      if (!running) return;
      running = false;
      const ended = once(child, "exit");
      child.kill();
      await ended;
    },
  };
}
