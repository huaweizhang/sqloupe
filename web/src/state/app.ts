import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { api } from "../api/client";
import type { Batch, BatchStatus, Connection, ConnectionInput, Settings, Tab } from "../api/types";
import type { Statement } from "../lib/split-sql";
import { errorMessage, reportError } from "./toast";

interface AppState {
  connections: Connection[];
  tabs: Tab[];
  activeTabId: number | null;
  settings: Settings;
}

const [state, setState] = createStore<AppState>({
  connections: [],
  tabs: [],
  activeTabId: null,
  settings: { rowLimit: 1000, timeoutSeconds: 300, theme: "system" },
});

export { state };

export const activeTab = () => state.tabs.find((t) => t.id === state.activeTabId);
export const connectionById = (id: number | null | undefined) =>
  id ? state.connections.find((c) => c.id === id) : undefined;

// --- runs -------------------------------------------------------------------
//
// Results are immutable snapshots kept in a signal rather than the store, so
// the grid reads plain arrays instead of thousands of reactive proxies.

export type RunStatus = "running" | BatchStatus;

export interface Run {
  status: RunStatus;
  startedAt: number;
  /** The submitted statements, with their offsets in the editor. */
  statements: Statement[];
  batch?: Batch;
  /** The request itself failed (network, server error), as opposed to SQL. */
  failure?: string;
  /** What the results panel shows: a result index, or results.length for the error. */
  selected: number;
}

const [runs, setRuns] = createSignal<ReadonlyMap<number, Run>>(new Map());

export const runOf = (tabId: number | null | undefined) => (tabId ? runs().get(tabId) : undefined);

function setRun(tabId: number, run: Run | undefined) {
  setRuns((prev) => {
    const next = new Map(prev);
    if (run) next.set(tabId, run);
    else next.delete(tabId);
    return next;
  });
}

export async function run(tabId: number, statements: Statement[]): Promise<Batch | undefined> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab?.connectionId || statements.length === 0 || runOf(tabId)?.status === "running") return;

  const started: Run = { status: "running", startedAt: performance.now(), statements, selected: 0 };
  setRun(tabId, started);
  try {
    const batch = await api.tabs.run(
      tabId,
      tab.connectionId,
      statements.map((s) => s.text),
    );
    // Show the error if there is one (it sits after the results), else the last result.
    const selected = batch.error ? batch.results.length : Math.max(0, batch.results.length - 1);
    setRun(tabId, { ...started, status: batch.status, batch, selected });
    return batch;
  } catch (e) {
    setRun(tabId, { ...started, status: "error", failure: errorMessage(e) });
  }
}

export function cancelRun(tabId: number) {
  api.tabs.cancel(tabId).catch(reportError);
}

export function selectResult(tabId: number, index: number) {
  const current = runOf(tabId);
  if (current) setRun(tabId, { ...current, selected: index });
}

// --- startup ----------------------------------------------------------------

const ACTIVE_TAB_KEY = "dbweb.activeTab";

export async function init() {
  const [connections, tabs, settings] = await Promise.all([
    api.connections.list(),
    api.tabs.list(),
    api.settings.get(),
  ]);
  setState({ connections, tabs, settings });

  const remembered = Number(localStorage.getItem(ACTIVE_TAB_KEY));
  if (tabs.some((t) => t.id === remembered)) activateTab(remembered);
  else if (tabs.length > 0) activateTab(tabs[0].id);
  else await newTab();
}

// --- connections ------------------------------------------------------------

export async function saveConnection(input: ConnectionInput, id?: number): Promise<Connection> {
  const saved = id ? await api.connections.update(id, input) : await api.connections.create(input);
  setState("connections", await api.connections.list());
  return saved;
}

export async function deleteConnection(id: number) {
  await api.connections.remove(id);
  setState("connections", (list) => list.filter((c) => c.id !== id));
  setState("tabs", (t) => t.connectionId === id, "connectionId", null);
}

// --- tabs -------------------------------------------------------------------

export function activateTab(id: number) {
  setState("activeTabId", id);
  localStorage.setItem(ACTIVE_TAB_KEY, String(id));
}

export async function newTab(connectionId = activeTab()?.connectionId ?? state.connections[0]?.id ?? null) {
  const tab = await api.tabs.create(nextTabTitle(), connectionId);
  setState("tabs", (list) => [...list, tab]);
  activateTab(tab.id);
}

export async function closeTab(id: number) {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index < 0) return;
  clearTimeout(pendingSaves.get(id));
  pendingSaves.delete(id);

  await api.tabs.remove(id);
  const remaining = state.tabs.filter((t) => t.id !== id);
  setState("tabs", remaining);
  setRun(id, undefined);

  if (remaining.length === 0) await newTab();
  else if (state.activeTabId === id) activateTab(remaining[Math.min(index, remaining.length - 1)].id);
}

export function renameTab(id: number, title: string) {
  title = title.trim();
  if (!title) return;
  setState("tabs", (t) => t.id === id, "title", title);
  api.tabs.update(id, { title }).catch(reportError);
}

export function setTabConnection(id: number, connectionId: number) {
  setState("tabs", (t) => t.id === id, "connectionId", connectionId);
  api.tabs.update(id, { connectionId }).catch(reportError);
}

// Editor content is saved shortly after typing stops, and on page hide.
const SAVE_DELAY_MS = 400;
const pendingSaves = new Map<number, ReturnType<typeof setTimeout>>();

export function setTabContent(id: number, content: string) {
  setState("tabs", (t) => t.id === id, "content", content);
  clearTimeout(pendingSaves.get(id));
  pendingSaves.set(
    id,
    setTimeout(() => saveContent(id), SAVE_DELAY_MS),
  );
}

export function flushPendingSaves() {
  for (const [id, timer] of pendingSaves) {
    clearTimeout(timer);
    saveContent(id, true);
  }
}

function saveContent(id: number, keepalive = false) {
  pendingSaves.delete(id);
  const tab = state.tabs.find((t) => t.id === id);
  if (tab) api.tabs.update(id, { content: tab.content }, keepalive).catch(reportError);
}

function nextTabTitle(): string {
  const numbers = state.tabs.map((t) => Number(/^查询 (\d+)$/.exec(t.title)?.[1] ?? 0));
  return `查询 ${Math.max(0, ...numbers) + 1}`;
}

// --- settings ---------------------------------------------------------------

export async function saveSettings(settings: Settings) {
  setState("settings", await api.settings.put(settings));
}
