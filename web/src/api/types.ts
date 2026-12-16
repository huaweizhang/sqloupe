// Wire types of the Go API. Keep in sync with:
//   internal/store  (connections, tabs, history, settings)
//   internal/engine (results)

export type Driver = "postgres" | "mysql";
export type TLSMode = "disable" | "prefer" | "require" | "verify-full";
export type SSHAuth = "password" | "key" | "agent";

/** The SSH server to reach the database through. Kept while disabled. */
export interface SSHSettings {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  auth: SSHAuth;
  /** The private key file, for auth "key"; "~/" is the home directory. */
  keyPath: string;
  /** The trusted server key, authorized_keys format; "" = the one in ~/.ssh/known_hosts. */
  hostKey: string;
}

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
  ssh: SSHSettings;
}

export interface Connection extends ConnectionSettings {
  id: number;
  hasPassword: boolean;
  /** An SSH password or key passphrase is stored. */
  hasSshSecret: boolean;
  /** The knowledge base the connection uses; connections with the same one share it, on equal terms. */
  knowledgeBase: number;
  createdAt: string;
  updatedAt: string;
}

/** `password: null` keeps the stored password; `""` removes it. Likewise `sshSecret`. */
export interface ConnectionInput extends ConnectionSettings {
  password: string | null;
  /** The SSH password or key passphrase. */
  sshSecret: string | null;
}

/** An SSH server key that is not trusted yet: unknown, or not the one trusted before. */
export interface SSHHostKey {
  /** authorized_keys format, as SSHSettings.hostKey takes it. */
  key: string;
  fingerprint: string;
  changed: boolean;
}

export interface PingResult {
  ok: boolean;
  serverVersion?: string;
  error?: DbError;
  sshHostKey?: SSHHostKey;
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
  /** The table column the values come from unchanged; absent for expressions. */
  source?: ColumnSource;
}

/**
 * Where a result column comes from: MySQL names the table and column,
 * PostgreSQL gives the table's OID and the column's number (see the catalog).
 */
export interface ColumnSource {
  schema?: string;
  table?: string;
  column?: string;
  oid?: number;
  attnum?: number;
}

/** A cell is its text representation, or null for SQL NULL. */
export type Cell = string | null;

export interface Result {
  statement: number;
  columns?: Column[];
  rows?: Cell[][];
  rowCount: number;
  truncated: boolean;
  /** Reading stopped early, once rows beyond the limit arrived: rowCount is a lower bound. */
  rowCountAtLeast?: boolean;
  command: string;
  affectedRows: number;
  durationMs: number;
  /** A step of a cross-database run: its name and connection. */
  label?: string;
  /** How many statements a cross-database step was split into, when more than one. */
  batches?: number;
  /** The rows beyond those shown were not kept: reading them runs the statement again. */
  rereads?: boolean;
  /** Client only: the rows were edited since the server sent them. */
  edited?: boolean;
  /** Client only: rows inserted less rows deleted by edits, to read more from the right place. */
  shift?: number;
}

/** Changes to the rows of one table, applied together: internal/engine/edit.go */
export interface Edit {
  schema: string;
  table: string;
  /** The columns that pick out one row. */
  key: string[];
  /** Read back after each insert and update, in this order. */
  columns: string[];
  /** Numeric columns: their integers are written as numbers. */
  numbers: string[];
  changes: EditChange[];
}

export interface EditChange {
  op: "insert" | "update" | "delete";
  /** The row's key values as read (update, delete). */
  key?: string[];
  /** The values written; an insert leaves out the columns that get defaults. */
  set?: { column: string; value: Cell }[];
}

export interface EditResult {
  /** Each change's row as stored (Edit.columns); null for deletes and rows that could not be read back. */
  rows?: (Cell[] | null)[];
  error?: DbError;
  /** The failing change; -1 when starting or committing failed. */
  failed: number;
  transaction?: TxState;
  durationMs: number;
}

/** One step of a cross-database script: on a saved connection by name, or local ("" ). */
export interface CrossStep {
  connection: string;
  alias: string;
  /** Selected before the step runs: a database in MySQL, a schema in PostgreSQL. */
  database?: string;
  sql: string;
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

/** An open transaction in a tab's session; "failed" (PostgreSQL) refuses all but ROLLBACK. */
export type TxState = "active" | "failed";

export interface Batch {
  status: BatchStatus;
  results: Result[];
  error?: DbError;
  /** Index of the failing statement; -1 when connecting failed. */
  errorStatement: number;
  durationMs: number;
  /** The session's transaction once the batch is over; absent = none. */
  transaction?: TxState;
  /** Set when a result has more rows than it shows: read them with api.tabs.rows. */
  runId?: number;
}

/** Rows read after a run: they replace the result's rows from `from` on. */
export interface Page {
  rows: Cell[][];
  from: number;
  rowCount: number;
  rowCountAtLeast?: boolean;
}

/** A recorded run: internal/store/history.go */
export interface HistoryEntry {
  id: number;
  connectionId: number | null;
  connectionName: string;
  sql: string;
  status: BatchStatus;
  error: string;
  rowCount: number;
  /** Reading stopped at the row limit: rowCount is a lower bound. */
  rowCountAtLeast?: boolean;
  durationMs: number;
  startedAt: string;
}

export interface TableColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  comment?: string;
  /** PostgreSQL: the column's number, as result columns name it. */
  attnum?: number;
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
  /** PostgreSQL: the table's OID, as result columns name it. */
  oid?: number;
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
  | { type: "done"; toolCalls?: ToolCall[]; finishReason?: string; usage?: Usage }
  | { type: "error"; message: string };

/** Tokens of one model request, as the gateway reports them (internal/ai/client.go). */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  /** DeepSeek: the part of the prompt served from its cache. */
  prompt_cache_hit_tokens?: number;
  /** OpenAI: the same, in another place. */
  prompt_tokens_details?: { cached_tokens?: number };
}

/** An entry of a connection's knowledge base, written by the AI. */
export interface Knowledge {
  id: number;
  topic: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}
