import { createSignal } from "solid-js";
import type { Tab } from "../../api/types";
import { connectionById, run } from "../../state/app";
import { loadHistory } from "../../state/history";
import { toast } from "../../state/toast";
import { editor, sidebarView } from "../../state/ui";
import { SqlEditor } from "../editor/SqlEditor";
import { ResultsPanel } from "../results/ResultsPanel";
import { Toolbar } from "./Toolbar";
import styles from "./Workspace.module.css";

const SPLIT_KEY = "dbweb.split";

export function Workspace(props: { tab: Tab }) {
  const connection = () => connectionById(props.tab.connectionId);
  const [split, setSplit] = createSignal(Number(localStorage.getItem(SPLIT_KEY)) || 0.45);
  let container!: HTMLDivElement;

  const runScope = async (scope: "current" | "all") => {
    if (!connection()) {
      toast("请先为这个标签页选择一个连接");
      return;
    }
    const statements = editor()?.statements(scope) ?? [];
    if (statements.length === 0) {
      toast("没有可执行的语句");
      return;
    }
    await run(props.tab.id, statements);
    if (sidebarView() === "history") loadHistory();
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

  return (
    <div class={styles.workspace}>
      <Toolbar tab={props.tab} connection={connection()} onRun={runScope} />
      <div ref={container} class={styles.split} style={{ "grid-template-rows": `${split() * 100}% auto 1fr` }}>
        <div class={styles.editorPane}>
          <SqlEditor tabId={props.tab.id} driver={connection()?.driver ?? "postgres"} onRun={runScope} />
        </div>
        <div
          class={styles.handle}
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整编辑器与结果区高度"
          onPointerDown={startResize}
        />
        <div class={styles.resultsPane}>
          <ResultsPanel tabId={props.tab.id} />
        </div>
      </div>
    </div>
  );
}
