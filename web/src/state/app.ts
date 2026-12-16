import { createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { api } from "../api/client";
import type {
  Batch,
  BatchStatus,
  Cell,
  Connection,
  ConnectionInput,
  Page,
  Result,
  Settings,
  Tab,
  TxState,
} from "../api/types";
import { applyLanguage, t } from "../i18n";
import { changeCount, emptyDraft, type Draft } from "../lib/result-edit";
import { sameSql, splitSql, type Script, type Statement } from "../lib/split-sql";
import { forgetCatalog, refreshCatalog } from "./catalog";
import { askConfirm } from "./confirm";
import { errorMessage, reportError } from "./toast";

interface AppState {
  connections: Connection[];
  /** Tabs of every connection; the tab bar shows those of the selected one. */
  tabs: Tab[];
  /** The connection picked in the sidebar: its structure and its tabs are shown. */
  selectedConnectionId: number | null;
  /** The tab last shown for each connection, by connection id. */
  activeTabs: Record<number, number>;
  /** Tabs whose session holds an open transaction, by tab id. */
  transactions: Record<number, TxState>;
  settings: Settings;
  /** Set once the first load is done, so that empty states do not flash. */
  ready: boolean;
}

const [state, setState] = createStore<AppState>({
  connections: [],
  tabs: [],
  selectedConnectionId: null,
  activeTabs: {},
  transactions: {},
  settings: { rowLimit: 1000, timeoutSeconds: 300, theme: "system", language: "auto" },
  ready: false,
});

export { state };

export const connectionById = (id: number | null | undefined) =>
  id ? state.connections.find((c) => c.id === id) : undefined;
export const selectedConnection = () => connectionById(state.selectedConnectionId);
export const connectionTabs = (connectionId: number | null | undefined) =>
  state.tabs.filter((t) => t.connectionId === connectionId);
export const activeTab = () => {
  const id = state.selectedConnectionId;
  return id ? state.tabs.find((t) => t.id === state.activeTabs[id] && t.connectionId === id) : undefined;
};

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
  /** Not run from the editor (e.g. COMMIT from the toolbar): nothing to underline there. */
  detached?: boolean;
  /** A cross-database script: each statement is a step. */
  cross?: boolean;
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

/**
 * Puts rows read after a run into a result: they replace its rows from
 * `page.from` on. A page for a run the tab has since replaced is dropped.
 */
export function applyPage(tabId: number, runId: number, index: number, page: Page) {
  const current = runOf(tabId);
  const batch = current?.batch;
  if (!current || batch?.runId !== runId || !batch.results[index]) return;
  const result = batch.results[index];
  // Rows read from the first one replace all; edits made since are in them.
  // Rows read further on come after what is loaded, edits included.
  const shift = page.from === 0 ? 0 : (result.shift ?? 0);
  const rows = [...(result.rows ?? []).slice(0, page.from + shift), ...page.rows];
  const results = batch.results.slice();
  results[index] = {
    ...result,
    rows,
    rowCount: page.rowCount + shift,
    rowCountAtLeast: page.rowCountAtLeast,
    truncated: Boolean(page.rowCountAtLeast) || rows.length < page.rowCount + shift,
    edited: page.from === 0 ? undefined : result.edited,
    shift: shift || undefined,
  };
  setRun(tabId, { ...current, batch: { ...batch, results } });
}

/** Where the rows after the loaded ones start on the server, edits taken into account. */
export const serverOffset = (r: Result) => (r.rows?.length ?? 0) - (r.shift ?? 0);

/**
 * Puts the rows of an applied edit into a result of the run that is shown,
 * and the session's transaction state that came with it.
 */
export function applyEditedRows(
  tabId: number,
  startedAt: number,
  index: number,
  edited: { rows: Cell[][]; inserted: number; deleted: number },
  tx: TxState | undefined,
) {
  setTransaction(tabId, tx);
  const current = runOf(tabId);
  const batch = current?.batch;
  if (!current || current.startedAt !== startedAt || !batch?.results[index]) return;
  const result = batch.results[index];
  const delta = edited.inserted - edited.deleted;
  const results = batch.results.slice();
  results[index] = {
    ...result,
    rows: edited.rows,
    rowCount: Math.max(0, result.rowCount + delta),
    edited: true,
    shift: (result.shift ?? 0) + delta || undefined,
  };
  setRun(tabId, { ...current, batch: { ...batch, results } });
}

// --- edits waiting to be applied --------------------------------------------
//
// Per tab and result index, for the run shown: they go with the next run.

const [drafts, setDrafts] = createSignal<ReadonlyMap<number, { startedAt: number; byResult: Map<number, Draft> }>>(
  new Map(),
);

/** The changes waiting in a result of the tab's current run. */
export function draftOf(tabId: number, index: number): Draft {
  const d = drafts().get(tabId);
  return (d && d.startedAt === runOf(tabId)?.startedAt && d.byResult.get(index)) || emptyDraft;
}

export function setDraft(tabId: number, index: number, draft: Draft) {
  const startedAt = runOf(tabId)?.startedAt;
  if (startedAt === undefined) return;
  setDrafts((prev) => {
    const next = new Map(prev);
    const old = prev.get(tabId);
    const byResult = new Map(old?.startedAt === startedAt ? old.byResult : undefined);
    byResult.set(index, draft);
    next.set(tabId, { startedAt, byResult });
    return next;
  });
}

/** How many changes are waiting in the tab's results. */
export function pendingEdits(tabId: number): number {
  const d = drafts().get(tabId);
  if (!d || d.startedAt !== runOf(tabId)?.startedAt) return 0;
  let n = 0;
  for (const draft of d.byResult.values()) n += changeCount(draft);
  return n;
}

function forgetDrafts(tabId: number) {
  if (!drafts().has(tabId)) return;
  setDrafts((prev) => {
    const next = new Map(prev);
    next.delete(tabId);
    return next;
  });
}

type RunListener = (tabId: number, run: Run) => void;
const runListeners: RunListener[] = [];

/** Calls `fn` whenever a run of a tab finishes with a batch. */
export function onRunFinished(fn: RunListener) {
  runListeners.push(fn);
}

export async function run(
  tabId: number,
  { statements, source, cross }: Script,
  detached = false,
): Promise<Batch | undefined> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab || statements.length === 0 || runOf(tabId)?.status === "running") return;
  const pending = pendingEdits(tabId);
  if (
    pending > 0 &&
    !(await askConfirm({
      title: t().edit.discardTitle,
      message: t().edit.discardMessage(pending),
      confirm: t().edit.discardButton,
      danger: true,
    }))
  )
    return;
  forgetDrafts(tabId);

  const started: Run = {
    status: "running",
    startedAt: performance.now(),
    statements,
    selected: 0,
    ...(detached && { detached }),
    ...(cross && { cross: true }),
  };
  setRun(tabId, started);
  try {
    const batch = cross
      ? await api.tabs.crossRun(tabId, cross, source)
      : await api.tabs.run(
          tabId,
          statements.map((s) => s.text),
          source,
          tab.database,
        );
    // Show the error if there is one (it sits after the results), else the last result.
    const selected = batch.error ? batch.results.length : Math.max(0, batch.results.length - 1);
    const finished: Run = { ...started, status: batch.status, batch, selected };
    setRun(tabId, finished);
    setTransaction(tabId, batch.transaction);
    for (const fn of runListeners) fn(tabId, finished);
    if (batch.results.some((r) => SCHEMA_CHANGE.test(r.command))) refreshCatalog(tab.connectionId);
    return batch;
  } catch (e) {
    setRun(tabId, { ...started, status: "error", failure: errorMessage(e) });
  }
}

