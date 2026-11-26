// Wire types of the Go API. Keep in sync with:
//   internal/store  (connections, tabs, history, settings)
//   internal/engine (results)

export type Driver = "postgres" | "mysql";
export type TLSMode = "disable" | "prefer" | "require" | "verify-full";

export interface ConnectionSettings {
  name: string;
  driver: Driver;
  host: string;
  port: number;
  username: string;
  database: string;
  tls: TLSMode;
  color: string;
  readOnly: boolean;
}

export interface Connection extends ConnectionSettings {
  id: number;
  hasPassword: boolean;
  createdAt: string;
  updatedAt: string;
}

/** `password: null` keeps the stored password; `""` removes it. */
export interface ConnectionInput extends ConnectionSettings {
  password: string | null;
}

export interface PingResult {
  ok: boolean;
  serverVersion?: string;
  error?: DbError;
}

export interface Tab {
  id: number;
  title: string;
  content: string;
  connectionId: number | null;
  position: number;
  updatedAt: string;
}

/** Only the fields present are changed; `connectionId: 0` clears it. */
export interface TabPatch {
  title?: string;
  content?: string;
  connectionId?: number;
}

export type Kind = "text" | "number" | "bool" | "time" | "json" | "binary";

export interface Column {
  name: string;
  type: string;
  kind: Kind;
}

/** A cell is its text representation, or null for SQL NULL. */
export type Cell = string | null;

export interface Result {
  statement: number;
  columns?: Column[];
  rows?: Cell[][];
  rowCount: number;
  truncated: boolean;
  command: string;
  affectedRows: number;
  durationMs: number;
}

export interface DbError {
  message: string;
  code?: string;
  detail?: string;
  hint?: string;
  /** 1-based character offset inside the failing statement. */
  position?: number;
}

export type BatchStatus = "ok" | "error" | "cancelled" | "timeout";

export interface Batch {
  status: BatchStatus;
  results: Result[];
  error?: DbError;
  /** Index of the failing statement; -1 when connecting failed. */
  errorStatement: number;
  durationMs: number;
}

export interface HistoryEntry {
  id: number;
  connectionId: number | null;
  connectionName: string;
  sql: string;
  status: BatchStatus;
  error: string;
  rowCount: number;
  durationMs: number;
  startedAt: string;
}

export type Theme = "system" | "light" | "dark";

export interface Settings {
  rowLimit: number;
  timeoutSeconds: number;
  theme: Theme;
}
