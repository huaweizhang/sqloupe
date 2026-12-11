import Ellipsis from "lucide-solid/icons/ellipsis";
import Plus from "lucide-solid/icons/plus";
import X from "lucide-solid/icons/x";
import { createSignal, For, Show } from "solid-js";
import type { Tab } from "../../api/types";
import {
  activateTab,
  activeTab,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  connectionById,
  connectionTabs,
  newTab,
  renameTab,
  runOf,
  state,
} from "../../state/app";
import { reportError } from "../../state/toast";
import { IconButton } from "../ui/Button";
import { Menu, MenuItem } from "../ui/Menu";
import { t } from "../../i18n";
import styles from "./TabBar.module.css";

export function TabBar() {
  return (
    <div class={styles.bar}>
      <div class={styles.tabs} role="tablist">
        <For each={connectionTabs(state.selectedConnectionId)}>{(tab) => <TabItem tab={tab} />}</For>
      </div>
      <IconButton title={t().tabs.newTab} onClick={() => newTab().catch(reportError)}>
        <Plus />
      </IconButton>
      {/* At the far end, so the menu, which opens leftward, has room. */}
      <div class={styles.more}>
        <Menu label={t().tabs.more} icon trigger={<Ellipsis />}>
          <Show when={connectionTabs(state.selectedConnectionId).length > 1}>
            <MenuItem onSelect={() => closeOtherTabs().catch(reportError)}>{t().tabs.closeOthers}</MenuItem>
          </Show>
          <MenuItem onSelect={() => closeAllTabs().catch(reportError)}>{t().tabs.closeAll}</MenuItem>
        </Menu>
      </div>
    </div>
  );
}

function TabItem(props: { tab: Tab }) {
  const [editing, setEditing] = createSignal(false);
  const active = () => activeTab()?.id === props.tab.id;
  const color = () => connectionById(props.tab.connectionId)?.color || "var(--text-faint)";
  const running = () => runOf(props.tab.id)?.status === "running";
  const tx = () => state.transactions[props.tab.id];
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
      title={
        editing()
          ? undefined
          : t().tabs.renameHint(props.tab.title) + (tx() ? "\n" + t().transaction.tabHint[tx()!] : "")
      }
      onClick={() => activateTab(props.tab.id)}
      onAuxClick={(e) => e.button === 1 && close(e)}
      onDblClick={() => setEditing(true)}
      onContextMenu={(e) => {
        e.preventDefault();
        setEditing(true);
      }}
      onKeyDown={(e) => e.key === "F2" && setEditing(true)}
    >
      <span class={styles.dot} classList={{ [styles.pulse]: running() }} style={{ background: color() }} />
      <Show when={tx()}>
        {(state) => (
          <span
            class={styles.tx}
            classList={{ [styles.txFailed]: state() === "failed" }}
            aria-label={t().transaction.tabHint[state()]}
          />
        )}
      </Show>
      <Show when={editing()} fallback={<span class={styles.title}>{props.tab.title}</span>}>
        <TitleInput
          value={props.tab.title}
          onDone={(title) => {
            if (title !== undefined) renameTab(props.tab.id, title);
            setEditing(false);
          }}
        />
      </Show>
      <button type="button" class={styles.close} aria-label={t().tabs.close} onClick={close}>
        <X />
      </button>
    </div>
  );
}

/** Inline title editor: Enter or leaving the field saves, Esc cancels (`onDone(undefined)`). */
function TitleInput(props: { value: string; onDone: (title: string | undefined) => void }) {
  let cancelled = false;
  return (
    <input
      class={styles.rename}
      value={props.value}
      maxLength={60}
      aria-label={t().tabs.nameLabel}
      ref={(el) => queueMicrotask(() => el.select())}
      onClick={(e) => e.stopPropagation()}
      onDblClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          cancelled = true;
          props.onDone(undefined);
        }
      }}
      // Removing the input on Esc may still fire blur; `cancelled` keeps that from saving.
      onBlur={(e) => cancelled || props.onDone(e.currentTarget.value)}
    />
  );
}