// Commands after which the schema browser and autocompletion may be stale.
// COMMIT is included because DDL inside a transaction is invisible until then.
const SCHEMA_CHANGE = /^(CREATE|ALTER|DROP|RENAME|COMMIT)\b/i;

/** Ends the tab's transaction from the toolbar. */
export function endTransaction(tabId: number, how: "COMMIT" | "ROLLBACK") {
  const statement = { text: how, from: 0, to: 0, source: { from: 0, to: 0 } };
  return run(tabId, { statements: [statement], source: how }, true);
}

/** Records the transaction state a request other than a run reported. */
export const noteTransaction = (tabId: number, tx: TxState | undefined) => setTransaction(tabId, tx);

function setTransaction(tabId: number, tx: TxState | undefined) {
  setState(
    "transactions",
    produce((all) => {
      if (tx) all[tabId] = tx;
      else delete all[tabId];
    }),
  );
}

/** The open transactions among some tabs. */
const openTransactions = (tabs: Tab[]) => tabs.filter((tab) => state.transactions[tab.id]);

/**
 * Asks before something that closes the sessions of `tabs`, which rolls
 * back their open transactions. Resolves to whether to go ahead.
 */
async function confirmRollback(tabs: Tab[], action: string): Promise<boolean> {
  const open = openTransactions(tabs);
  if (open.length === 0) return true;
  return askConfirm({
    title: t().transaction.confirmTitle,
    message: t().transaction.confirmMessage(
      open.map((tab) => tab.title),
      action,
    ),
    confirm: t().transaction.confirmButton,
    danger: true,
  });
}

