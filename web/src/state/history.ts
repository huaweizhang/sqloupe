import { createSignal } from "solid-js";
import { api } from "../api/client";
import type { HistoryEntry } from "../api/types";
import { reportError } from "./toast";

const PAGE = 100;

const [entries, setEntries] = createSignal<HistoryEntry[]>([]);
const [hasMore, setHasMore] = createSignal(false);
const [loading, setLoading] = createSignal(false);

export { entries as historyEntries, hasMore as historyHasMore, loading as historyLoading };

/** What the list shows: a connection's runs (or all, with none) matching a search. */
export interface HistoryQuery {
  connectionId?: number;
  search: string;
}

// Answers to an older query are dropped when a newer one was sent meanwhile.
let generation = 0;

/** Loads from the newest entry, or appends the next page when `more` is set. */
export async function loadHistory(query: HistoryQuery, more = false) {
  const mine = ++generation;
  setLoading(true);
  try {
    const before = more ? entries().at(-1)?.id : undefined;
    const page = await api.history.list({ connectionId: query.connectionId, q: query.search, before, limit: PAGE });
    if (mine !== generation) return;
    setEntries((list) => (more ? [...list, ...page] : page));
    setHasMore(page.length === PAGE);
  } catch (e) {
    reportError(e);
  } finally {
    if (mine === generation) setLoading(false);
  }
}

export async function deleteHistoryEntry(id: number) {
  await api.history.remove(id);
  setEntries((list) => list.filter((e) => e.id !== id));
}

/** Clears one connection's history, or every connection's without an id. */
export async function clearHistory(connectionId?: number) {
  await api.history.clear(connectionId);
  generation++;
  setEntries([]);
  setHasMore(false);
}
