import Trash from "lucide-solid/icons/trash";
import { createEffect, For, Show } from "solid-js";
import type { Connection } from "../../api/types";
import { formatRelativeTime } from "../../lib/format";
import { knowledgeMembers, state } from "../../state/app";
import { deleteKnowledge, knowledgeOf, loadKnowledge, shareKnowledge } from "../../state/knowledge";
import { reportError, toast } from "../../state/toast";
import { Button, IconButton } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { t } from "../../i18n";
import styles from "./ChatPanel.module.css";

/** What the AI has filed in the knowledge base a connection uses, to read and prune, and who shares it. */
export function KnowledgeDialog(props: { open: boolean; connection: Connection; onClose: () => void }) {
  createEffect(() => {
    // Also when the connection starts using another base.
    void props.connection.knowledgeBase;
    if (props.open) loadKnowledge(props.connection.id).catch(reportError);
  });
  const entries = () => knowledgeOf(props.connection.id) ?? [];

  return (
    <Dialog open={props.open} title={t().knowledge.title(props.connection.name)} width={640} onClose={props.onClose}>
      <p class={styles.kbHint}>{t().knowledge.intro}</p>
      <Sharing connection={props.connection} entries={entries().length} />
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

/**
 * Who shares the knowledge base. It reads the same from every member: the
 * base belongs to none of them more than to another.
 */
function Sharing(props: { connection: Connection; entries: number }) {
  const members = () => knowledgeMembers(props.connection);
  const shared = () => members().length > 1;
  // Connections of the same kind of database, using another base.
  const candidates = () =>
    state.connections.filter(
      (c) => c.driver === props.connection.driver && c.knowledgeBase !== props.connection.knowledgeBase,
    );
  // Entries name tables with their database: MySQL connections on different
  // default databases will not fit each other's entries.
  const mismatch = (other: Connection) =>
    props.connection.driver === "mysql" &&
    props.connection.database &&
    other.database &&
    props.connection.database !== other.database
      ? t().knowledge.databaseMismatch(props.connection.database, other.database)
      : "";

  const join = (other: Connection) => {
    // Sharing with one member is sharing with all of them.
    const others = knowledgeMembers(other).map((c) => c.name);
    const question = [t().knowledge.confirmShare(props.connection.name, others), mismatch(other)];
    if (!confirm(question.filter(Boolean).join("\n\n"))) return;
    shareKnowledge(props.connection.id, other.id)
      .then(() => toast(t().knowledge.nowShared, "success"))
      .catch(reportError);
  };
  const leave = () => {
    if (!confirm(t().knowledge.confirmLeave(props.connection.name, props.entries))) return;
    shareKnowledge(props.connection.id, null)
      .then(() => toast(t().knowledge.left, "success"))
      .catch(reportError);
  };

  return (
    <Show when={shared() || candidates().length > 0}>
      <div class={styles.kbShare}>
        <Show
          when={shared()}
          fallback={
            <label>
              {t().knowledge.shareLabel}
              <select
                onChange={(e) => {
                  const other = state.connections.find((c) => c.id === Number(e.currentTarget.value));
                  e.currentTarget.value = "";
                  if (other) join(other);
                }}
              >
                <option value="">{t().knowledge.shareNone}</option>
                <For each={candidates()}>{(c) => <option value={c.id}>{c.name}</option>}</For>
              </select>
            </label>
          }
        >
          <p>
            <span>{t().knowledge.sharedBy(members().map((c) => c.name))}</span>
            <Button size="sm" onClick={leave}>
              {t().knowledge.leave(props.connection.name)}
            </Button>
          </p>
        </Show>
      </div>
    </Show>
  );
}