/** Asks before closing tabs whose results hold changes not yet written. */
async function confirmDiscardEdits(tabs: Tab[]): Promise<boolean> {
  const pending = tabs.reduce((n, tab) => n + pendingEdits(tab.id), 0);
  if (pending === 0) return true;
  return askConfirm({
    title: t().edit.discardTitle,
    message: t().edit.closeMessage(pending),
    confirm: t().edit.closeButton,
    danger: true,
  });
}

/** How many of a connection's tabs hold an open transaction. */
export const openTransactionCount = (connectionId: number) => openTransactions(connectionTabs(connectionId)).length;

export function cancelRun(tabId: number) {
  api.tabs.cancel(tabId).catch(reportError);
}

export function selectResult(tabId: number, index: number) {
  const current = runOf(tabId);
  if (current) setRun(tabId, { ...current, selected: index });
}

// --- startup ----------------------------------------------------------------

const SELECTED_KEY = "sqloupe.connection";
const ACTIVE_TABS_KEY = "sqloupe.activeTabs";

export async function init() {
  const [connections, tabs, settings, transactions] = await Promise.all([
    api.connections.list(),
    api.tabs.list(),
    api.settings.get(),
    // Sessions live in the server: after a reload their transactions are still open.
    api.tabs.transactions().catch(() => ({})),
  ]);
  setState({ connections, tabs, settings, transactions, activeTabs: readActiveTabs() });
  applyLanguage(settings.language);

  const remembered = Number(localStorage.getItem(SELECTED_KEY));
  const first = connections.find((c) => c.id === remembered) ?? connections[0];
  try {
    if (first) await selectConnection(first.id);
  } finally {
    setState("ready", true);
  }
}

function readActiveTabs(): Record<number, number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ACTIVE_TABS_KEY) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Record<number, number>) : {};
  } catch {
    return {};
  }
}

// --- connections ------------------------------------------------------------

// First tabs being opened, so that quick repeated clicks open only one.
const openingFirstTab = new Map<number, Promise<unknown>>();

/** Shows a connection's structure and tabs, opening a first tab if it has none. */
export async function selectConnection(id: number) {
  setState("selectedConnectionId", id);
  localStorage.setItem(SELECTED_KEY, String(id));
  const tabs = connectionTabs(id);
  if (tabs.length > 0) {
    if (!activeTab()) activateTab(tabs[0].id);
    return;
  }
  let opening = openingFirstTab.get(id);
  if (!opening) {
    opening = newTab(id).finally(() => openingFirstTab.delete(id));
    openingFirstTab.set(id, opening);
  }
  await opening;
}

/**
 * Saves a connection; resolves to undefined if the user chose to keep the
 * open transactions that saving an edit would roll back.
 */
export async function saveConnection(input: ConnectionInput, id?: number): Promise<Connection | undefined> {
  if (id && !(await confirmRollback(connectionTabs(id), t().transaction.actionSave))) return;
  const saved = id ? await api.connections.update(id, input) : await api.connections.create(input);
  setState("connections", await api.connections.list());
  if (id) {
    forgetCatalog(id); // it may now point at another database
    // The server reconnects its sessions, which ends their transactions.
    for (const tab of connectionTabs(id)) setTransaction(tab.id, undefined);
  } else await selectConnection(saved.id);
  return saved;
}

/** Reloads the connections, after something changed more than one of them. */
export async function reloadConnections() {
  setState("connections", await api.connections.list());
}

/** The connections using the same knowledge base as `connection`, itself included. */
export const knowledgeMembers = (connection: Connection) =>
  state.connections.filter((c) => c.knowledgeBase === connection.knowledgeBase);

/** Deletes a connection together with its tabs (the server does the same). */
export async function deleteConnection(id: number) {
  await api.connections.remove(id);
  forgetCatalog(id);
  for (const tab of connectionTabs(id)) forgetTab(tab.id);
  setState("connections", (list) => list.filter((c) => c.id !== id));
  setState("tabs", (list) => list.filter((t) => t.connectionId !== id));
  setState(
    "activeTabs",
    produce((tabs) => delete tabs[id]),
  );
  saveActiveTabs();

  if (state.selectedConnectionId === id) {
    const next = state.connections[0];
    if (next) await selectConnection(next.id);
    else setState("selectedConnectionId", null);
  }
}

// --- tabs -------------------------------------------------------------------

export function activateTab(id: number) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  setState("activeTabs", tab.connectionId, id);
  saveActiveTabs();
}

function saveActiveTabs() {
  localStorage.setItem(ACTIVE_TABS_KEY, JSON.stringify(state.activeTabs));
}

