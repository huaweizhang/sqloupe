import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import type { Connection, Tab } from "../../api/types";
import { run } from "../../state/app";
import { catalogOf, ensureCatalog } from "../../state/catalog";
import { toast } from "../../state/toast";
import { chatOpen, chatWidth, editor, saveChatWidth, setChatWidth, toggleChat } from "../../state/ui";
import { ChatPanel } from "../ai/ChatPanel";
import { SqlEditor } from "../editor/SqlEditor";
import { ResultsPanel } from "../results/ResultsPanel";
import { Toolbar } from "./Toolbar";
import { t } from "../../i18n";
import styles from "./Workspace.module.css";

const SPLIT_KEY = "sqloupe.split";

export function Workspace(props: { tab: Tab; connection: Connection }) {
  const catalog = () => catalogOf(props.connection.id)?.catalog;
  const [split, setSplit] = createSignal(Number(localStorage.getItem(SPLIT_KEY)) || 0.45);
  let container!: HTMLDivElement;
  let editorRow!: HTMLDivElement;

  // ⌘I anywhere (the editor handles it itself, overriding CodeMirror's own binding).
  const onKey = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "i" && !e.defaultPrevented) {
      e.preventDefault();
      toggleChat();
    }
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  // Tables and columns, for autocompletion and the database picker.
  createEffect(() => ensureCatalog(props.connection.id));

  const runScope = async (scope: "current" | "all") => {
    const script = editor()?.script(scope);
    if (script && "problem" in script) {
      toast(script.problem, "error");
      return;
    }
    if (!script?.statements.length) {
      toast(t().workspace.nothingToRun);
      return;
    }
    await run(props.tab.id, script);
  };

  const startResize = (e: PointerEvent) => {
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const onMove = (move: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      setSplit(Math.min(0.85, Math.max(0.12, (move.clientY - rect.top) / rect.height)));
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      localStorage.setItem(SPLIT_KEY, String(split()));
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp, { once: true });
  };

  const startChatResize = (e: PointerEvent) => {
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const onMove = (move: PointerEvent) => {
      const rect = editorRow.getBoundingClientRect();
      setChatWidth(Math.round(Math.min(rect.width - 240, Math.max(280, rect.right - move.clientX))));
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      saveChatWidth();
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp, { once: true });
  };

  return (
    <div class={styles.workspace}>
      <Toolbar tab={props.tab} connection={props.connection} onRun={runScope} />
      <div ref={container} class={styles.split} style={{ "grid-template-rows": `${split() * 100}% auto 1fr` }}>
        <div
          ref={editorRow}
          class={styles.editorPane}
          style={{ "grid-template-columns": chatOpen() ? `minmax(0, 1fr) auto ${chatWidth()}px` : "minmax(0, 1fr)" }}
        >
          <SqlEditor
            tabId={props.tab.id}
            driver={props.connection.driver}
            catalog={catalog()}
            defaultSchema={props.tab.database || catalog()?.defaultSchema}
            onRun={runScope}
          />
          <Show when={chatOpen()}>
            <div
              class={styles.vhandle}
              role="separator"
              aria-orientation="vertical"
              aria-label={t().workspace.resizeChat}
              onPointerDown={startChatResize}
            />
            <ChatPanel tab={props.tab} />
          </Show>
        </div>
        <div
          class={styles.handle}
          role="separator"
          aria-orientation="horizontal"
          aria-label={t().workspace.resizeResults}
          onPointerDown={startResize}
        />
        <div class={styles.resultsPane}>
          <ResultsPanel tabId={props.tab.id} />
        </div>
      </div>
    </div>
  );
}
