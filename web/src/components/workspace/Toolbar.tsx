import History from "lucide-solid/icons/rotate-ccw-clock";
import Lock from "lucide-solid/icons/lock";
import Network from "lucide-solid/icons/network";
import Play from "lucide-solid/icons/play";
import Sparkles from "lucide-solid/icons/sparkles";
import Square from "lucide-solid/icons/square";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Connection, Tab } from "../../api/types";
import { t } from "../../i18n";
import { cancelRun, endTransaction, runOf, setTabDatabase, state } from "../../state/app";
import { catalogOf } from "../../state/catalog";
import { chatOpen, toggleChat } from "../../state/ui";
import { HistoryDialog } from "../dialogs/HistoryDialog";
import { isCrossScript } from "../../lib/cross-sql";
import { Button, IconButton } from "../ui/Button";
import styles from "./Workspace.module.css";

interface ToolbarProps {
  tab: Tab;
  connection: Connection;
  onRun: (scope: "current" | "all") => void;
}

export function Toolbar(props: ToolbarProps) {
  const running = () => runOf(props.tab.id)?.status === "running";
  const [historyOpen, setHistoryOpen] = createSignal(false);

  return (
    <div class={styles.toolbar}>
      <DatabasePicker tab={props.tab} connection={props.connection} />

      <Show when={isCrossScript(props.tab.content)}>
        <span class={styles.readOnly} title={t().cross.badgeHint}>
          <Network /> {t().cross.badge}
        </span>
      </Show>

      <Show when={props.connection?.readOnly}>
        <span class={styles.readOnly}>
          <Lock /> {t().toolbar.readOnly}
        </span>
      </Show>

      <Show when={state.transactions[props.tab.id]}>
        {(tx) => (
          <span
            class={styles.tx}
            classList={{ [styles.txFailed]: tx() === "failed" }}
            title={t().transaction.badgeHint[tx()]}
          >
            {t().transaction.badge[tx()]}
            <Show when={tx() === "active"}>
              <button type="button" disabled={running()} onClick={() => void endTransaction(props.tab.id, "COMMIT")}>
                {t().transaction.commit}
              </button>
            </Show>
            <button type="button" disabled={running()} onClick={() => void endTransaction(props.tab.id, "ROLLBACK")}>
              {t().transaction.rollback}
            </button>
          </span>
        )}
      </Show>

      <span class={styles.spacer} />

      <Show
        when={running()}
        fallback={
          <>
            <Button variant="ghost" onClick={() => props.onRun("all")}>
              {t().toolbar.runAll} <kbd>⇧⌘↵</kbd>
            </Button>
            <Button variant="primary" onClick={() => props.onRun("current")}>
              <Play /> {t().toolbar.run} <kbd>⌘↵</kbd>
            </Button>
          </>
        }
      >
        <Button onClick={() => cancelRun(props.tab.id)}>
          <Square /> {t().common.stop}
        </Button>
      </Show>

      <IconButton title={t().history.open} onClick={() => setHistoryOpen(true)}>
        <History />
      </IconButton>
      <HistoryDialog
        open={historyOpen()}
        tab={props.tab}
        connection={props.connection}
        onClose={() => setHistoryOpen(false)}
      />

      <button
        type="button"
        class={styles.aiToggle}
        classList={{ [styles.aiToggleOn]: chatOpen() }}
        aria-pressed={chatOpen()}
        title={chatOpen() ? t().toolbar.closeChat : t().toolbar.openChat}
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
  const noun = () => (props.connection.driver === "mysql" ? t().toolbar.database : t().toolbar.schema);
  const names = createMemo(() => {
    const list = catalog()?.schemas.map((s) => s.name) ?? [];
    // A saved choice stays visible while the catalog loads, or after it was dropped.
    const chosen = props.tab.database;
    return chosen && !list.includes(chosen) ? [chosen, ...list] : list;
  });
  const defaultLabel = () => {
    const name = catalog()?.defaultSchema;
    return name
      ? t().toolbar.defaultWith(name)
      : props.connection.driver === "mysql"
        ? t().toolbar.noDatabase
        : t().toolbar.default;
  };

  return (
    <label class={styles.picker} style={{ "--dot": props.connection.color || "var(--text-faint)" }}>
      <select
        aria-label={noun()}
        title={t().toolbar.pickerTitle(noun())}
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
