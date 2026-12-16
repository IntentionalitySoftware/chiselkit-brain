export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Actor = { kind: "person" | "agent" | "grant" | "visitor" | "system"; id: string; label: string };
export type CallerContext = {
  version: 1;
  issuedAt: number;
  organization: string;
  canvas: string;
  artifact: string;
  actor: Actor;
  role: "viewer" | "participant" | "editor" | "manager" | "system";
};
export type Failure = { ok: false; code: string; message: string; details?: Record<string, unknown> };
export type Outcome<T> = { ok: true; value: T } | Failure;
export type Revision = { tx: string; digest: string; engine: string };
export type ChangeSet = { tx: string; edits: Json[] };
export type Written = Revision & {
  changes: ChangeSet | null;
  previous: Json[] | null;
  counts: { edits: number };
  domainCounts?: Record<string, number>;
  truncated?: true;
};
export type Write = { requestId: number; baseTx?: string; diffLimit?: number };
export type Inputs = { clockMs: number; seed: string; timeZone: string };
export type ApplyOptions = { diffLimit?: number };
export type DomainSummary = { counts?: Record<string, number>; truncated?: true };
export interface Kit<State, Edit, Changes, Checkpoint = State, Previous = Edit[] | null> {
  version: string;
  checkpoint(state: State): Checkpoint;
  restore(checkpoint: Checkpoint): State;
  apply(
    state: State,
    edits: Edit[],
    inputs: Inputs,
    options?: ApplyOptions,
  ): Outcome<{ state: State; changes: Changes; previous: Previous } & DomainSummary>;
  describe?(state: State, budget: number): Json | Outcome<Json>;
  verifyIntegrity?(state: State): Json | Outcome<Json>;
  trace?(state: State, query: Json): Json | Outcome<Json>;
}
export interface BackendAdapter {
  version: string;
  apply(
    state: Json,
    edits: Json[],
    inputs: Inputs,
    options?: ApplyOptions,
  ): Outcome<{ state: Json; edits: Json[]; previous: Json[] | null } & DomainSummary>;
  transition?(state: Json, target: Json): Json[];
  describe?(state: Json, budget: number): Json | Outcome<Json>;
  verifyIntegrity?(state: Json): Json | Outcome<Json>;
  trace?(state: Json, query: Json): Json | Outcome<Json>;
}
export type MediaRef = { sha256: string; mediaType: string; size: number };
export type JobSubmission = {
  kind: "frame" | "preview" | "export";
  capabilities: { hardware: "cpu" | "gpu"; runtime: string };
  pinnedRevision: { tx: string; digest: string };
  version: string;
  plan: Json;
  inputRefs: MediaRef[];
  requestId: number;
  mode: "sync" | "async";
};
export type JobRequest = Omit<JobSubmission, "requestId" | "mode"> & {
  key: string;
  planHash: string;
  backendVersion: string;
  organization: string;
  canvas: string;
  artifact: string;
};
export type JobResult = { artifactRefs: MediaRef[] };
export type JobStatus = Pick<
  JobRequest,
  "key" | "planHash" | "backendVersion" | "kind" | "pinnedRevision" | "capabilities"
> & {
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  progress: number;
  artifactRefs?: MediaRef[];
  error?: { code: string; retryable: boolean };
};
export interface JobExecutor {
  version: string;
  execute(req: JobRequest): Promise<Outcome<JobResult>>;
  status(key: string): Promise<Outcome<{ progress: number }>>;
  cancel(key: string): Promise<void>;
}
export type BrainOptions = {
  backend?: BackendAdapter;
  executor?: JobExecutor;
  migrate?: boolean;
  timeZone?: string;
  now?: () => number;
  seed?: () => string;
};
export interface Brain {
  create(ctx: CallerContext, input: { state: Json }): Promise<Outcome<Revision>>;
  head(ctx: CallerContext): Promise<Outcome<Revision>>;
  read(ctx: CallerContext, input?: { at?: string }): Promise<Outcome<Revision & { state: Json; timeZone: string }>>;
  apply(ctx: CallerContext, input: Write & { edits: Json[] }): Promise<Outcome<Written>>;
  revertTo(ctx: CallerContext, input: Write & { tx: string }): Promise<Outcome<Written>>;
  changesSince(ctx: CallerContext, input: { tx: string }): Promise<Outcome<{ tx: string; changes: ChangeSet[] }>>;
  describe(ctx: CallerContext, input: { budget: number }): Promise<Outcome<Json>>;
  trace(ctx: CallerContext, input: { query: Json }): Promise<Outcome<Json>>;
  verifyIntegrity(ctx: CallerContext): Promise<Outcome<Json>>;
  lastEdited(
    ctx: CallerContext,
    input?: { at?: string },
  ): Promise<Outcome<{ tx: string; actor: Actor; clockMs: number }>>;
  fork(
    ctx: CallerContext,
    input: { requestId: number; at?: string; target: CallerContext },
  ): Promise<Outcome<Revision & { sourceTx: string }>>;
  destroy(ctx: CallerContext): Promise<Outcome<{ destroyed: true }>>;
  submitJob(ctx: CallerContext, input: JobSubmission): Promise<Outcome<JobStatus>>;
  jobStatus(ctx: CallerContext, input: { key: string }): Promise<Outcome<JobStatus>>;
  cancelJob(ctx: CallerContext, input: { key: string }): Promise<Outcome<JobStatus>>;
  resumeJob(ctx: CallerContext, input: { key: string }): Promise<Outcome<JobStatus>>;
}
