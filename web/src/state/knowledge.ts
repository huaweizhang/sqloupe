import { createStore, reconcile } from "solid-js/store";
import { api } from "../api/client";
import type { Knowledge } from "../api/types";
import { connectionById, reloadConnections } from "./app";

// Knowledge bases, once loaded, by their own id: the connections sharing
// one read and change the same list.
const [entries, setEntries] = createStore<Record<number, Knowledge[]>>({});

const baseOf = (connectionId: number) => connectionById(connectionId)?.knowledgeBase;

export const knowledgeOf = (connectionId: number | null | undefined): Knowledge[] | undefined => {
  const base = connectionId ? baseOf(connectionId) : undefined;
  return base ? entries[base] : undefined;
};

/** Changes the loaded entries of the base a connection uses. */
function update(connectionId: number, fn: (list: Knowledge[]) => Knowledge[]) {
  const base = baseOf(connectionId);
  if (base) setEntries(base, reconcile(fn(entries[base] ?? [])));
}

/** Loads (or reloads) the knowledge base a connection uses. */
export async function loadKnowledge(connectionId: number): Promise<Knowledge[]> {
  const base = baseOf(connectionId);
  const list = await api.ai.knowledge(connectionId);
  // Unless the connection moved to another base while the request was out.
  if (baseOf(connectionId) === base) update(connectionId, () => list);
  return list;
}

export async function saveKnowledge(
  connectionId: number,
  input: { id?: number; topic: string; content: string },
): Promise<Knowledge> {
  const saved = await api.ai.saveKnowledge(connectionId, input);
  update(connectionId, (list) =>
    list.some((k) => k.id === saved.id) ? list.map((k) => (k.id === saved.id ? saved : k)) : [...list, saved],
  );
  return saved;
}

export async function deleteKnowledge(connectionId: number, id: number): Promise<void> {
  await api.ai.deleteKnowledge(connectionId, id);
  update(connectionId, (list) => list.filter((k) => k.id !== id));
}

/**
 * Makes a connection share the knowledge base that `withId` uses: the two
 * bases become one. With null it leaves the shared base, taking a copy.
 * Open sessions are left alone, unlike when a connection is saved.
 */
export async function shareKnowledge(connectionId: number, withId: number | null): Promise<void> {
  await api.connections.shareKnowledge(connectionId, withId);
  await reloadConnections();
  await loadKnowledge(connectionId);
}
