import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { MySQL, PostgreSQL, sql } from "@codemirror/lang-sql";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from "@codemirror/view";
import { createEffect, on, onCleanup, onMount } from "solid-js";
import type { Driver } from "../../api/types";
import { codePointToIndex, splitSql, statementAt, type Statement } from "../../lib/split-sql";
import { runOf, setTabContent, state, type Run } from "../../state/app";
import { setEditor } from "../../state/ui";
import { editorTheme } from "./theme";
import styles from "./SqlEditor.module.css";

interface SqlEditorProps {
  tabId: number;
  driver: Driver;
  onRun: (scope: "current" | "all") => void;
}

const dialects = { postgres: PostgreSQL, mysql: MySQL };
const language = new Compartment();

// One EditorState per tab, so undo history and selection survive tab switches.
const tabStates = new Map<number, EditorState>();
// Runs whose error has already been marked in the editor.
const markedRuns = new WeakSet<Run>();

export function SqlEditor(props: SqlEditorProps) {
  let host!: HTMLDivElement;
  let view: EditorView;
  let shownTab = props.tabId;

  const newState = (tabId: number) =>
    EditorState.create({
      doc: state.tabs.find((t) => t.id === tabId)?.content ?? "",
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ icons: false }),
        highlightActiveLine(),
        highlightSelectionMatches(),
        placeholder("输入 SQL…    ⌘↵ 运行当前语句   ⇧⌘↵ 运行全部"),
        language.of(sql({ dialect: dialects[props.driver] })),
        Prec.highest(
          keymap.of([
            { key: "Mod-Enter", run: () => (props.onRun("current"), true) },
            { key: "Shift-Mod-Enter", run: () => (props.onRun("all"), true) },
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
        EditorView.updateListener.of((update) => {
          if (update.docChanged) setTabContent(shownTab, update.state.doc.toString());
        }),
        editorTheme,
      ],
    });

  const statements = (scope: "current" | "all"): Statement[] => {
    const doc = view.state.doc.toString();
    const selection = view.state.selection.main;
    if (scope === "current" && !selection.empty) {
      const offset = selection.from;
      return splitSql(doc.slice(selection.from, selection.to), props.driver).map((s) => ({
        text: s.text,
        from: s.from + offset,
        to: s.to + offset,
      }));
    }
    const all = splitSql(doc, props.driver);
    if (scope === "all") return all;
    const current = statementAt(all, selection.head);
    return current ? [current] : [];
  };

  onMount(() => {
    view = new EditorView({ state: tabStates.get(props.tabId) ?? newState(props.tabId), parent: host });
    setEditor({
      statements,
      insert: (text) => {
        const { from, to } = view.state.selection.main;
        view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
        view.focus();
      },
      focus: () => view.focus(),
    });
    view.focus();
  });

  onCleanup(() => {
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
        // A saved state may predate a change of the tab's connection type.
        view.dispatch({ effects: language.reconfigure(sql({ dialect: dialects[props.driver] })) });
        view.focus();
      },
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => props.driver,
      (driver) => view.dispatch({ effects: language.reconfigure(sql({ dialect: dialects[driver] })) }),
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

  return <div ref={host} class={styles.editor} />;
}

function errorDiagnostics(run: Run, docLength: number): Diagnostic[] {
  const error = run.batch?.error;
  const statement = run.statements[run.batch?.errorStatement ?? -1];
  if (run.status !== "error" || !error || !statement) return [];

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
