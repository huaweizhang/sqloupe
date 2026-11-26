import Plus from "lucide-solid/icons/plus";
import X from "lucide-solid/icons/x";
import { createSignal, For, Show } from "solid-js";
import type { Tab } from "../../api/types";
import { activateTab, closeTab, connectionById, newTab, renameTab, runOf, state } from "../../state/app";
import { reportError } from "../../state/toast";
import { IconButton } from "../ui/Button";
import styles from "./TabBar.module.css";

export function TabBar() {
  return (
    <div class={styles.bar}>
      <div class={styles.tabs} role="tablist">
        <For each={state.tabs}>{(tab) => <TabItem tab={tab} />}</For>
      </div>
      <IconButton title="新建标签页" onClick={() => newTab().catch(reportError)}>
        <Plus />
      </IconButton>
    </div>
  );
}

function TabItem(props: { tab: Tab }) {
  const [editing, setEditing] = createSignal(false);
  const active = () => state.activeTabId === props.tab.id;
  const color = () => connectionById(props.tab.connectionId)?.color || "var(--text-faint)";
  const running = () => runOf(props.tab.id)?.status === "running";
  const close = (e: MouseEvent) => {
    e.stopPropagation();
    closeTab(props.tab.id).catch(reportError);
  };

  return (
    <div
      role="tab"
      aria-selected={active()}
      tabIndex={0}
      class={styles.tab}
      classList={{ [styles.active]: active() }}
      onClick={() => activateTab(props.tab.id)}
      onAuxClick={(e) => e.button === 1 && close(e)}
      onDblClick={() => setEditing(true)}
    >
      <span class={styles.dot} classList={{ [styles.pulse]: running() }} style={{ background: color() }} />
      <Show when={editing()} fallback={<span class={styles.title}>{props.tab.title}</span>}>
        <input
          class={styles.rename}
          value={props.tab.title}
          ref={(el) => queueMicrotask(() => el.select())}
          onBlur={(e) => {
            renameTab(props.tab.id, e.currentTarget.value);
            setEditing(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") setEditing(false);
          }}
        />
      </Show>
      <button type="button" class={styles.close} aria-label="关闭标签页" onClick={close}>
        <X />
      </button>
    </div>
  );
}
