import Lock from "lucide-solid/icons/lock";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import { For, Show } from "solid-js";
import type { Connection } from "../../api/types";
import { driverLabel } from "../../lib/format";
import { activeTab, setTabConnection, state } from "../../state/app";
import { editor, setEditingConnection } from "../../state/ui";
import { Button, IconButton } from "../ui/Button";
import styles from "./Sidebar.module.css";

export function ConnectionList() {
  return (
    <>
      <div class={styles.sectionHeader}>
        <span>连接</span>
        <IconButton title="新建连接" onClick={() => setEditingConnection(null)}>
          <Plus />
        </IconButton>
      </div>

      <Show
        when={state.connections.length > 0}
        fallback={
          <div class={styles.empty}>
            <p>还没有保存的连接</p>
            <Button variant="primary" size="sm" onClick={() => setEditingConnection(null)}>
              <Plus /> 新建连接
            </Button>
          </div>
        }
      >
        <ul class={styles.list}>
          <For each={state.connections}>{(c) => <ConnectionItem connection={c} />}</For>
        </ul>
      </Show>
    </>
  );
}

function ConnectionItem(props: { connection: Connection }) {
  const active = () => activeTab()?.connectionId === props.connection.id;
  const address = () => {
    const c = props.connection;
    return `${c.host}:${c.port}${c.database ? ` / ${c.database}` : ""}`;
  };
  const use = () => {
    const tab = activeTab();
    if (tab) setTabConnection(tab.id, props.connection.id);
    editor()?.focus();
  };

  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        class={styles.item}
        classList={{ [styles.itemActive]: active() }}
        onClick={use}
        onKeyDown={(e) => e.key === "Enter" && use()}
        title="在当前标签页使用此连接"
      >
        <span class={styles.dot} style={{ background: props.connection.color || "var(--text-faint)" }} />
        <div class={styles.itemText}>
          <div class={styles.itemName}>
            {props.connection.name}
            <Show when={props.connection.readOnly}>
              <Lock class={styles.lock} />
            </Show>
          </div>
          <div class={styles.itemSub}>
            {driverLabel[props.connection.driver]} · {address()}
          </div>
        </div>
        <IconButton
          title="编辑连接"
          class={styles.itemAction}
          onClick={(e) => {
            e.stopPropagation();
            setEditingConnection(props.connection);
          }}
        >
          <Pencil />
        </IconButton>
      </div>
    </li>
  );
}
