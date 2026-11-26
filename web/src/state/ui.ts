import { createSignal } from "solid-js";
import type { Connection } from "../api/types";
import type { Statement } from "../lib/split-sql";

/** What the rest of the UI may ask of the SQL editor. */
export interface EditorHandle {
  /** Statements to run: the selection, else the statement at the cursor; or everything. */
  statements(scope: "current" | "all"): Statement[];
  insert(text: string): void;
  focus(): void;
}

export const [editor, setEditor] = createSignal<EditorHandle>();

export type SidebarView = "connections" | "history";
export const [sidebarView, setSidebarView] = createSignal<SidebarView>("connections");

/** `undefined` = closed, `null` = creating a new connection. */
export const [editingConnection, setEditingConnection] = createSignal<Connection | null | undefined>();

export const [settingsOpen, setSettingsOpen] = createSignal(false);
