import Search from "lucide-solid/icons/search";
import X from "lucide-solid/icons/x";
import { createEffect, createSignal, For, on, Show } from "solid-js";
import type { Connection, HistoryEntry, Tab } from "../../api/types";
import { insertionPoint } from "../../lib/ai-tools";
import { formatCount, formatDuration, formatRelativeTime } from "../../lib/format";
import {
  clearHistory,
  deleteHistoryEntry,
  historyEntries,
  historyHasMore,
  historyLoading,
  loadHistory,
  type HistoryQuery,
} from "../../state/history";
import { reportError, toast } from "../../state/toast";
import { applyEditorChange, editorSnapshot } from "../editor/SqlEditor";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { t } from "../../i18n";
import styles from "./HistoryDialog.module.css";

/**
 * The runs recorded by the server, newest first: those of the tab's
 * connection, or of all. Picking one puts its SQL into the tab's editor.
 */
export function HistoryDialog(props: { open: boolean; tab: Tab; connection: Connection; onClose: () => void }) {
  const [search, setSearch] = createSignal("");
  const [all, setAll] = createSignal(false);
  const [confirmClear, setConfirmClear] = createSignal(false);
  const query = (): HistoryQuery => ({ connectionId: all() ? undefined : props.connection.id, search: search() });

  // Reload whenever it opens or the query changes; typing waits a little.
  let timer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on([() => props.open, all, () => props.connection.id], ([open]) => {
      clearTimeout(timer);
      if (open) void loadHistory(query());
    }),
  );
  createEffect(
    on(
      search,
      () => {
        clearTimeout(timer);
        if (props.open) timer = setTimeout(() => void loadHistory(query()), 200);
      },
      { defer: true },
    ),
  );
  createEffect(on([() => props.open, all], () => setConfirmClear(false)));

  const insert = (entry: HistoryEntry) => {
    const sql = entry.sql.trimEnd();
    const body = sql.endsWith(";") ? sql : `${sql};`;
    const { doc, head } = editorSnapshot(props.tab.id);
    const at = insertionPoint(doc, head, props.connection.driver);
    const before = at > 0 && doc[at - 1] !== "\n" ? "\n" : "";
    const after = at < doc.length && doc[at] === "\n" ? "" : "\n";
    // Selected, so that ⌘↵ runs it.
    applyEditorChange(props.tab.id, { from: at, to: at, insert: before + body + after }, true);
    props.onClose();
  };

  const clear = () => {
    if (!confirmClear()) {
      setConfirmClear(true);
      return;
    }
    clearHistory(all() ? undefined : props.connection.id)
      .then(() => toast(t().history.cleared))
      .catch(reportError)
      .finally(() => setConfirmClear(false));
  };

  return (
    <Dialog
      open={props.open}
      title={t().history.title}
      width={720}
      onClose={props.onClose}
      footer={
        <>
          <Button
            variant={confirmClear() ? "danger" : "ghost"}
            disabled={historyEntries().length === 0}
            onClick={clear}
          >
            {confirmClear()
              ? all()
                ? t().history.confirmClearAll
                : t().history.confirmClearConnection(props.connection.name)
              : all()
                ? t().history.clearAll
                : t().history.clearConnection}
          </Button>
          <span class={styles.grow} />
          <Button onClick={props.onClose}>{t().common.close}</Button>
        </>
      }
    >
      <div class={styles.controls}>
        <label class={styles.search}>
          <Search />
          <input
            type="search"
            placeholder={t().history.search}
            aria-label={t().history.search}
            spellcheck={false}
            value={search()}
            onInput={(e) => setSearch(e.currentTarget.value)}
          />
        </label>
        <label class={styles.scope}>
          <input type="checkbox" checked={all()} onChange={(e) => setAll(e.currentTarget.checked)} />
          {t().history.allConnections}
        </label>
      </div>

      <Show
        when={historyEntries().length > 0}
        fallback={
          <p class={styles.empty}>
            {historyLoading() ? t().common.loading : search() ? t().history.noMatch : t().history.empty}
          </p>
        }
      >
        <ul class={styles.list}>
          <For each={historyEntries()}>
            {(entry) => (
              <li class={styles.item}>
                <button type="button" class={styles.entry} title={t().history.insertHint} onClick={() => insert(entry)}>
                  <code class={styles.sql}>{entry.sql}</code>
                  <span class={styles.meta}>
                    <span class={styles.status} data-status={entry.status} title={t().results.status[entry.status]} />
                    <Show when={all()}>
                      <span class={styles.connection}>{entry.connectionName}</span>
                    </Show>
                    <span>{formatRelativeTime(entry.startedAt)}</span>
                    <span>{formatDuration(entry.durationMs)}</span>
                    <Show when={entry.status === "ok" && entry.rowCount > 0}>
                      <span>
                        {entry.rowCountAtLeast
                          ? t().history.rowsAtLeast(formatCount(entry.rowCount))
                          : t().results.rows(formatCount(entry.rowCount))}
                      </span>
                    </Show>
                    <Show when={entry.error}>
                      <span class={styles.error}>{entry.error}</span>
                    </Show>
                  </span>
                </button>
                <button
                  type="button"
                  class={styles.remove}
                  aria-label={t().history.deleteEntry}
                  title={t().history.deleteEntry}
                  onClick={() => deleteHistoryEntry(entry.id).catch(reportError)}
                >
                  <X />
                </button>
              </li>
            )}
          </For>
        </ul>
        <Show when={historyHasMore()}>
          <div class={styles.more}>
            <Button variant="ghost" size="sm" disabled={historyLoading()} onClick={() => loadHistory(query(), true)}>
              {t().history.loadMore}
            </Button>
          </div>
        </Show>
      </Show>
    </Dialog>
  );
}
