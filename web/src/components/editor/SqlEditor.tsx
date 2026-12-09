import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Prec, type TransactionSpec } from "@codemirror/state";
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from "@codemirror/view";
import { createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import type { Catalog, Driver } from "../../api/types";
import {
  codePointToIndex,
  delimiterAt,
  offsetStatement,
  splitSql,
  statementAt,
  statementSource,
  withDelimiter,
  type Script,
} from "../../lib/split-sql";
import { lang, t } from "../../i18n";
import type { EditorSnapshot } from "../../lib/ai-context";
import { applyChange, type EditorChange } from "../../lib/ai-tools";
import { isCrossScript, parseCross } from "../../lib/cross-sql";
import { baseName, formatSize, MAX_TEXT_FILE_BYTES, readTextFile } from "../../lib/text-file";
import { hasDefaultTitle, renameTab, runOf, setTabContent, state, type Run } from "../../state/app";
import { reportError } from "../../state/toast";
import { setEditor, toggleChat } from "../../state/ui";
import { sqlLanguage } from "./language";
import { editorTheme } from "./theme";
import styles from "./SqlEditor.module.css";

interface SqlEditorProps {
  tabId: number;
  driver: Driver;
  /** Tables and columns to autocomplete, once loaded. */
  catalog?: Catalog;
  /** The schema whose tables complete without a prefix: the tab's choice, else the server's default. */
  defaultSchema?: string;
  onRun: (scope: "current" | "all") => void;
}

const language = new Compartment();
// Reconfigured on a language switch: CodeMirror reads the text only once.
const hint = new Compartment();
const hintText = () => placeholder(t().editor.placeholder);

// One EditorState per tab, so undo history and selection survive tab switches.
const tabStates = new Map<number, EditorState>();
// Runs whose error has already been marked in the editor.
const markedRuns = new WeakSet<Run>();
// The editor on screen and the tab it shows.
let live: { view: EditorView; tabId: number } | undefined;

/** The text, selection and cursor of a tab's editor, whether or not it is on screen. */
export function editorSnapshot(tabId: number): EditorSnapshot {
  const editorState = live?.tabId === tabId ? live.view.state : tabStates.get(tabId);
  if (editorState) {
    const { from, to, head } = editorState.selection.main;
    return { doc: editorState.doc.toString(), from, to, head };
  }
  const doc = state.tabs.find((t) => t.id === tabId)?.content ?? "";
  return { doc, from: doc.length, to: doc.length, head: doc.length };
}

/**
 * Applies a change made by the AI to a tab's editor. It is one undo step of
 * its own, also when the tab is not on screen. `select` selects the new text
 * (whole statements, so that ⌘↵ runs them); otherwise the cursor goes after it.
 */
export function applyEditorChange(tabId: number, change: EditorChange, select: boolean) {
  const end = change.from + change.insert.length;
  const spec: TransactionSpec = {
    changes: change,
    selection: select ? { anchor: change.from, head: end } : { anchor: end },
    annotations: isolateHistory.of("full"),
    userEvent: "input.ai",
    scrollIntoView: true,
  };
  if (live?.tabId === tabId) {
    live.view.dispatch(spec); // the update listener saves the content
    return;
  }
  const saved = tabStates.get(tabId);
  if (saved) {
    const next = saved.update(spec).state;
    tabStates.set(tabId, next);
    setTabContent(tabId, next.doc.toString());
    return;
  }
  // Never opened since the page loaded: its editor is built from the content.
  setTabContent(tabId, applyChange(editorSnapshot(tabId).doc, change));
}

export function SqlEditor(props: SqlEditorProps) {
  let host!: HTMLDivElement;
  let view: EditorView;
  let shownTab = props.tabId;
  const [dropping, setDropping] = createSignal(false);

  const newState = (tabId: number) =>
    EditorState.create({
      doc: state.tabs.find((t) => t.id === tabId)?.content ?? "",
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        history(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ icons: false }),
        highlightActiveLine(),
        highlightSelectionMatches(),
        hint.of(hintText()),
        language.of(sqlLanguage(props.driver, props.catalog, props.defaultSchema)),
        Prec.highest(
          keymap.of([
            { key: "Mod-Enter", run: () => (props.onRun("current"), true) },
            { key: "Shift-Mod-Enter", run: () => (props.onRun("all"), true) },
            { key: "Mod-i", run: () => (toggleChat(), true) },
          ]),
        ),
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...completionKeymap,
          indentWithTab,
        ]),
        // Ahead of CodeMirror's own file drop, which reads only UTF-8 and
        // drops binary files silently.
        EditorView.domEventHandlers({
          drop: (event) => {
            if (!hasFiles(event)) return false;
            void insertFiles(event);
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) setTabContent(shownTab, update.state.doc.toString());
        }),
        editorTheme,
      ],
    });

  const script = (scope: "current" | "all"): Script | { problem: string } => {
    const doc = view.state.doc.toString();
    const { from, to, head, empty } = view.state.selection.main;
    if (isCrossScript(doc)) {
      const driverOf = (name: string) => state.connections.find((c) => c.name === name)?.driver;
      const parsed = parseCross(doc, driverOf, scope === "all" ? undefined : head);
      return "problem" in parsed ? { problem: t().cross.problem(parsed.problem) } : parsed.script;
    }
    // A piece of the document may sit under a DELIMITER set above it; history
    // then records that DELIMITER line too, so that the entry replays.
    if (scope === "current" && !empty) {
      const delimiter = delimiterAt(doc, from, props.driver);
      const selected = doc.slice(from, to);
      const statements = splitSql(selected, props.driver, delimiter).map((s) => offsetStatement(s, from));
      return { statements, source: withDelimiter(selected.trim(), delimiter) };
    }
    const all = splitSql(doc, props.driver);
    if (scope === "all") return { statements: all, source: doc.trim() };
    const current = statementAt(all, head);
    if (!current) return { statements: [], source: "" };
    const delimiter = delimiterAt(doc, current.source.from, props.driver);
    return { statements: [current], source: withDelimiter(statementSource(doc, current), delimiter) };
  };

  /** Inserts dropped files where they were dropped, and selects them. */
  const insertFiles = async (event: DragEvent) => {
    setDropping(false);
    const files = [...event.dataTransfer!.files];
    const tabId = shownTab;
    const total = files.reduce((sum, f) => sum + f.size, 0);
    if (total > MAX_TEXT_FILE_BYTES) {
      reportError(t().editor.tooBig(formatSize(total), formatSize(MAX_TEXT_FILE_BYTES)));
      return;
    }
    let texts: string[];
    try {
      texts = await Promise.all(files.map(readTextFile));
    } catch (e) {
      reportError(e);
      return;
    }
    if (shownTab !== tabId) return; // the user moved on to another tab meanwhile

    const wasEmpty = view.state.doc.length === 0;
    const pos = Math.min(view.posAtCoords({ x: event.clientX, y: event.clientY }, false), view.state.doc.length);
    const insert = texts.map((text) => (text.endsWith("\n") ? text : `${text}\n`)).join(files.length > 1 ? "\n" : "");
    // Decoding GBK grows it, and the tab may hold text already.
    const size = utf8Length(view.state.doc.toString()) + utf8Length(insert);
    if (size > MAX_TEXT_FILE_BYTES) {
      reportError(t().editor.dropTooBig(formatSize(size), formatSize(MAX_TEXT_FILE_BYTES)));
      return;
    }
    view.dispatch({
      changes: { from: pos, insert },
      selection: { anchor: pos, head: pos + insert.length },
      userEvent: "input.drop",
      scrollIntoView: true,
    });
    view.focus();

    const tab = state.tabs.find((t) => t.id === tabId);
    if (wasEmpty && files.length === 1 && tab && hasDefaultTitle(tab)) renameTab(tabId, baseName(files[0].name));
  };

  onMount(() => {
    view = new EditorView({ state: tabStates.get(props.tabId) ?? newState(props.tabId), parent: host });
    live = { view, tabId: props.tabId };

    // The gutter and padding are outside CodeMirror's content element, which
    // handles drops itself; accept files anywhere over the editor.
    host.addEventListener("dragover", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = "copy";
      setDropping(true);
    });
    host.addEventListener("dragleave", (event) => {
      if (!host.contains(event.relatedTarget as Node | null)) setDropping(false);
    });
    host.addEventListener("drop", (event) => {
      setDropping(false);
      if (!hasFiles(event) || event.defaultPrevented) return;
      event.preventDefault();
      void insertFiles(event);
    });
    setEditor({ script });
    view.focus();
  });

  onCleanup(() => {
    if (live?.view === view) live = undefined;
    tabStates.set(shownTab, view.state);
    setEditor(undefined);
    view.destroy();
  });

  // Swap documents when the active tab changes.
  createEffect(
    on(
      () => props.tabId,
      (tabId) => {
        tabStates.set(shownTab, view.state);
        shownTab = tabId;
        view.setState(tabStates.get(tabId) ?? newState(tabId));
        live = { view, tabId };
        // A saved state may predate a change of the tab's connection type.
        view.dispatch({
          effects: [
            language.reconfigure(sqlLanguage(props.driver, props.catalog, props.defaultSchema)),
            hint.reconfigure(hintText()),
          ],
        });
        view.focus();
      },
      { defer: true },
    ),
  );

  createEffect(
    on(
      // The language too: completion labels and the placeholder are translated.
      [() => props.driver, () => props.catalog, () => props.defaultSchema, lang],
      ([driver, catalog, defaultSchema]) =>
        view.dispatch({
          effects: [language.reconfigure(sqlLanguage(driver, catalog, defaultSchema)), hint.reconfigure(hintText())],
        }),
      { defer: true },
    ),
  );

  // Forget the saved state of tabs that were closed.
  createEffect(() => {
    const open = new Set(state.tabs.map((t) => t.id));
    for (const id of tabStates.keys()) if (!open.has(id)) tabStates.delete(id);
  });

  // Underline the failing statement (or the exact spot, when the server says).
  createEffect(() => {
    const run = runOf(props.tabId);
    if (!run || markedRuns.has(run)) return;
    markedRuns.add(run);
    view.dispatch(setDiagnostics(view.state, errorDiagnostics(run, view.state.doc.length)));
  });

  return <div ref={host} class={styles.editor} classList={{ [styles.dropping]: dropping() }} />;
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes("Files");

function errorDiagnostics(run: Run, docLength: number): Diagnostic[] {
  const error = run.batch?.error;
  const statement = run.statements[run.batch?.errorStatement ?? -1];
  if (run.status !== "error" || !error || !statement || run.detached) return [];

  let from = statement.from;
  let to = statement.to;
  if (error.position) {
    from = statement.from + codePointToIndex(statement.text, error.position);
    const token = /^[^\s,;()]+/.exec(statement.text.slice(from - statement.from));
    to = from + Math.max(1, token?.[0].length ?? 1);
  }
  // The document may have been edited while the query ran.
  from = Math.min(from, docLength);
  to = Math.min(Math.max(to, from), docLength);
  return [{ from, to, severity: "error", message: error.message }];
}
