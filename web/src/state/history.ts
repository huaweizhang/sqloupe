import { createSignal } from "solid-js";
import { api } from "../api/client";
import type { HistoryEntry } from "../api/types";
import { reportError } from "./toast";

const PAGE = 100;

const [entries, setEntries] = createSignal<HistoryEntry[]>([]);
const [search, setSearch] = createSignal("");
const [hasMore, setHasMore] = createSignal(false);
const [loading, setLoading] = createSignal(false);

export { entries as historyEntries, hasMore as historyHasMore, loading as historyLoading, search as historySearch };

/** Reloads from the newest entry, or appends the next page when `more` is set. */
export async function loadHistory(more = false) {
  setLoading(true);
  try {
    const before = more ? entries().at(-1)?.id : undefined;
    const page = await api.history.list({ q: search(), before, limit: PAGE });
    setEntries((list) => (more ? [...list, ...page] : page));
    setHasMore(page.length === PAGE);
  } catch (e) {
    reportError(e);
  } finally {
    setLoading(false);
  }
}

export function searchHistory(q: string) {
  setSearch(q);
  loadHistory();
}

export async function clearHistory() {
  await api.history.clear();
  setEntries([]);
  setHasMore(false);
}
