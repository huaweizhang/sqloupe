import type {
  AIConfig,
  AIConfigInput,
  AIMessage,
  Batch,
  Catalog,
  Connection,
  ConnectionInput,
  CrossStep,
  Edit,
  EditResult,
  Page,
  HistoryEntry,
  Knowledge,
  PingResult,
  Settings,
  Tab,
  TabPatch,
  TxState,
} from "./types";
import { lang } from "../i18n";

/** Headers of every API request. The language picks the language of server messages. */
const headers = () => ({ "Content-Type": "application/json", "Accept-Language": lang() });

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    method,
    // Every request declares JSON: the server refuses API writes that do not.
    headers: headers(),
    body: body === undefined ? undefined : JSON.stringify(body),
    ...init,
  });
  if (res.status === 204) return undefined as T;

  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error ?? res.statusText, res.status);
  return data as T;
}

const get = <T>(path: string) => request<T>("GET", path);

export const api = {
  connections: {
    list: () => get<Connection[]>("/api/connections"),
    create: (input: ConnectionInput) => request<Connection>("POST", "/api/connections", input),
    update: (id: number, input: ConnectionInput) => request<Connection>("PUT", `/api/connections/${id}`, input),
    remove: (id: number) => request<void>("DELETE", `/api/connections/${id}`),
    catalog: (id: number) => get<Catalog>(`/api/connections/${id}/catalog`),
    /**
     * Shares the knowledge base connection `withId` uses, merging this
     * connection's own into it; null gives it a base of its own again, as a copy.
     */
    shareKnowledge: (id: number, withId: number | null) =>
      request<Connection>("PUT", `/api/connections/${id}/knowledge-base`, { with: withId }),
    /** Pass the id of a saved connection to test with its stored password. */
    test: (input: ConnectionInput, id?: number) =>
      request<PingResult>("POST", "/api/connections/test", { ...input, id }),
  },

  tabs: {
    list: () => get<Tab[]>("/api/tabs"),
    create: (connectionId: number, title: string, content = "") =>
      request<Tab>("POST", "/api/tabs", { connectionId, title, content }),
    /** keepalive lets a save started while the page unloads still complete. */
    update: (id: number, patch: TabPatch, keepalive = false) =>
      request<Tab>("PATCH", `/api/tabs/${id}`, patch, { keepalive }),
    remove: (id: number) => request<void>("DELETE", `/api/tabs/${id}`),
    /**
     * Runs on the tab's own connection, in `database` ("" = the default).
     * `source` is the text as written (with comments), which the server records.
     */
    run: (id: number, statements: string[], source: string, database: string) =>
      request<Batch>("POST", `/api/tabs/${id}/run`, { statements, source, database }),
    /** Runs a cross-database script: each step on the connection it names, or locally. */
    crossRun: (id: number, steps: CrossStep[], source: string) =>
      request<Batch>("POST", `/api/tabs/${id}/cross-run`, { steps, source }),
    /** More rows of a result of the tab's last run, from `offset`; `limit` 0 = all. */
    rows: (id: number, run: number, result: number, offset: number, limit: number) =>
      request<Page>("GET", `/api/tabs/${id}/rows?run=${run}&result=${result}&offset=${offset}&limit=${limit}`),
    /** Applies changes to a result's rows, in the tab's session; a database error comes back in the result. */
    edit: (id: number, edit: Edit) => request<EditResult>("POST", `/api/tabs/${id}/edit`, edit),
    cancel: (id: number) => request<{ cancelled: boolean }>("POST", `/api/tabs/${id}/cancel`),
    /** The plan of one statement, without running it; a refusal or SQL error comes back as `error`. */
    explain: (id: number, sql: string, database: string) =>
      request<{ plan?: string; error?: string }>("POST", `/api/tabs/${id}/explain`, { sql, database }),
    /** Tabs whose session holds an open transaction, by tab id. */
    transactions: () => get<Record<string, TxState>>("/api/transactions"),
  },

  history: {
    list: (q: { connectionId?: number; q?: string; before?: number; limit?: number }) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(q)) if (value) params.set(key, String(value));
      return get<HistoryEntry[]>(`/api/history?${params}`);
    },
    remove: (id: number) => request<void>("DELETE", `/api/history/${id}`),
    /** Clears one connection's history, or every connection's without an id. */
    clear: (connectionId?: number) =>
      request<void>("DELETE", connectionId ? `/api/history?connectionId=${connectionId}` : "/api/history"),
  },

  settings: {
    get: () => get<Settings>("/api/settings"),
    put: (settings: Settings) => request<Settings>("PUT", "/api/settings", settings),
  },

  /**
   * Opens the system's file chooser on this machine (the server is local) and
   * resolves to the chosen path, or "" if the user cancelled. `dir` is where it
   * starts; "~/" is the home directory. Fails with status 501 where no chooser exists.
   */
  pickFile: (title: string, dir = "") =>
    request<{ path: string }>("POST", "/api/pick-file", { title, dir }).then((r) => r.path),

  ai: {
    config: () => get<AIConfig>("/api/ai/config"),
    saveConfig: (input: AIConfigInput) => request<AIConfig>("PUT", "/api/ai/config", input),
    /** Lists the gateway's models with unsaved settings; `apiKey: null` uses the stored key. */
    models: (input: AIConfigInput) => request<{ models?: string[]; error?: string }>("POST", "/api/ai/models", input),
    messages: (tabId: number) => get<AIMessage[]>(`/api/tabs/${tabId}/ai/messages`),
    clear: (tabId: number) => request<void>("DELETE", `/api/tabs/${tabId}/ai/messages`),
    knowledge: (connectionId: number) => get<Knowledge[]>(`/api/connections/${connectionId}/knowledge`),
    /** Adds an entry, or with `id` replaces it. */
    saveKnowledge: (connectionId: number, input: { id?: number; topic: string; content: string }) =>
      request<Knowledge>("POST", `/api/connections/${connectionId}/knowledge`, input),
    deleteKnowledge: (connectionId: number, id: number) =>
      request<void>("DELETE", `/api/connections/${connectionId}/knowledge/${id}`),
    /** Starts a chat turn; the reply streams back as server-sent events (see lib/sse.ts). */
    chat: async (tabId: number, body: ChatRequest, signal: AbortSignal): Promise<Response> => {
      const res = await fetch(`/api/tabs/${tabId}/ai/chat`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new ApiError(data?.error ?? res.statusText, res.status);
      }
      return res;
    },
  },
};

export interface ChatRequest {
  /** `text` as typed; `content` with the editor context added for the model. */
  message?: { text: string; content: string };
  toolResults?: { id: string; content: string }[];
  /** The database description that goes into the system prompt. */
  context: string;
  /** The connection's knowledge base, laid out for the system prompt. */
  knowledge: string;
  /** The saved connections, for cross-database scripts; "" when there is only one. */
  connections: string;
}
