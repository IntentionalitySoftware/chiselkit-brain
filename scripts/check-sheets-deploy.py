#!/usr/bin/env python3
"""M10 release check (docs/contracts/m10.md §9): the hosted sessions Worker
deploys with no public route. Fails on any route, custom domain, workers.dev
or preview URL, at the top level or in any env, and on a deploy shape other
than one SQLite Durable Object class bound as WORKBOOKS.

    scripts/check-sheets-deploy.py sheets/worker/dist/wrangler.json
    scripts/check-sheets-deploy.py --m12 sheets/worker/dist/wrangler.json
    scripts/check-sheets-deploy.py --self-test

With --m12 it also checks M12's operations rules (docs/contracts/m12.md §8):
production is chiselkit-sheet and env.staging (the only env) is
chiselkit-staging-sheet with the same Durable Object binding, observability is
enabled with head sampling above 0 and at most 0.1, no traces, no logpush and no
tail consumers.
"""

import copy
import json
import sys

ROUTE_KEYS = {"route", "routes", "custom_domain", "custom_domains"}
FORBIDDEN_TOP = {"services", "triggers"}


def walk(value, path="$"):
    if isinstance(value, dict):
        for key, item in value.items():
            yield f"{path}.{key}", key, item
            yield from walk(item, f"{path}.{key}")
    elif isinstance(value, list):
        for i, item in enumerate(value):
            yield from walk(item, f"{path}[{i}]")


def problems(config):
    out = []
    if not isinstance(config, dict):
        return ["the configuration is not a JSON object"]
    for path, key, _ in walk(config):
        if key in ROUTE_KEYS:
            out.append(f"{path}: routes and custom domains are forbidden (the only way in is the Service Binding)")
    if config.get("name") != "chiselkit-sheet":
        out.append(f"name is {config.get('name')!r}, expected 'chiselkit-sheet'")
    if config.get("main") != "sheets.mjs":
        out.append(f"main is {config.get('main')!r}, expected 'sheets.mjs'")
    if not isinstance(config.get("compatibility_date"), str):
        out.append("compatibility_date is not set")
    blocks = [("$", config)]
    envs = config.get("env", {})
    if not isinstance(envs, dict):
        out.append("env is not an object")
        envs = {}
    blocks += [(f"$.env.{name}", block) for name, block in envs.items()]
    for path, block in blocks:
        if not isinstance(block, dict):
            out.append(f"{path} is not an object")
            continue
        for key in ("workers_dev", "preview_urls"):
            if block.get(key) is not False:
                out.append(f"{path}.{key} must be exactly false, got {block.get(key)!r}")
        for key in FORBIDDEN_TOP:
            if key in block:
                out.append(f"{path}.{key} is not allowed")
        objects = block.get("durable_objects", config.get("durable_objects"))
        bindings = objects.get("bindings") if isinstance(objects, dict) else None
        if bindings != [{"name": "WORKBOOKS", "class_name": "WorkbookObject"}]:
            out.append(f"{path}.durable_objects.bindings must be exactly WORKBOOKS -> WorkbookObject, got {bindings!r}")
        for _, key, item in walk(block):
            if key in ("vars", "text_blobs", "data_blobs", "wasm_modules") and isinstance(item, dict) and "HOST" in item:
                out.append(f"{path}: HOST is a test-only binding and must not deploy")
            if key == "name" and item == "HOST":
                out.append(f"{path}: HOST is a test-only binding and must not deploy")
    migrations = config.get("migrations")
    sqlite = [m for m in migrations or [] if isinstance(m, dict) and "WorkbookObject" in (m.get("new_sqlite_classes") or [])]
    legacy = [m for m in migrations or [] if isinstance(m, dict) and "WorkbookObject" in (m.get("new_classes") or [])]
    if not sqlite:
        out.append("no migration lists WorkbookObject in new_sqlite_classes")
    if legacy:
        out.append("WorkbookObject is in new_classes (key-value storage); it must be a SQLite class")
    return out


STAGING = "chiselkit-staging-sheet"
MAX_SAMPLING = 0.1


