import { createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { api, ApiError, type ChatRequest } from "../api/client";
import type { AIConfig, AIMessage, Catalog, ChatEvent, Knowledge, ToolCall, Usage } from "../api/types";
import { lang, t } from "../i18n";
import {
  asksAcrossDatabases,
  connectionsContext,
  databaseContext,
  scopeCatalog,
  userContent,
  type LastError,
} from "../lib/ai-context";
import {
  confirmedContent,
  entriesInScope,
  KNOWLEDGE_TOOLS,
  layoutKnowledge,
  runKnowledgeTool,
  staleNotice,
} from "../lib/ai-knowledge";
import {
  connectionCatalogFailure,
  connectionFailure,
  ERROR_PREFIX,
  explainSql,
  NAMES_MISSING,
  runTool,
  SCHEMA_TOOLS,
  toolLabel,
  type ToolEnv,
  type ToolOutcome,
} from "../lib/ai-tools";
import { readSse } from "../lib/sse";
import { addUsage, type TurnUsage } from "../lib/usage";
import { applyEditorChange, editorSnapshot } from "../components/editor/SqlEditor";
import { connectionById, onRunFinished, runOf, state } from "./app";
import { catalogOf, loadCatalog } from "./catalog";
import { deleteKnowledge, knowledgeOf, loadKnowledge, saveKnowledge } from "./knowledge";
import { errorMessage } from "./toast";
import { toggleChat } from "./ui";

export type { TurnUsage };

export type ToolPart = {
  kind: "tool";
  key: string;
  name: string;
  status: "running" | "ok" | "warn" | "error";
  note: string;
};
export type ChatPart = { kind: "text"; text: string } | ToolPart;

export interface ChatTurn {
  role: "user" | "assistant";
  /** The user's words. */
  text?: string;
  /** The assistant's text and tool calls, in order. */
  parts?: ChatPart[];
  streaming?: boolean;
  error?: string;
  stopped?: boolean;
  /** Tokens of the reply's requests, while the page is open; absent if the gateway did not say. */
  usage?: TurnUsage;
}

/** A result the user attached to the next message. */
export interface Attachment {
  /** What the model gets. */
  content: string;
  /** What the chip says. */
  label: string;
}

interface Chat {
  loaded: boolean;
  turns: ChatTurn[];
  busy: boolean;
  draft: string;
  /** A request that failed before anything was kept (not configured, busy, network). */
  error?: string;
  /** The AI wrote to the editor since the user last confirmed or dismissed a result. */
  wrote?: boolean;
  /** A successful run of the AI's SQL, waiting for the user to say whether it was right. */
  confirm?: Confirmation;
  /** Goes with the next message only, then is dropped. */
  attachment?: Attachment;
}

export interface Confirmation {
  /** The statements as run. */
  sql: string;
  /** Where they ran. */
  database: string;
}

const [chats, setChats] = createStore<Record<number, Chat>>({});
const controllers = new Map<number, AbortController>();

export const [aiConfig, setAIConfig] = createSignal<AIConfig>();

export async function loadAIConfig() {
  setAIConfig(await api.ai.config());
}

const emptyChat = (): Chat => ({ loaded: false, turns: [], busy: false, draft: "" });

export const chatOf = (tabId: number): Chat => chats[tabId] ?? emptyChat();

function ensure(tabId: number) {
  if (!chats[tabId]) setChats(tabId, emptyChat());
}

export function setDraft(tabId: number, draft: string) {
  ensure(tabId);
  setChats(tabId, "draft", draft);
}

/** Loads a tab's chat from the server the first time it is shown. */
export async function loadChat(tabId: number) {
  ensure(tabId);
  if (chats[tabId].loaded || chats[tabId].busy) return;
  const messages = await api.ai.messages(tabId);
  if (chats[tabId].busy) return; // a message was sent meanwhile; it reloads nothing
  setChats(tabId, { loaded: true, turns: turnsFrom(messages) });
}

/** Rebuilds the chat as shown from the stored messages. */
export function turnsFrom(messages: AIMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  const tools = new Map<string, ToolPart>();
  for (const m of messages) {
    if (m.role === "user") {
      turns.push({ role: "user", text: m.display ?? m.content });
      continue;
    }
    if (m.role === "tool") {
      const part = tools.get(m.toolCallId ?? "");
      if (part) {
        part.status = m.content.startsWith(ERROR_PREFIX) ? "error" : m.content.includes(NAMES_MISSING) ? "warn" : "ok";
        part.note = part.status === "error" ? t().tools.failed(toolLabel(part.name)) : doneNote(part.name, m.content);
      }
      continue;
    }
    let turn = turns.at(-1);
    if (turn?.role !== "assistant") {
      turn = { role: "assistant", parts: [] };
      turns.push(turn);
    }
    if (m.content) turn.parts!.push({ kind: "text", text: m.content });
    for (const call of m.toolCalls ?? []) {
      // Until its result shows up, a call counts as never run.
      const name = call.function.name;
      const part: ToolPart = {
        kind: "tool",
        key: call.id,
        name,
        status: "error",
        note: t().tools.notRun(toolLabel(name)),
      };
      tools.set(call.id, part);
      turn.parts!.push(part);
    }
  }
  return turns;
}

/**
 * A short note for a finished tool call of a reloaded chat. Only the result
 * the model saw is stored, and it is in Chinese: its first line is the note
 * in Chinese, while English shows the tool's name.
 */
function doneNote(name: string, result: string): string {
  if (name !== "write_sql" && name !== "edit_sql") return toolLabel(name);
  const missing = result.includes(NAMES_MISSING) ? t().tools.someNamesMissing : "";
  return (lang() === "zh" ? result.split("\n")[0].replace(/。$/, "") : toolLabel(name)) + missing;
}

// Requests to the model per message. A large database takes a search, a look
// at the candidates, the write and maybe a fix after the name check.
const MAX_ROUNDS = 64;

/**
 * Sends a message about a tab and plays the reply: streamed text, and tool
 * calls run here (they write to the tab's editor or read its catalog), with
 * their results sent back until the model answers without calling a tool.
 */
export async function sendMessage(tabId: number, text: string, confirmed?: Confirmation) {
  const tab = state.tabs.find((t) => t.id === tabId);
  const conn = connectionById(tab?.connectionId);
  if (!tab || !conn || !text.trim()) return;
  ensure(tabId);
  if (chats[tabId].busy) return;

  // A confirmation is sent for the user, who may be typing something else.
  const attachment = confirmed ? undefined : chats[tabId].attachment;
  const content = confirmed
    ? confirmedContent(confirmed.sql, confirmed.database)
    : userContent(text, editorSnapshot(tabId), lastErrorOf(tabId), attachment?.content);

  const controller = new AbortController();
  controllers.set(tabId, controller);
  setChats(
    tabId,
    produce((chat) => {
      chat.busy = true;
      chat.error = undefined;
      if (!confirmed) {
        chat.draft = "";
        chat.attachment = undefined;
      }
      chat.confirm = undefined;
      if (confirmed) chat.wrote = false;
      chat.turns.push({ role: "user", text }, { role: "assistant", parts: [], streaming: true });
    }),
  );
  const turnIndex = chats[tabId].turns.length - 1;
  const edit = (fn: (turn: ChatTurn) => void) => setChats(tabId, "turns", turnIndex, produce(fn));

  // The first request failed and the server kept nothing: put the message
  // back in the input to be sent again.
  const takeBack = (error: string) =>
    setChats(
      tabId,
      produce((chat) => {
        chat.turns.splice(turnIndex - 1, 2);
        if (confirmed) {
          chat.confirm = confirmed;
          chat.wrote = true;
        } else {
          chat.draft = text;
          chat.attachment = attachment;
        }
        chat.error = error;
      }),
    );

  let round = 0;
  try {
    // The tools search and check against the catalog: without it the model
    // can only guess, so wait for it, and stop if it cannot be had.
    if (!catalogOf(conn.id)?.catalog) await loadCatalog(conn.id);
    const loaded = catalogOf(conn.id);
    if (!loaded?.catalog) {
      takeBack(t().chat.catalogMissing(loaded?.error ?? ""));
      return;
    }
    const scope = scopeOf(tabId, loaded.catalog);
    const context = scope
      ? databaseContext(
          conn.driver,
          scopeCatalog(loaded.catalog, scope),
          tab.database,
          loaded.catalog.schemas.map((s) => s.name).filter((n) => n !== scope),
        )
      : databaseContext(conn.driver, loaded.catalog, tab.database);
    // Fresh each time: another tab may have changed it. The model may change
    // it during the reply, so it is laid out again for every request.
    await loadKnowledge(conn.id).catch(() => undefined);
    const all = loaded.catalog;
    const knowledge = () => layoutKnowledge(knowledgeFor(conn.id, all, scope), text, catalogOf(conn.id)?.catalog);
    const connections = connectionsContext(state.connections, conn.id);
    let body: ChatRequest = { message: { text, content }, context, knowledge: knowledge(), connections };
    for (; ; round++) {
      const res = await api.ai.chat(tabId, body, controller.signal);
      const reply = await playReply(res, round, edit);
      if (reply.usage) edit((turn) => (turn.usage = addUsage(turn.usage, reply.usage!)));
      if (reply.error) {
        // On the first request, text may have streamed before the error; the
        // server kept none of it.
        if (round === 0) takeBack(reply.error);
        else edit((turn) => (turn.error = reply.error));
        return;
      }
      const calls = reply.toolCalls ?? [];
      if (calls.length === 0) return;
      if (round + 1 >= MAX_ROUNDS) {
        edit((turn) => (turn.error = t().chat.tooManyRounds(MAX_ROUNDS)));
        return;
      }
      // In order: a later call may depend on an earlier one (edit after write).
      const results: { id: string; content: string }[] = [];
      for (const [index, call] of calls.entries())
        results.push(await runToolCall(tabId, call, `${round}:${index}`, edit, controller.signal));
      body = { toolResults: results, context, knowledge: knowledge(), connections };
    }
  } catch (e) {
    if (controller.signal.aborted) {
      edit((turn) => (turn.stopped = true));
    } else if (round === 0 && e instanceof ApiError) {
      takeBack(e.message); // refused before anything was kept
    } else {
      edit((turn) => (turn.error = errorMessage(e)));
    }
  } finally {
    controllers.delete(tabId);
    if (chats[tabId].turns[turnIndex]?.role === "assistant")
      edit((turn) => {
        turn.streaming = false;
        // Calls announced while streaming but never run.
        for (const p of turn.parts ?? [])
          if (p.kind === "tool" && p.status === "running")
            Object.assign(p, { status: "error", note: t().tools.notRun(toolLabel(p.name)) });
      });
    setChats(tabId, "busy", false);
  }
}

type Edit = (fn: (turn: ChatTurn) => void) => void;

type ReplyOutcome = { toolCalls?: ToolCall[]; error?: string; usage?: Usage };

/** Shows a reply as it streams in; returns its tool calls, or the error it ended with. */
async function playReply(res: Response, round: number, edit: Edit): Promise<ReplyOutcome> {
  let outcome: ReplyOutcome | undefined;
  await readSse(res.body!, (data) => {
    let ev: ChatEvent;
    try {
      ev = JSON.parse(data) as ChatEvent;
    } catch {
      return;
    }
    if (ev.type === "delta") {
      if (ev.text) {
        const piece = ev.text;
        edit((t) => {
          const last = t.parts!.at(-1);
          if (last?.kind === "text") last.text += piece;
          else t.parts!.push({ kind: "text", text: piece });
        });
      }
      if (ev.tool?.name) {
        const key = `${round}:${ev.tool.index}`;
        const name = ev.tool.name;
        edit((turn) => {
          if (!turn.parts!.some((p) => p.kind === "tool" && p.key === key))
            turn.parts!.push({ kind: "tool", key, name, status: "running", note: t().tools.running(toolLabel(name)) });
        });
      }
    } else if (ev.type === "done") {
      outcome = { toolCalls: ev.toolCalls, usage: ev.usage };
    } else if (ev.type === "error") {
      outcome = { error: ev.message };
    }
  });
  return outcome ?? { error: t().chat.connectionLost };
}

async function runToolCall(
  tabId: number,
  call: ToolCall,
  key: string,
  edit: Edit,
  signal: AbortSignal,
): Promise<{ id: string; content: string }> {
  const tab = state.tabs.find((t) => t.id === tabId);
  const catalog = catalogOf(tab?.connectionId)?.catalog;
  const scope = catalog ? scopeOf(tabId, catalog) : undefined;
  const name = call.function.name;
  const args = parseArgs(call.function.arguments);
  const other = SCHEMA_TOOLS.has(name) && typeof args.connection === "string" ? args.connection.trim() : "";
  let outcome: ToolOutcome;
  if (KNOWLEDGE_TOOLS.has(name) && tab?.connectionId) {
    const connectionId = tab.connectionId;
    outcome = await runKnowledgeTool(name, args, {
      entries: knowledgeOf(connectionId) ?? [],
      catalog,
      save: (input) => saveKnowledge(connectionId, input),
      remove: (id) => deleteKnowledge(connectionId, id),
    });
  } else if (name === "explain_sql" && tab) {
    outcome = await explainSql(call.function.arguments, (sql) => api.tabs.explain(tab.id, sql, tab.database));
  } else if (other && other !== connectionById(tab?.connectionId)?.name) {
    outcome = await runOnConnection(name, call.function.arguments, other, tabId, signal);
  } else {
    const env: ToolEnv = {
      driver: connectionById(tab?.connectionId)?.driver ?? "postgres",
      editor: editorSnapshot(tabId),
      catalog: catalog && scope ? scopeCatalog(catalog, scope) : catalog,
      defaultSchema: tab?.database || catalog?.defaultSchema || "",
      ...(catalog && scope && { scope: { name: scope, all: catalog } }),
      connection: namedConnection,
    };
    outcome = runTool(name, call.function.arguments, env);
    // A cross-database script is checked against the catalogs of the
    // connections it names: load those missing and check again.
    if (outcome.needs) {
      for (const needed of outcome.needs) {
        const c = state.connections.find((c) => c.name === needed);
        if (c && !catalogOf(c.id)?.catalog) await untilAborted(loadCatalog(c.id), signal);
      }
      // The user may have typed while they loaded.
      outcome = runTool(name, call.function.arguments, { ...env, editor: editorSnapshot(tabId) });
    }
  }
  // A rewrite is selected, ready to run; a small edit inside a statement is not
  // (⌘↵ would run just the edited words).
  if (outcome.change) {
    applyEditorChange(tabId, outcome.change, name === "write_sql");
    setChats(tabId, "wrote", true);
    const entries = catalog && tab?.connectionId ? knowledgeFor(tab.connectionId, catalog, scope) : [];
    outcome = { ...outcome, result: outcome.result + staleNotice(entries, catalog) };
  }
  edit((t) => {
    const status = !outcome.ok ? "error" : outcome.warning ? "warn" : "ok";
    const existing = t.parts!.find((p): p is ToolPart => p.kind === "tool" && p.key === key);
    if (existing) Object.assign(existing, { status, note: outcome.note });
    else t.parts!.push({ kind: "tool", key, name, status, note: outcome.note });
  });
  return { id: call.id, content: outcome.result };
}

/** A saved connection by name, as a step of a cross-database script names it. */
function namedConnection(name: string) {
  const c = state.connections.find((c) => c.name === name);
  return c && { driver: c.driver, catalog: catalogOf(c.id)?.catalog };
}

/**
 * Runs a tool that reads a catalog on another saved connection, named by the
 * model: its whole catalog, loading it if needed (which connects to it).
 */
async function runOnConnection(
  tool: string,
  rawArgs: string,
  name: string,
  tabId: number,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  const matches = state.connections.filter((c) => c.name === name);
  if (matches.length !== 1)
    return connectionFailure(
      tool,
      name,
      state.connections.map((c) => c.name),
      matches.length > 1,
    );
  const conn = matches[0];
  if (!catalogOf(conn.id)?.catalog) await untilAborted(loadCatalog(conn.id), signal);
  const loaded = catalogOf(conn.id);
  if (!loaded?.catalog) return connectionCatalogFailure(tool, name, loaded?.error ?? "");
  const outcome = runTool(tool, rawArgs, {
    driver: conn.driver,
    editor: editorSnapshot(tabId),
    catalog: loaded.catalog,
    defaultSchema: loaded.catalog.defaultSchema,
  });
  return { ...outcome, note: t().tools.onConnection(name, outcome.note) };
}

/** Waits for `promise`, unless the user stops the reply first. */
function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException("Stopped", "AbortError"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      () => resolve(),
      () => resolve(),
    );
  });
}