/** Opens a tab on a connection (the selected one by default) and shows it. */
export async function newTab(connectionId = state.selectedConnectionId, content = ""): Promise<Tab | undefined> {
  if (!connectionId) return;
  const tab = await api.tabs.create(connectionId, nextTabTitle(connectionId), content);
  setState("tabs", (list) => [...list, tab]);
  activateTab(tab.id);
  return tab;
}

/**
 * Opens a query and runs it, e.g. to browse a table. A tab of the connection
 * already holding the same SQL is reused if it runs in the default database,
 * which is what the query was written for.
 */
export async function openAndRun(sql: string, connectionId: number) {
  const driver = connectionById(connectionId)?.driver;
  if (!driver) return;
  const open = state.tabs.find((t) => t.connectionId === connectionId && !t.database && sameSql(t.content, sql));
  const tab = open ?? (await newTab(connectionId, sql.trimEnd().endsWith(";") ? sql : `${sql};`));
  if (!tab) return;
  activateTab(tab.id);
  await run(tab.id, { statements: splitSql(tab.content, driver), source: tab.content.trim() });
}

export async function closeTab(id: number) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  if (!(await confirmDiscardEdits([tab]))) return;
  if (!(await confirmRollback([tab], t().transaction.actionClose))) return;
  const siblings = connectionTabs(tab.connectionId);
  const index = siblings.indexOf(tab);

  await api.tabs.remove(id);
  forgetTab(id);
  setState("tabs", (list) => list.filter((t) => t.id !== id));

  const remaining = siblings.filter((t) => t.id !== id);
  if (remaining.length === 0) await newTab(tab.connectionId);
  else if (state.activeTabs[tab.connectionId] === id) activateTab(remaining[Math.min(index, remaining.length - 1)].id);
}

/** Closes every tab of a connection (the selected one by default), then opens a fresh one. */
export async function closeAllTabs(connectionId = state.selectedConnectionId) {
  if (connectionId) await closeTabsOf(connectionId, t().transaction.actionCloseAll);
}

/** Closes the tabs of a connection other than `id` (the active tab by default). */
export async function closeOtherTabs(id = activeTab()?.id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (tab) await closeTabsOf(tab.connectionId, t().transaction.actionCloseOthers, tab.id);
}

/**
 * Closes the tabs of a connection except `keep`, opening a fresh tab if none
 * is left. Tabs the server failed to delete stay open.
 */
async function closeTabsOf(connectionId: number, action: string, keep?: number) {
  const tabs = connectionTabs(connectionId).filter((tab) => tab.id !== keep);
  if (tabs.length === 0) return;
  if (!(await confirmDiscardEdits(tabs))) return;
  if (!(await confirmRollback(tabs, action))) return;

  const results = await Promise.allSettled(tabs.map((tab) => api.tabs.remove(tab.id)));
  const closed = new Set(tabs.filter((_, i) => results[i].status === "fulfilled").map((tab) => tab.id));
  for (const id of closed) forgetTab(id);
  setState("tabs", (list) => list.filter((t) => !closed.has(t.id)));

  const remaining = connectionTabs(connectionId);
  if (remaining.length === 0) await newTab(connectionId);
  else if (closed.has(state.activeTabs[connectionId]))
    activateTab((remaining.find((tab) => tab.id === keep) ?? remaining[0]).id);

  const failure = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failure) throw failure.reason;
}

/** Drops what is kept in memory for a tab that is going away. */
function forgetTab(id: number) {
  clearTimeout(pendingSaves.get(id));
  pendingSaves.delete(id);
  setRun(id, undefined);
  setTransaction(id, undefined);
  forgetDrafts(id);
}

export function renameTab(id: number, title: string) {
  title = title.trim();
  if (!title) return;
  setState("tabs", (t) => t.id === id, "title", title);
  api.tabs.update(id, { title }).catch(reportError);
}

/** Chooses the database (MySQL) or schema (PostgreSQL) the tab's queries run in. */
export function setTabDatabase(id: number, database: string) {
  setState("tabs", (t) => t.id === id, "database", database);
  api.tabs.update(id, { database }).catch(reportError);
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

// Either language's default, so tabs named before a language switch count too.
const DEFAULT_TITLE = /^(?:查询|Query) (\d+)$/;

/** Whether a tab still has the title it was created with ("Query N"). */
export const hasDefaultTitle = (tab: Tab) => DEFAULT_TITLE.test(tab.title);

function nextTabTitle(connectionId: number): string {
  const numbers = connectionTabs(connectionId).map((tab) => Number(DEFAULT_TITLE.exec(tab.title)?.[1] ?? 0));
  return t().tabs.defaultTitle(Math.max(0, ...numbers) + 1);
}

// --- settings ---------------------------------------------------------------

export async function saveSettings(settings: Settings) {
  setState("settings", await api.settings.put(settings));
  applyLanguage(state.settings.language);
}
