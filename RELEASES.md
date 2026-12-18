# ChiselKit Brain local releases

The Brain rename changes package and TypeScript names only. Reopen the same SQLite directory or Durable Object namespace. Keep the existing class binding for a persisted namespace (a wrapper can re-export `BrainObject` under its configured name). The `head()` RPC, `headTx` conflict field, journal format, and stored engine identity are unchanged. No `migrate` flag is needed for the rename.

## RPC surface check

No RPC method was added or removed, and the wire format, `head()`, `headTx`, journal and stored identity are unchanged. `BrainObject` and `WorkbookObject` keep their storage in `#private` fields (instance fields were already unreachable over RPC). `markTombstone` and `tombstonePin` now throw unless the Durable Object was addressed by a `tombstone:` name, and `call`/`fork` throw on such a registry; previously a namespace-binding holder could tombstone a live artifact under a foreign pin (`TenantMismatch` from then on) or wedge a registry by opening an artifact in it. Brain and Sheet always address objects by name, and the registry, destroy and Deleted paths are unchanged. A host that addresses Brain objects with `idFromString` or `newUniqueId` gets no name in `ctx.id`, so its registry calls now fail; use `getByName`.

## Job-only path guard

Domain state, edits, changes, inverse edits and read-only hook values now accept any JSON string or key; previously a URL, path or `data:` string, or a `path`/`url`/`bytes`-style key, anywhere in them was refused as `InvalidRequest`. Canonical serialization no longer screens content; a separate validator applies the unchanged path/bytes rule to job plans, versions, capabilities and the persisted tenant pin. `MediaRef` fields rely on their own format check instead, on input and output refs, so dotted MIME subtypes such as `application/vnd.ms-excel` and the xlsx type are now accepted (previously refused in input refs); path-, URL- and `data:`-shaped media types are still refused (`InvalidRequest` on submit, `InvalidOutput` from the executor). Every value accepted before serializes byte-for-byte the same, so digests, `planHash`, job keys, `head()`, `headTx` and stored identity are unchanged and existing stores reopen without migration. Rollback is forward-only for new content: in a local check the cba904e build reopened a store holding a newly allowed URL, answered `head()`, and refused `read` (also at tx 0) with `InvalidRequest`, because its cold replay re-hashes through the old guard.

## Adapter extensions

Additive and optional: `diffLimit` reaches adapter `apply`, adapter domain `counts`/`truncated` surface as `Written.domainCounts`/`truncated`, and `describe`/`trace`/`verifyIntegrity` may return an `Outcome` (also bridged by `jsonBackend`). No storage, journal, digest, `head()`, `headTx` or engine identity change; existing stores reopen without migration. In a local Node check, the previous writer reopened a store written by this one and returned the same receipt (including `domainCounts`), state and changes; the forward-only guidance below still applies.

## head-json-v1

Values: initial prototype. `hash({state,timeZone})` is SHA-256 of the canonical JSON representation (UTF-8, sorted keys, ordered arrays). Apply inputs contain the host's clock, seed and artifact time zone. The durable journal records edits plus deterministic inputs. Bump the reducer version when semantic changes can affect replay. A cold open verifies a same-version snapshot digest, replays the tail or falls back to the base, and compares the result with the stored identity. An incompatible digest is `EngineMismatch`. Only a trusted host should opt into `migrate: true` after offline validation. This records before/after identity, invalidates the old checkpoint and preserves journal and receipts. It does not rewrite historical edits or historical digests; an old revision not reproducible by the new engine may still be unavailable.

The local prototype assumes forward-only storage. Do not roll back a writer over new journal formats or reuse an artifact directory with an unrelated engine. Test upgrades on copies first, preserve the prior data, and roll forward after writing new rows. Executor changes affecting output require a new `JobExecutor.version`; old jobs can be inspected, but interrupted jobs require their original semantic version for resumption. No compatibility promise for intermediate development-only job rows.

The extracted Sheet backend's upstream release and rollback conditions are in [sheet/RELEASES.md](sheet/RELEASES.md).
