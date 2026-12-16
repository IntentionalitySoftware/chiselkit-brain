import {
  canonical,
  fail,
  hash,
  ok,
  request,
  requireNoPaths,
  requireValid,
  txNumber,
  utf8,
  LIMITS,
  rejected,
} from "./common.ts";
import type { Lifecycle } from "./lifecycle.ts";
import type { JobExecutor, JobRequest, JobResult, JobSubmission, JobStatus, MediaRef, Outcome } from "./types.ts";
import type { Pin } from "./ports.ts";

const hex = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function validMedia(ref: MediaRef) {
  return (
    ref &&
    Object.keys(ref).length === 3 &&
    hex(ref.sha256) &&
    Number.isSafeInteger(ref.size) &&
    ref.size >= 0 &&
    typeof ref.mediaType === "string" &&
    /^[\w.+-]{1,128}\/[\w.+-]{1,128}$/.test(ref.mediaType)
  );
}
function clean(value: unknown) {
  try {
    requireNoPaths(value);
    return true;
  } catch {
    return false;
  }
}
type Row = { job: JobRequest; state: JobStatus; attempt: number };
type Active = { cancelled: boolean; done: Promise<Outcome<JobStatus>> };
export class Jobs<S> {
  private life: Lifecycle<S>;
  private executor?: JobExecutor;
  private active = new Map<string, Active>();
  private retain: (promise: Promise<unknown>) => void;
  constructor(life: Lifecycle<S>, executor: JobExecutor | undefined, retain: (promise: Promise<unknown>) => void) {
    this.life = life;
    this.executor = executor;
    this.retain = retain;
  }
  async cancel(key: string) {
    const task = this.active.get(key);
    if (task) task.cancelled = true;
    try {
      await this.executor?.cancel(key);
    } catch {}
  }
  async abort() {
    await Promise.all(Array.from(this.active.keys(), (key) => this.cancel(key)));
  }
  async drain() {
    await Promise.all(Array.from(this.active.values(), (task) => task.done));
  }
  private get(key: string): Row | undefined {
    const j = this.life.journal;
    if (!j.has("jobs")) return;
    const [row] = j.sql.exec<{ data: string }>("SELECT data FROM jobs WHERE key=?", key).toArray();
    if (row) return JSON.parse(row.data);
  }
  private save(row: Row) {
    this.life.journal.sql.exec(
      "INSERT INTO jobs(key,data) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
      row.job.key,
      JSON.stringify(row),
    );
  }
  async accept(pin: Pin, input: JobSubmission): Promise<Outcome<JobStatus>> {
    const j = this.life.journal;
    const { requestId, mode, kind, version, plan, inputRefs, capabilities } = input;
    request(requestId);
    requireValid(
      capabilities &&
        Object.keys(capabilities).length === 2 &&
        ["cpu", "gpu"].includes(capabilities.hardware) &&
        typeof capabilities.runtime === "string" &&
        /^[\w.+-]{1,128}$/.test(capabilities.runtime),
    );
    requireValid(input.pinnedRevision);
    const { tx, digest } = input.pinnedRevision;
    const pinnedRevision = { tx, digest };
    requireValid(
      ["sync", "async"].includes(mode) &&
        ["preview", "frame", "export"].includes(kind) &&
        typeof version === "string" &&
        version.length &&
        hex(digest) &&
        Array.isArray(inputRefs) &&
        inputRefs.every(validMedia),
    );
    requireValid(this.executor?.version, "BackendUnavailable");
    const backendVersion = this.executor.version;
    const payload = { pinnedRevision, kind, version, plan, inputRefs, backendVersion, capabilities };
    requireNoPaths({ pinnedRevision, kind, version, plan, backendVersion, capabilities });
    requireValid(utf8.encode(canonical(payload)).length <= LIMITS.maxRequestBytes, "RequestTooLarge");
    const recorded = j.sql
      .exec<{ value_digest: string }>("SELECT value_digest FROM digests WHERE seq=?", txNumber(tx) + 1)
      .toArray()[0];
    requireValid(recorded?.value_digest === digest, "RevisionMismatch");
    const planHash = await hash(payload);
    const { organization, canvas, artifact } = pin;
    requireNoPaths({ organization, canvas, artifact });
    const key = await hash({ organization, canvas, artifact, planHash });
    const job = { ...payload, organization, canvas, artifact, planHash, key };
    const state: JobStatus = {
      key,
      planHash,
      backendVersion,
      pinnedRevision,
      kind,
      capabilities,
      status: "queued",
      progress: 0,
    };
    const existing = this.get(key);
    await j.persist(() => {
      j.sql.exec("CREATE TABLE IF NOT EXISTS jobs(key TEXT PRIMARY KEY, data TEXT NOT NULL)");
      j.sql.exec("CREATE TABLE IF NOT EXISTS job_requests(id INTEGER PRIMARY KEY, key TEXT NOT NULL)");
      const [saved] = j.sql.exec<{ key: string }>("SELECT key FROM job_requests WHERE id=?", requestId).toArray();
      requireValid(!saved || saved.key === key, "RequestMismatch");
      if (!saved) j.sql.exec("INSERT INTO job_requests VALUES (?,?)", requestId, key);
      if (!existing) this.save({ job, state, attempt: 0 });
    });
    return ok(existing?.state ?? state);
  }
  async lookup(key: string, cancel: boolean): Promise<Outcome<JobStatus>> {
    requireValid(hex(key));
    const row = this.get(key);
    if (!row) return fail("JobNotFound");
    if (cancel && ["queued", "running"].includes(row.state.status)) {
      row.state.status = "cancelled";
      await this.life.journal.persist(() => this.save(row));
    }
    return ok(row.state);
  }
  dispatch(pin: Pin, state: JobStatus, sync: boolean, resume: boolean): Promise<Outcome<JobStatus>> {
    if (state.status !== "queued" && state.status !== "running" && !(resume && state.error?.retryable))
      return Promise.resolve(ok(state));
    const key = state.key;
    if (!this.executor || state.backendVersion !== this.executor.version)
      return Promise.resolve(fail("BackendMismatch"));
    let task = this.active.get(key);
    if (!task) {
      const done = this.run(pin, key, this.executor, resume)
        .catch(rejected)
        .finally(() => this.active.delete(key));
      task = { cancelled: false, done };
      this.active.set(key, task);
      this.retain(done);
    }
    return sync ? task.done : Promise.resolve(ok(state));
  }
  private update(pin: Pin, key: string, step: (row: Row) => boolean) {
    return this.life.run(pin, "job", async () => {
      const row = this.get(key);
      if (!row) return fail("JobNotFound");
      if (step(row)) await this.life.journal.persist(() => this.save(row));
      return ok(row.state);
    }) as Promise<Outcome<JobStatus>>;
  }
  async progress(pin: Pin, state: JobStatus) {
    if (!this.executor || this.executor.version !== state.backendVersion || state.status !== "running")
      return ok(state);
    const task = this.active.get(state.key);
    try {
      const status = await this.executor.status(state.key);
      if (!status.ok) return ok(state);
      const fraction = status.value.progress;
      return this.update(pin, state.key, (row) => {
        if (
          task !== this.active.get(state.key) ||
          row.state.status !== "running" ||
          !Number.isFinite(fraction) ||
          fraction <= row.state.progress ||
          fraction > 1
        )
          return false;
        row.state.progress = fraction;
        return true;
      });
    } catch {
      return ok(state);
    }
  }
  private async run(pin: Pin, key: string, executor: JobExecutor, resume: boolean) {
    let claim: Row | undefined;
    const started = await this.update(pin, key, (row) => {
      if (!["queued", "running"].includes(row.state.status) && !(resume && row.state.error?.retryable)) return false;
      row.attempt++;
      row.state.progress = 0;
      row.state.status = "running";
      delete row.state.error;
      claim = row;
      return true;
    });
    if (!started.ok || !claim) return started;
    if (this.active.get(key)?.cancelled) return this.update(pin, key, () => false);
    const current = (row: Row) => row.attempt === claim?.attempt && row.state.status === "running";
    let result: Outcome<JobResult>;
    try {
      result = structuredClone(await executor.execute(claim.job));
      if (
        result.ok &&
        (!Array.isArray(result.value?.artifactRefs) ||
          !result.value.artifactRefs.length ||
          result.value.artifactRefs.length > 1000 ||
          !Array.from(result.value.artifactRefs).every(validMedia))
      )
        result = fail("InvalidOutput");
    } catch {
      result = fail("BackendUnavailable", { retryable: true });
    }
    return this.update(pin, key, (row) => {
      if (!current(row)) return false;
      if (result.ok) {
        row.state.status = "completed";
        row.state.artifactRefs = result.value.artifactRefs;
        row.state.progress = 1;
      } else {
        row.state.status = "failed";
        const code = /^[a-zA-Z][\w.-]{0,63}$/.test(result.code) && clean(result.code) ? result.code : "BackendError";
        row.state.error = { code, retryable: result.details?.retryable === true };
      }
      return true;
    });
  }
}
