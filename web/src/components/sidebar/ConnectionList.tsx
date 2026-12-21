import ChevronRight from "lucide-solid/icons/chevron-right";
import Lock from "lucide-solid/icons/lock";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import RefreshCw from "lucide-solid/icons/refresh-cw";
import { createSignal, For, Show } from "solid-js";
import type { Connection } from "../../api/types";
import { driverLabel } from "../../lib/format";
import { selectConnection, state } from "../../state/app";
import { catalogOf, loadCatalog } from "../../state/catalog";
import { reportError } from "../../state/toast";
import { setEditingConnection } from "../../state/ui";
import { Button, IconButton } from "../ui/Button";
import { SchemaTree } from "./SchemaTree";
import { t } from "../../i18n";
import styles from "./Sidebar.module.css";

// Only the selected connection shows its structure; clicking it again folds it.
// Keyed by id, so a connection selected any other way starts unfolded.
const [foldedId, setFoldedId] = createSignal<number>();

export function ConnectionList() {
  return (
    <>
      <div class={styles.sectionHeader}>
        <span>{t().connections.heading}</span>
        <IconButton title={t().connections.newConnection} onClick={() => setEditingConnection(null)}>
          <Plus />
        </IconButton>
      </div>

      <Show
        when={state.connections.length > 0}
        fallback={
          <div class={styles.empty}>
            <p>{t().connections.none}</p>
            <Button variant="primary" size="sm" onClick={() => setEditingConnection(null)}>
              <Plus /> {t().connections.newConnection}
            </Button>
          </div>
        }
      >
        <ul class={styles.list} aria-label={t().connections.heading}>
          <For each={state.connections}>{(c) => <ConnectionItem connection={c} />}</For>
        </ul>
      </Show>
    </>
  );
}

/** Selecting a connection opens its query tabs and unfolds its structure below it. */
function ConnectionItem(props: { connection: Connection }) {
  const selected = () => state.selectedConnectionId === props.connection.id;
  const expanded = () => selected() && foldedId() !== props.connection.id;
  const [refreshing, setRefreshing] = createSignal(false);
  const spinning = () => !!catalogOf(props.connection.id)?.loading || refreshing();
  const refresh = () => {
    if (spinning()) return;
    setRefreshing(true);
    const minSpin = new Promise((r) => setTimeout(r, 600));
    Promise.all([loadCatalog(props.connection.id), minSpin]).finally(() => setRefreshing(false));
  };
  const address = () => {
    const c = props.connection;
    return `${c.host}:${c.port}${c.database ? ` / ${c.database}` : ""}`;
  };
  const activate = () => {
    if (selected()) {
      setFoldedId(expanded() ? props.connection.id : undefined);
      return;
    }
    setFoldedId(undefined);
    selectConnection(props.connection.id).catch(reportError);
  };

  return (
    <li>
      <div
        class={styles.item}
        classList={{ [styles.selected]: selected() }}
        role="button"
        aria-current={selected()}
        aria-expanded={expanded()}
        tabIndex={0}
        onClick={activate}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
            e.preventDefault();
            activate();
          }
        }}
      >
        <ChevronRight class={styles.chevron} classList={{ [styles.open]: expanded() }} />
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
        <span
          class={styles.itemActions}
          classList={{ [styles.itemActionsVisible]: spinning() }}
          onClick={(e) => e.stopPropagation()}
        >
          <Show when={expanded()}>
            <IconButton title={t().connections.refresh} class={spinning() ? styles.spinning : ""} onClick={refresh}>
              <RefreshCw />
            </IconButton>
          </Show>
          <IconButton title={t().connections.edit} onClick={() => setEditingConnection(props.connection)}>
            <Pencil />
          </IconButton>
        </span>
      </div>
      <Show when={expanded()}>
        <SchemaTree connection={props.connection} />
      </Show>
    </li>
  );
}
