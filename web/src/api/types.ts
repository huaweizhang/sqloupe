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

/** An editor tab. It belongs to one connection for its whole life. */
export interface Tab {
  id: number;
  connectionId: number;
  title: string;
  content: string;
  /** Selected before each run: a database (MySQL) or schema (PostgreSQL); "" = the default. */
  database: string;
  position: number;
  updatedAt: string;
}

/** Only the fields present are changed. */
export interface TabPatch {
  title?: string;
  content?: string;
  database?: string;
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

export interface TableColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  comment?: string;
}

export interface TableIndex {
  name: string;
  unique?: boolean;
  columns: string[];
}

export interface ForeignKey {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

export interface CatalogTable {
  name: string;
  kind: "table" | "view";
  comment?: string;
  columns: TableColumn[];
  indexes?: TableIndex[];
  /** The references this table makes. */
  foreignKeys?: ForeignKey[];
}

export interface CatalogSchema {
  name: string;
  tables: CatalogTable[];
}

/** What a connection can see: internal/engine/catalog.go */
export interface Catalog {
  /** Where unqualified names resolve; "" for MySQL without a selected database. */
  defaultSchema: string;
  schemas: CatalogSchema[];
  /** The database has more columns than were loaded. */
  truncated: boolean;
}

export type Theme = "system" | "light" | "dark";

/** The UI language: "auto" follows the browser. */
export type LanguageSetting = "auto" | "zh" | "en";

export interface Settings {
  rowLimit: number;
  timeoutSeconds: number;
  theme: Theme;
  language: LanguageSetting;
}

/** How to reach the model gateway: internal/store/ai.go. The key never comes back. */
export interface AIConfig {
  endpoint: string;
  model: string;
  /** JSON object merged into each request; "" = the default (DeepSeek thinking off). */
  extraBody: string;
  hasKey: boolean;
}

/** `apiKey: null` keeps the stored key; `""` removes it. */
export interface AIConfigInput {
  endpoint: string;
  model: string;
  extraBody: string;
  apiKey: string | null;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** One stored message of a tab's AI chat. */
export interface AIMessage {
  id: number;
  role: "user" | "assistant" | "tool";
  /** As sent to the model; for user messages it includes the editor context. */
  content: string;
  /** The user's own words. */
  display?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  createdAt: string;
}

/** A server-sent event of a chat reply: internal/server/ai.go chatEvent. */
export type ChatEvent =
  | { type: "delta"; text?: string; reasoning?: string; tool?: { index: number; name?: string; arguments?: string } }
  | { type: "done"; toolCalls?: ToolCall[]; finishReason?: string }
  | { type: "error"; message: string };

/** An entry of a connection's knowledge base, written by the AI. */
export interface Knowledge {
  id: number;
  topic: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}
