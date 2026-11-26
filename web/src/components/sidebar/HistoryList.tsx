import Search from "lucide-solid/icons/search";
import Trash from "lucide-solid/icons/trash";
import { createSignal, For, onMount, Show } from "solid-js";
import type { HistoryEntry } from "../../api/types";
import { formatCount, formatDuration, formatRelativeTime } from "../../lib/format";
import {
  clearHistory,
  historyEntries,
  historyHasMore,
  historyLoading,
  historySearch,
  loadHistory,
  searchHistory,
} from "../../state/history";
import { reportError } from "../../state/toast";
import { editor } from "../../state/ui";
import { Button, IconButton } from "../ui/Button";
import styles from "./Sidebar.module.css";

export function HistoryList() {
  const [confirmClear, setConfirmClear] = createSignal(false);
  let searchTimer: ReturnType<typeof setTimeout>;

  onMount(() => loadHistory());

  const clear = () => {
    if (!confirmClear()) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    clearHistory().catch(reportError);
    setConfirmClear(false);
  };

  return (
    <>
      <div class={styles.search}>
        <Search />
        <input
          type="search"
          placeholder="搜索历史 SQL"
          value={historySearch()}
          spellcheck={false}
          onInput={(e) => {
            const q = e.currentTarget.value;
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => searchHistory(q), 200);
          }}
        />
        <IconButton
          title={confirmClear() ? "再次点击确认清空" : "清空历史"}
          class={confirmClear() ? styles.confirm : ""}
          onClick={clear}
        >
          <Trash />
        </IconButton>
      </div>

      <Show
        when={historyEntries().length > 0}
        fallback={
          <p class={styles.empty}>
            {historyLoading() ? "加载中…" : historySearch() ? "没有匹配的记录" : "还没有执行记录"}
          </p>
        }
      >
        <ul class={styles.list}>
          <For each={historyEntries()}>{(entry) => <HistoryItem entry={entry} />}</For>
        </ul>
        <Show when={historyHasMore()}>
          <div class={styles.more}>
            <Button variant="ghost" size="sm" disabled={historyLoading()} onClick={() => loadHistory(true)}>
              加载更多
            </Button>
          </div>
        </Show>
      </Show>
    </>
  );
}

function HistoryItem(props: { entry: HistoryEntry }) {
  const e = () => props.entry;
  return (
    <li>
      <button
        type="button"
        class={styles.historyItem}
        title="插入到编辑器"
        onClick={() => editor()?.insert(e().sql.endsWith(";") ? e().sql : `${e().sql};`)}
      >
        <code class={styles.historySql}>{e().sql}</code>
        <span class={styles.historyMeta}>
          <span class={styles.status} data-status={e().status} />
          <span class={styles.historyConn}>{e().connectionName}</span>
          <span>{formatRelativeTime(e().startedAt)}</span>
          <span>{formatDuration(e().durationMs)}</span>
          <Show when={e().status === "ok" && e().rowCount > 0}>
            <span>{formatCount(e().rowCount)} 行</span>
          </Show>
        </span>
      </button>
    </li>
  );
}
