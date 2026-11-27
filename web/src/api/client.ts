import type { Batch, Catalog, Connection, ConnectionInput, PingResult, Settings, Tab, TabPatch } from "./types";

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
    headers: { "Content-Type": "application/json" },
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
    cancel: (id: number) => request<{ cancelled: boolean }>("POST", `/api/tabs/${id}/cancel`),
  },

  settings: {
    get: () => get<Settings>("/api/settings"),
    put: (settings: Settings) => request<Settings>("PUT", "/api/settings", settings),
  },
};
