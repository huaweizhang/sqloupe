import { createStore, reconcile } from "solid-js/store";
import { api } from "../api/client";
import type { Knowledge } from "../api/types";

// Per connection id: the knowledge base, once loaded.
const [entries, setEntries] = createStore<Record<number, Knowledge[]>>({});

export const knowledgeOf = (connectionId: number | null | undefined): Knowledge[] | undefined =>
  connectionId ? entries[connectionId] : undefined;

/** Loads (or reloads) a connection's knowledge base. */
export async function loadKnowledge(connectionId: number): Promise<Knowledge[]> {
  const list = await api.ai.knowledge(connectionId);
  setEntries(connectionId, reconcile(list));
  return list;
}

export async function saveKnowledge(
  connectionId: number,
  input: { id?: number; topic: string; content: string },
): Promise<Knowledge> {
  const saved = await api.ai.saveKnowledge(connectionId, input);
  const list = entries[connectionId] ?? [];
  setEntries(
    connectionId,
    list.some((k) => k.id === saved.id) ? list.map((k) => (k.id === saved.id ? saved : k)) : [...list, saved],
  );
  return saved;
}

export async function deleteKnowledge(connectionId: number, id: number): Promise<void> {
  await api.ai.deleteKnowledge(connectionId, id);
  setEntries(
    connectionId,
    (entries[connectionId] ?? []).filter((k) => k.id !== id),
  );
}