def rate_ok(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and 0 < value <= MAX_SAMPLING


def m12_problems(config):
    out = problems(config)
    if not isinstance(config, dict):
        return out
    envs = config.get("env")
    if not isinstance(envs, dict) or sorted(envs) != ["staging"]:
        out.append(f"env must hold exactly one env, staging; got {sorted(envs) if isinstance(envs, dict) else envs!r}")
        envs = envs if isinstance(envs, dict) else {}
    staging = envs.get("staging") if isinstance(envs.get("staging"), dict) else {}
    if staging.get("name") != STAGING:
        out.append(f"env.staging.name is {staging.get('name')!r}, expected {STAGING!r}")
    objects = staging.get("durable_objects")
    if not isinstance(objects, dict) or objects.get("bindings") != [{"name": "WORKBOOKS", "class_name": "WorkbookObject"}]:
        out.append("env.staging.durable_objects must repeat the WORKBOOKS binding (wrangler does not inherit it)")
    for path, block in (("$", config), ("$.env.staging", staging)):
        seen = block.get("observability", config.get("observability"))
        if not isinstance(seen, dict) or seen.get("enabled") is not True or not rate_ok(seen.get("head_sampling_rate")):
            out.append(f"{path}.observability must be enabled with 0 < head_sampling_rate <= {MAX_SAMPLING}, got {seen!r}")
            continue
        logs = seen.get("logs")
        if logs is not None and (not isinstance(logs, dict) or ("head_sampling_rate" in logs and not rate_ok(logs["head_sampling_rate"]))):
            out.append(f"{path}.observability.logs sampling must be above 0 and at most {MAX_SAMPLING}, got {logs!r}")
        traces = seen.get("traces")
        if traces is not None and not (isinstance(traces, dict) and traces.get("enabled") is False):
            out.append(f"{path}.observability.traces must be absent or disabled, got {traces!r}")
    for path, key, item in walk(config):
        if key == "logpush" and item is not False:
            out.append(f"{path}: logpush is not allowed")
        if key == "tail_consumers":
            out.append(f"{path}: tail consumers are not allowed")
    return out


GOOD = {
    "$schema": "node_modules/wrangler/config-schema.json",
    "name": "chiselkit-sheet",
    "main": "sheets.mjs",
    "compatibility_date": "2026-11-01",
    "workers_dev": False,
    "preview_urls": False,
    "durable_objects": {"bindings": [{"name": "WORKBOOKS", "class_name": "WorkbookObject"}]},
    "migrations": [{"tag": "v1", "new_sqlite_classes": ["WorkbookObject"]}],
}


def self_test():
    assert problems(GOOD) == [], problems(GOOD)
    staged = copy.deepcopy(GOOD)
    staged["env"] = {"staging": {"name": "chiselkit-sheet-staging", "workers_dev": False, "preview_urls": False}}
    assert problems(staged) == [], problems(staged)
    bad = []

    def mutant(label, change):
        config = copy.deepcopy(GOOD)
        change(config)
        bad.append((label, config))

    mutant("route", lambda c: c.update(route="sheets.example.com/*"))
    mutant("routes", lambda c: c.update(routes=[{"pattern": "a.example.com", "zone_name": "example.com"}]))
    mutant("custom domain", lambda c: c.update(routes=[{"pattern": "a.example.com", "custom_domain": True}]))
    mutant("workers_dev true", lambda c: c.update(workers_dev=True))
    mutant("workers_dev missing", lambda c: c.pop("workers_dev"))
    mutant("preview_urls true", lambda c: c.update(preview_urls=True))
    mutant("preview_urls missing", lambda c: c.pop("preview_urls"))
    mutant("env route", lambda c: c.update(env={"staging": {"workers_dev": False, "preview_urls": False,
                                                             "routes": ["x.example.com/*"]}}))
    mutant("env workers_dev", lambda c: c.update(env={"production": {"preview_urls": False}}))
    mutant("nested route", lambda c: c.update(observability={"route": "x"}))
    mutant("legacy class", lambda c: c.update(migrations=[{"tag": "v1", "new_classes": ["WorkbookObject"]}]))
    mutant("no migration", lambda c: c.pop("migrations"))
    mutant("extra DO", lambda c: c["durable_objects"]["bindings"].append({"name": "X", "class_name": "FacadeObject"}))
    mutant("HOST var", lambda c: c.update(vars={"HOST": "{}"}))
    mutant("service binding", lambda c: c.update(services=[{"binding": "X", "service": "y"}]))
    mutant("cron", lambda c: c.update(triggers={"crons": ["* * * * *"]}))
    mutant("wrong main", lambda c: c.update(main="worker.mjs"))
    mutant("wrong name", lambda c: c.update(name="chiselkit-facade"))
    for label, config in bad:
        assert problems(config), f"the release check accepted a config with {label}"
    print(f"Sheets deploy check self-test OK (1 good config, 1 good env, {len(bad)} refused mutants)")
    good12 = copy.deepcopy(GOOD)
    good12["observability"] = {"enabled": True, "head_sampling_rate": 0.05}
    good12["env"] = {"staging": {"name": STAGING, "workers_dev": False, "preview_urls": False,
                                 "durable_objects": copy.deepcopy(GOOD["durable_objects"])}}
    assert m12_problems(good12) == [], m12_problems(good12)
    bad12 = []

    def mutant12(label, change):
        config = copy.deepcopy(good12)
        change(config)
        bad12.append((label, config))

    mutant12("no staging env", lambda c: c.pop("env"))
    mutant12("staging named by wrangler's default", lambda c: c["env"]["staging"].pop("name"))
    mutant12("staging under a production-like name", lambda c: c["env"]["staging"].update(name="chiselkit-sheet"))
    mutant12("a second env", lambda c: c["env"].update(production={"workers_dev": False, "preview_urls": False}))
    mutant12("staging without its DO binding", lambda c: c["env"]["staging"].pop("durable_objects"))
    mutant12("staging on workers.dev", lambda c: c["env"]["staging"].update(workers_dev=True))
    mutant12("no observability", lambda c: c.pop("observability"))
    mutant12("sampling everything", lambda c: c["observability"].update(head_sampling_rate=1))
    mutant12("sampling nothing", lambda c: c["observability"].update(head_sampling_rate=0))
    mutant12("sampling unset", lambda c: c["observability"].pop("head_sampling_rate"))
    mutant12("observability off", lambda c: c["observability"].update(enabled=False))
    mutant12("staging samples everything", lambda c: c["env"]["staging"].update(observability={"enabled": True, "head_sampling_rate": 1}))
    mutant12("logs sampled at 0.5", lambda c: c["observability"].update(logs={"head_sampling_rate": 0.5}))
    mutant12("traces enabled", lambda c: c["observability"].update(traces={"enabled": True, "head_sampling_rate": 0.01}))
    mutant12("logpush", lambda c: c.update(logpush=True))
    mutant12("tail consumer", lambda c: c.update(tail_consumers=[{"service": "x"}]))
    mutant12("a route in staging", lambda c: c["env"]["staging"].update(routes=["x.example.com/*"]))
    for label, config in bad12:
        assert m12_problems(config), f"the M12 release check accepted a config with {label}"
    print(f"Sheets deploy check M12 self-test OK (1 good config, {len(bad12)} refused mutants)")


def main(argv):
    if argv == ["--self-test"]:
        self_test()
        return 0
    m12 = argv[:1] == ["--m12"]
    if m12:
        argv = argv[1:]
    if len(argv) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        with open(argv[0], encoding="utf-8") as handle:
            config = json.load(handle)
    except (OSError, ValueError) as error:
        print(f"M10 release check FAIL: cannot read {argv[0]}: {error}")
        return 1
    found = m12_problems(config) if m12 else problems(config)
    for problem in found:
        print(f"{'M12' if m12 else 'M10'} release check FAIL: {problem}")
    if not found:
        print(f"{'M12' if m12 else 'M10'} release check OK: {argv[0]} has no route, workers.dev or preview URL"
              + (", staging and production names and conservative sampling" if m12 else ""))
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
