# ChiselKit Brain local releases

The Brain rename changes package and TypeScript names only. Reopen the same SQLite directory or Durable Object namespace. Keep the existing class binding for a persisted namespace (a wrapper can re-export `BrainObject` under its configured name). The `head()` RPC, `headTx` conflict field, journal format, and stored engine identity are unchanged. No `migrate` flag is needed for the rename.

## Adapter extensions

Additive and optional: `diffLimit` reaches adapter `apply`, adapter domain `counts`/`truncated` surface as `Written.domainCounts`/`truncated`, and `describe`/`trace`/`verifyIntegrity` may return an `Outcome` (also bridged by `jsonBackend`). No storage, journal, digest, `head()`, `headTx` or engine identity change; existing stores reopen without migration. In a local Node check, the previous writer reopened a store written by this one and returned the same receipt (including `domainCounts`), state and changes; the forward-only guidance below still applies.

## head-json-v1

Values: initial prototype. `hash({state,timeZone})` is SHA-256 of the canonical JSON representation (UTF-8, sorted keys, ordered arrays). Apply inputs contain the host's clock, seed and artifact time zone. The durable journal records edits plus deterministic inputs. Bump the reducer version when semantic changes can affect replay. A cold open verifies a same-version snapshot digest, replays the tail or falls back to the base, and compares the result with the stored identity. An incompatible digest is `EngineMismatch`. Only a trusted host should opt into `migrate: true` after offline validation. This records before/after identity, invalidates the old checkpoint and preserves journal and receipts. It does not rewrite historical edits or historical digests; an old revision not reproducible by the new engine may still be unavailable.

The local prototype assumes forward-only storage. Do not roll back a writer over new journal formats or reuse an artifact directory with an unrelated engine. Test upgrades on copies first, preserve the prior data, and roll forward after writing new rows. Executor changes affecting output require a new `JobExecutor.version`; old jobs can be inspected, but interrupted jobs require their original semantic version for resumption. No compatibility promise for intermediate development-only job rows.

The extracted Sheet backend's upstream release and rollback conditions are in [sheet/RELEASES.md](sheet/RELEASES.md).