/**
 * The database a tab's chat is kept to: the one selected on the tab, unless
 * the user asked to look across databases somewhere in the chat.
 */
function scopeOf(tabId: number, catalog: Catalog): string | undefined {
  const selected = state.tabs.find((t) => t.id === tabId)?.database;
  if (!selected || !catalog.schemas.some((s) => s.name === selected)) return undefined;
  const asked = (chats[tabId]?.turns ?? []).filter((t) => t.role === "user").map((t) => t.text ?? "");
  return asksAcrossDatabases(asked, catalog, selected) ? undefined : selected;
}

function knowledgeFor(connectionId: number, catalog: Catalog, scope: string | undefined): Knowledge[] {
  const entries = knowledgeOf(connectionId) ?? [];
  return scope ? entriesInScope(entries, catalog, scope) : entries;
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// After the AI wrote SQL, a successful run asks the user whether the result
// is right; a yes has the AI file what it learned.
onRunFinished((tabId, run) => {
  const chat = chats[tabId];
  // COMMIT or ROLLBACK from the toolbar is not a run of the AI's SQL: it
  // neither asks nor replaces a question already waiting.
  if (run.detached) return;
  // Asked even while the AI is still answering; the card shows once it is done.
  if (!chat?.wrote || !aiConfig()?.hasKey) return;
  // The knowledge base is the connection's own: a cross-database script,
  // which reads other connections, is not filed there.
  if (run.status !== "ok" || run.cross) {
    setChats(tabId, "confirm", undefined);
    return;
  }
  const tab = state.tabs.find((t) => t.id === tabId);
  const database = tab?.database || catalogOf(tab?.connectionId)?.catalog?.defaultSchema || "";
  setChats(tabId, "confirm", { sql: run.statements.map((s) => s.text + ";").join("\n"), database });
});

/** The user says the result was right: the AI files what it learned. */
export function confirmResult(tabId: number) {
  const confirm = chats[tabId]?.confirm;
  if (confirm) void sendMessage(tabId, t().chat.confirmSent, confirm);
}

/** The user says the result was wrong, or does not want to say. */
export function dismissConfirm(tabId: number) {
  if (chats[tabId]) setChats(tabId, "confirm", undefined);
}

/** Attaches a result to the tab's next message and opens the chat to write it. */
export function attachResult(tabId: number, attachment: Attachment) {
  ensure(tabId);
  setChats(tabId, "attachment", attachment);
  toggleChat(true);
}

export function removeAttachment(tabId: number) {
  if (chats[tabId]) setChats(tabId, "attachment", undefined);
}

export function stopChat(tabId: number) {
  controllers.get(tabId)?.abort();
}

export async function clearChat(tabId: number) {
  await api.ai.clear(tabId);
  setChats(tabId, { turns: [], error: undefined, confirm: undefined, wrote: false });
}

export function dismissChatError(tabId: number) {
  if (chats[tabId]) setChats(tabId, "error", undefined);
}

/** The error of the tab's last run, which the model gets to see. */
function lastErrorOf(tabId: number): LastError | undefined {
  const run = runOf(tabId);
  if (run?.status !== "error") return undefined;
  const message = run.batch?.error?.message ?? run.failure;
  if (!message) return undefined;
  return { message, statement: run.statements[run.batch?.errorStatement ?? -1]?.text };
}
