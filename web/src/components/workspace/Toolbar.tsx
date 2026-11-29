import Lock from "lucide-solid/icons/lock";
import Play from "lucide-solid/icons/play";
import Sparkles from "lucide-solid/icons/sparkles";
import Square from "lucide-solid/icons/square";
import { createMemo, For, Show } from "solid-js";
import type { Connection, Tab } from "../../api/types";
import { cancelRun, runOf, setTabDatabase } from "../../state/app";
import { catalogOf } from "../../state/catalog";
import { chatOpen, toggleChat } from "../../state/ui";
import { Button } from "../ui/Button";
import styles from "./Workspace.module.css";

interface ToolbarProps {
  tab: Tab;
  connection: Connection;
  onRun: (scope: "current" | "all") => void;
}

export function Toolbar(props: ToolbarProps) {
  const running = () => runOf(props.tab.id)?.status === "running";

  return (
    <div class={styles.toolbar}>
      <DatabasePicker tab={props.tab} connection={props.connection} />

      <Show when={props.connection?.readOnly}>
        <span class={styles.readOnly}>
          <Lock /> 只读
        </span>
      </Show>

      <span class={styles.spacer} />

      <Show
        when={running()}
        fallback={
          <>
            <Button variant="ghost" onClick={() => props.onRun("all")}>
              运行全部 <kbd>⇧⌘↵</kbd>
            </Button>
            <Button variant="primary" onClick={() => props.onRun("current")}>
              <Play /> 运行 <kbd>⌘↵</kbd>
            </Button>
          </>
        }
      >
        <Button onClick={() => cancelRun(props.tab.id)}>
          <Square /> 停止
        </Button>
      </Show>

      <button
        type="button"
        class={styles.aiToggle}
        classList={{ [styles.aiToggleOn]: chatOpen() }}
        aria-pressed={chatOpen()}
        title={chatOpen() ? "收起 AI 对话（⌘I）" : "和 AI 对话，让它写 SQL（⌘I）"}
        onClick={() => toggleChat()}
      >
        <Sparkles /> AI
      </button>
    </div>
  );
}

/**
 * The database (MySQL) or schema (PostgreSQL) the tab's queries run in, so
 * that table names need no prefix. The options are the structure view's.
 */
function DatabasePicker(props: { tab: Tab; connection: Connection }) {
  const catalog = () => catalogOf(props.connection.id)?.catalog;
  const noun = () => (props.connection.driver === "mysql" ? "数据库" : "Schema");
  const names = createMemo(() => {
    const list = catalog()?.schemas.map((s) => s.name) ?? [];
    // A saved choice stays visible while the catalog loads, or after it was dropped.
    const chosen = props.tab.database;
    return chosen && !list.includes(chosen) ? [chosen, ...list] : list;
  });
  const defaultLabel = () => {
    const name = catalog()?.defaultSchema;
    return name ? `默认（${name}）` : props.connection.driver === "mysql" ? "未选择数据库" : "默认";
  };

  return (
    <label class={styles.picker} style={{ "--dot": props.connection.color || "var(--text-faint)" }}>
      <select
        aria-label={noun()}
        title={`查询在哪个${noun()}中执行；选定后，表名可以不写${noun()}前缀`}
        onChange={(e) => setTabDatabase(props.tab.id, e.currentTarget.value)}
      >
        {/* `selected` per option, not `value` on the select: it holds however
            the options are replaced, e.g. on switching connections. */}
        <option value="" selected={!props.tab.database}>
          {defaultLabel()}
        </option>
        <For each={names()}>
          {(name) => (
            <option value={name} selected={name === props.tab.database}>
              {name}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}
