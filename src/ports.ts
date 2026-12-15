export type SqlValue = number | string | ArrayBuffer | null;
export interface Cursor<R> extends Iterable<R> {
  one(): R;
  toArray(): R[];
}
export interface Sql {
  readonly databaseSize: number;
  exec<R = Record<string, SqlValue>>(statement: string, ...args: SqlValue[]): Cursor<R>;
}
export type Pin = { organization: string; canvas: string; artifact: string };
export interface StorageAdapter {
  sql: Sql;
  exclusive<T>(step: () => Promise<T>): Promise<T>;
  atomic<T>(step: () => T): T;
  flush(): Promise<void>;
  deleteAll(): Promise<void>;
  registry(artifact: string): {
    markTombstone(pin: Pin): Promise<void>;
    tombstonePin(): Promise<Pin | null>;
  };
}
export interface StatefulBackendAdapter<S> {
  version: string;
  restore(base: unknown, file: Uint8Array | undefined, checkpoint: string | undefined, lazy: boolean): S;
  replay(session: S, delta: string, lazy: boolean, file?: Uint8Array): void;
  digest(session: S): string | Promise<string>;
  checkpoint(session: S): Uint8Array;
  close(session: S): void;
}
