import { createSignal } from "solid-js";
import type { Connection } from "../api/types";
import type { Script } from "../lib/split-sql";

/** What the rest of the UI may ask of the SQL editor. */
export interface EditorHandle {
  /**
   * What to run: the selection, else the statement at the cursor; or
   * everything. A cross-database script runs whole, or up to the step at
   * the cursor; `problem` says why it cannot run.
   */
  script(scope: "current" | "all"): Script | { problem: string };
}

export const [editor, setEditor] = createSignal<EditorHandle>();

/** `undefined` = closed, `null` = creating a new connection. */
export const [editingConnection, setEditingConnection] = createSignal<Connection | null | undefined>();

export const [settingsOpen, setSettingsOpen] = createSignal(false);

// The AI chat beside the editor: open or not, and its width, kept across reloads.
const CHAT_OPEN_KEY = "sqloupe.chat";
const CHAT_WIDTH_KEY = "sqloupe.chatWidth";
export const [chatOpen, setChatOpen] = createSignal(localStorage.getItem(CHAT_OPEN_KEY) === "1");
export const [chatWidth, setChatWidth] = createSignal(Number(localStorage.getItem(CHAT_WIDTH_KEY)) || 380);
/** Bumped to move focus into the chat input. */
export const [chatFocus, setChatFocus] = createSignal(0);

export function toggleChat(open = !chatOpen()) {
  setChatOpen(open);
  localStorage.setItem(CHAT_OPEN_KEY, open ? "1" : "0");
  if (open) setChatFocus((n) => n + 1);
}

export function saveChatWidth() {
  localStorage.setItem(CHAT_WIDTH_KEY, String(chatWidth()));
}
