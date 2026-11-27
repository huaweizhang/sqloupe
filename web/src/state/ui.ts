import { createSignal } from "solid-js";
import type { Connection } from "../api/types";
import type { Script } from "../lib/split-sql";

/** What the rest of the UI may ask of the SQL editor. */
export interface EditorHandle {
  /** What to run: the selection, else the statement at the cursor; or everything. */
  script(scope: "current" | "all"): Script;
}

export const [editor, setEditor] = createSignal<EditorHandle>();

/** `undefined` = closed, `null` = creating a new connection. */
export const [editingConnection, setEditingConnection] = createSignal<Connection | null | undefined>();

export const [settingsOpen, setSettingsOpen] = createSignal(false);
