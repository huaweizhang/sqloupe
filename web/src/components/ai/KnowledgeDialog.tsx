import Trash from "lucide-solid/icons/trash";
import { createEffect, For, Show } from "solid-js";
import type { Connection } from "../../api/types";
import { formatRelativeTime } from "../../lib/format";
import { deleteKnowledge, knowledgeOf, loadKnowledge } from "../../state/knowledge";
import { reportError } from "../../state/toast";
import { IconButton } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import styles from "./ChatPanel.module.css";

/** What the AI has filed about a connection's database, to read and prune. */
export function KnowledgeDialog(props: { open: boolean; connection: Connection; onClose: () => void }) {
  createEffect(() => {
    if (props.open) loadKnowledge(props.connection.id).catch(reportError);
  });
  const entries = () => knowledgeOf(props.connection.id) ?? [];

  return (
    <Dialog open={props.open} title={`知识库 · ${props.connection.name}`} width={640} onClose={props.onClose}>
      <p class={styles.kbHint}>
        AI 写的查询执行成功后，你确认结果正确，AI
        就会把用到的知识整理到这里，以后提问时会参考。发现不对的条目可以删掉，也可以直接在对话里告诉 AI 去改。
      </p>
      <Show when={entries().length} fallback={<p class={styles.kbEmpty}>还没有内容。</p>}>
        <ul class={styles.kbList}>
          <For each={entries()}>
            {(k) => (
              <li class={styles.kbEntry}>
                <div class={styles.kbHead}>
                  <strong>{k.topic}</strong>
                  <span class={styles.kbTime}>{formatRelativeTime(k.updatedAt)}更新</span>
                  <IconButton
                    title="删除这一条"
                    onClick={() => {
                      if (confirm(`删除“${k.topic}”？`)) deleteKnowledge(props.connection.id, k.id).catch(reportError);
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
