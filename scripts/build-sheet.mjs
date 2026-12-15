import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

import { generateContract } from "./generate-contract.mjs";
import * as source from "../sheet/contract.ts";
const here = fileURLToPath(new URL("../", import.meta.url));
const commit = "ecb707b55a4cb451250d88df5a05d2fd9da8ac9c";
const RELEASE = "chiselkit-sheet-0.2.0";
const dist = join(here, "dist");
const gen = join(here, "build");
mkdirSync(dist, { recursive: true });
mkdirSync(gen, { recursive: true });
copyFileSync(join(here, "sheet/engine.wasm"), join(dist, "engine.wasm"));
generateContract({
  domain: "chiselkit-sheet",
  context: "SheetContext",
  service: "Sheets",
  commit,
  engine: RELEASE,
  dist,
  source,
});
copyFileSync(join(dist, "contract.ts"), join(gen, "contract.ts"));

// M12 §8: production and staging (the only env); sampled logs, no traces.
const durableObjects = { bindings: [{ name: "WORKBOOKS", class_name: "WorkbookObject" }] };
const observability = { enabled: true, head_sampling_rate: 0.05 };
writeFileSync(
  join(dist, "wrangler.json"),
  JSON.stringify(
    {
      name: "chiselkit-sheet",
      main: "sheets.mjs",
      compatibility_date: "2026-11-01",
      compatibility_flags: [],
      workers_dev: false,
      preview_urls: false,
      no_bundle: true,
      rules: [
        { type: "ESModule", globs: ["**/*.mjs"] },
        { type: "CompiledWasm", globs: ["**/*.wasm"] },
      ],
      durable_objects: durableObjects,
      migrations: [{ tag: "v1", new_sqlite_classes: ["WorkbookObject"] }],
      observability,
      env: {
        staging: {
          name: "chiselkit-staging-sheet",
          workers_dev: false,
          preview_urls: false,
          durable_objects: durableObjects,
          observability,
        },
      },
    },
    null,
    2,
  ) + "\n",
);

await build({
  entryPoints: [join(here, "sheet", "index.ts")],
  outfile: join(dist, "sheets.mjs"),
  bundle: true,
  format: "esm",
  platform: "browser",
  conditions: ["workerd", "worker", "browser"],
  target: "es2022",
  external: ["cloudflare:workers", "./engine.wasm"],
  define: { RELEASE: JSON.stringify(RELEASE) },
  logLevel: "warning",
});
console.log("built dist/sheets.mjs, dist/engine.wasm, dist/wrangler.json, dist/contract.json, dist/contract.ts");
