import Trash from "lucide-solid/icons/trash";
import { createEffect, For, Show } from "solid-js";
import type { Connection } from "../../api/types";
import { formatRelativeTime } from "../../lib/format";
import { deleteKnowledge, knowledgeOf, loadKnowledge } from "../../state/knowledge";
import { reportError } from "../../state/toast";
import { IconButton } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { t } from "../../i18n";
import styles from "./ChatPanel.module.css";

/** What the AI has filed about a connection's database, to read and prune. */
export function KnowledgeDialog(props: { open: boolean; connection: Connection; onClose: () => void }) {
  createEffect(() => {
    if (props.open) loadKnowledge(props.connection.id).catch(reportError);
  });
  const entries = () => knowledgeOf(props.connection.id) ?? [];

  return (
    <Dialog open={props.open} title={t().knowledge.title(props.connection.name)} width={640} onClose={props.onClose}>
      <p class={styles.kbHint}>{t().knowledge.intro}</p>
      <Show when={entries().length} fallback={<p class={styles.kbEmpty}>{t().knowledge.empty}</p>}>
        <ul class={styles.kbList}>
          <For each={entries()}>
            {(k) => (
              <li class={styles.kbEntry}>
                <div class={styles.kbHead}>
                  <strong>{k.topic}</strong>
                  <span class={styles.kbTime}>{t().knowledge.updated(formatRelativeTime(k.updatedAt))}</span>
                  <IconButton
                    title={t().knowledge.deleteEntry}
                    onClick={() => {
                      if (confirm(t().knowledge.confirmDelete(k.topic)))
                        deleteKnowledge(props.connection.id, k.id).catch(reportError);
                    }}
                  >
                    <Trash />
                  </IconButton>
                </div>
                <pre class={styles.kbContent}>{k.content}</pre>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </Dialog>
  );
}
