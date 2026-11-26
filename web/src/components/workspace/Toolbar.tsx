import Lock from "lucide-solid/icons/lock";
import Play from "lucide-solid/icons/play";
import Plus from "lucide-solid/icons/plus";
import Square from "lucide-solid/icons/square";
import { For, Show } from "solid-js";
import type { Connection, Tab } from "../../api/types";
import { driverLabel, formatCount } from "../../lib/format";
import { cancelRun, runOf, setTabConnection, state } from "../../state/app";
import { setEditingConnection, setSettingsOpen } from "../../state/ui";
import { Button } from "../ui/Button";
import styles from "./Workspace.module.css";

interface ToolbarProps {
  tab: Tab;
  connection: Connection | undefined;
  onRun: (scope: "current" | "all") => void;
}

export function Toolbar(props: ToolbarProps) {
  const running = () => runOf(props.tab.id)?.status === "running";

  return (
    <div class={styles.toolbar}>
      <Show
        when={state.connections.length > 0}
        fallback={
          <Button size="sm" onClick={() => setEditingConnection(null)}>
            <Plus /> 新建连接
          </Button>
        }
      >
        <label class={styles.picker} style={{ "--dot": props.connection?.color || "var(--text-faint)" }}>
          <select
            aria-label="连接"
            value={props.tab.connectionId ?? ""}
            onChange={(e) => setTabConnection(props.tab.id, Number(e.currentTarget.value))}
          >
            <Show when={!props.connection}>
              <option value="" disabled>
                选择连接…
              </option>
            </Show>
            <For each={state.connections}>
              {(c) => (
                <option value={c.id}>
                  {c.name} — {driverLabel[c.driver]}
                </option>
              )}
            </For>
          </select>
        </label>
      </Show>

      <Show when={props.connection?.readOnly}>
        <span class={styles.readOnly}>
          <Lock /> 只读
        </span>
      </Show>

      <button type="button" class={styles.limit} onClick={() => setSettingsOpen(true)} title="修改行数上限">
        上限 {formatCount(state.settings.rowLimit)} 行
      </button>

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
    </div>
  );
}
