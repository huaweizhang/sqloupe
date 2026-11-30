import ArrowUp from "lucide-solid/icons/arrow-up";
import BookOpen from "lucide-solid/icons/book-open";
import Check from "lucide-solid/icons/check";
import CircleX from "lucide-solid/icons/circle-x";
import LoaderCircle from "lucide-solid/icons/loader-circle";
import PanelRightClose from "lucide-solid/icons/panel-right-close";
import Sparkles from "lucide-solid/icons/sparkles";
import Square from "lucide-solid/icons/square";
import Table from "lucide-solid/icons/table";
import Trash from "lucide-solid/icons/trash";
import X from "lucide-solid/icons/x";
import TriangleAlert from "lucide-solid/icons/triangle-exclamation-point";
import { createEffect, createSignal, For, Match, on, onMount, Show, Switch } from "solid-js";
import type { Tab } from "../../api/types";
import {
  aiConfig,
  chatOf,
  clearChat,
  confirmResult,
  dismissChatError,
  dismissConfirm,
  loadAIConfig,
  loadChat,
  removeAttachment,
  sendMessage,
  setDraft,
  stopChat,
  type ChatPart,
  type ChatTurn,
  type TurnUsage,
} from "../../state/ai";
import { formatTokens } from "../../lib/format";
import { connectionById } from "../../state/app";
import { knowledgeOf, loadKnowledge } from "../../state/knowledge";
import { reportError } from "../../state/toast";
import { chatFocus, setSettingsOpen, toggleChat } from "../../state/ui";
import { Button, IconButton } from "../ui/Button";
import { KnowledgeDialog } from "./KnowledgeDialog";
import { t } from "../../i18n";
import styles from "./ChatPanel.module.css";

/** The AI chat of a tab, beside its editor. */
export function ChatPanel(props: { tab: Tab }) {
  const chat = () => chatOf(props.tab.id);
  const connection = () => connectionById(props.tab.connectionId);
  const [kbOpen, setKbOpen] = createSignal(false);
  createEffect(() => {
    const id = props.tab.connectionId;
    if (id && !knowledgeOf(id)) loadKnowledge(id).catch(() => undefined);
  });
  let input!: HTMLTextAreaElement;
  let list!: HTMLDivElement;

  onMount(() => {
    if (!aiConfig()) loadAIConfig().catch(reportError);
  });
  createEffect(() => loadChat(props.tab.id).catch(reportError));
  createEffect(on(chatFocus, () => queueMicrotask(() => input?.focus())));

  // Follow the reply while the user is at the bottom of the list.
  let pinned = true;
  createEffect(
    on(
      () => JSON.stringify(chat().turns.at(-1)) + chat().turns.length,
      () => {
        if (pinned) queueMicrotask(() => (list.scrollTop = list.scrollHeight));
      },
    ),
  );
  createEffect(
    on(
      () => props.tab.id,
      () => {
        pinned = true;
        queueMicrotask(() => list && (list.scrollTop = list.scrollHeight));
      },
    ),
  );

  const send = () => {
    const text = chat().draft.trim();
    if (!text || chat().busy) return;
    pinned = true;
    void sendMessage(props.tab.id, text);
  };

  const configured = () => aiConfig()?.hasKey;

  return (
    <aside class={styles.panel} aria-label={t().chat.panel}>
      <header class={styles.header}>
        <Sparkles class={styles.headerIcon} />
        <span class={styles.title}>AI</span>
        <Show when={aiConfig()}>
          <span class={styles.model} title={t().chat.changeModel}>
            {aiConfig()!.model}
          </span>
        </Show>
        <span class={styles.grow} />
        <IconButton
          title={t().chat.knowledge(knowledgeOf(props.tab.connectionId)?.length ?? 0)}
          onClick={() => setKbOpen(true)}
        >
          <BookOpen />
        </IconButton>
        <IconButton
          title={t().chat.clear}
          disabled={chat().busy || chat().turns.length === 0}
          onClick={() => clearChat(props.tab.id).catch(reportError)}
        >
          <Trash />
        </IconButton>
        <IconButton title={t().chat.collapse} onClick={() => toggleChat(false)}>
          <PanelRightClose />
        </IconButton>
      </header>

      <div
        ref={list}
        class={styles.messages}
        onScroll={() => (pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 24)}
      >
        <Switch>
          <Match when={aiConfig() && !configured()}>
            <div class={styles.empty}>
              <p>{t().chat.notConfigured}</p>
              <button type="button" class={styles.link} onClick={() => setSettingsOpen(true)}>
                {t().chat.configure}
              </button>
            </div>
          </Match>
          <Match when={chat().turns.length === 0}>
            <div class={styles.empty}>
              <p>{t().chat.intro}</p>
              <ul class={styles.examples}>
                <For each={t().chat.examples}>
                  {(example) => (
                    <li>
                      <button
                        type="button"
                        onClick={() => {
                          setDraft(props.tab.id, example);
                          input.focus();
                        }}
                      >
                        {example}
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          </Match>
          <Match when={true}>
            <For each={chat().turns}>{(turn) => <Turn turn={turn} />}</For>
          </Match>
        </Switch>
      </div>

      <Show when={chat().error}>
        <div class={styles.banner} role="alert">
          <CircleX />
          <span>{chat().error}</span>
          <button type="button" class={styles.link} onClick={() => dismissChatError(props.tab.id)}>
            {t().chat.gotIt}
          </button>
        </div>
      </Show>

      <Show when={chat().confirm && !chat().busy}>
        <div class={styles.confirm} role="status">
          <span>{t().chat.confirmQuestion}</span>
          <Button size="sm" variant="primary" onClick={() => confirmResult(props.tab.id)}>
            {t().chat.confirmYes}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              dismissConfirm(props.tab.id);
              input.focus();
            }}
          >
            {t().chat.confirmNo}
          </Button>
        </div>
      </Show>

      <Show when={connection()}>
        {(conn) => <KnowledgeDialog open={kbOpen()} connection={conn()} onClose={() => setKbOpen(false)} />}
      </Show>

      <Show when={chat().attachment}>
        {(attachment) => (
          <div class={styles.attachment} title={t().chat.attachedHint}>
            <Table />
            <span>{attachment().label}</span>
            <button
              type="button"
              aria-label={t().chat.removeAttachment}
              title={t().chat.removeAttachment}
              onClick={() => removeAttachment(props.tab.id)}
            >
              <X />
            </button>
          </div>
        )}
      </Show>

      <form
        class={styles.composer}
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          ref={input}
          rows={3}
          placeholder={t().chat.placeholder}
          value={chat().draft}
          disabled={!configured()}
          onInput={(e) => setDraft(props.tab.id, e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <Show
          when={chat().busy}
          fallback={
            <IconButton
              title={t().chat.send}
              type="submit"
              class={styles.send}
              disabled={!configured() || !chat().draft.trim()}
            >
              <ArrowUp />
            </IconButton>
          }
        >
          <IconButton title={t().common.stop} class={styles.stop} onClick={() => stopChat(props.tab.id)}>
            <Square />
          </IconButton>
        </Show>
      </form>
    </aside>
  );
}

function Turn(props: { turn: ChatTurn }) {
  return (
    <Show when={props.turn.role === "assistant"} fallback={<div class={styles.user}>{props.turn.text}</div>}>
      <div class={styles.assistant}>
        <For each={props.turn.parts}>{(part) => <Part part={part} />}</For>
        <Show when={props.turn.streaming && !props.turn.parts?.length}>
          <span class={styles.thinking}>
            <LoaderCircle /> {t().chat.thinking}
          </span>
        </Show>
        <Show when={props.turn.stopped}>
          <span class={styles.stopped}>{t().chat.stopped}</span>
        </Show>
        <Show when={props.turn.error}>
          <p class={styles.error}>{props.turn.error}</p>
        </Show>
        <Show when={!props.turn.streaming && props.turn.usage}>{(usage) => <UsageLine usage={usage()} />}</Show>
      </div>
    </Show>
  );
}

/** What a reply cost, in tokens. */
function UsageLine(props: { usage: TurnUsage }) {
  const u = () => props.usage;
  return (
    <span class={styles.usage} title={t().chat.usageHint}>
      {t().chat.usage(
        formatTokens(u().prompt),
        u().cached > 0 ? formatTokens(u().cached) : "",
        formatTokens(u().completion),
        u().requests,
      )}
    </span>
  );
}

function Part(props: { part: ChatPart }) {
  return (
    <Switch>
      <Match when={props.part.kind === "text" && props.part}>{(part) => <RichText text={part().text} />}</Match>
      <Match when={props.part.kind === "tool" && props.part}>
        {(part) => (
          <div
            class={styles.tool}
            classList={{ [styles.toolError]: part().status === "error", [styles.toolWarn]: part().status === "warn" }}
          >
            <Switch>
              <Match when={part().status === "running"}>
                <LoaderCircle class={styles.spin} />
              </Match>
              <Match when={part().status === "ok"}>
                <Check />
              </Match>
              <Match when={part().status === "error"}>
                <CircleX />
              </Match>
              <Match when={part().status === "warn"}>
                <TriangleAlert />
              </Match>
            </Switch>
            <span>{part().note}</span>
          </div>
        )}
      </Match>
    </Switch>
  );
}

/**
 * Model output as plain text with ``` fences and `inline code` set apart.
 * Text nodes only: the model's words can be steered by table names or error
 * messages, and this page can run SQL with saved credentials.
 */
function RichText(props: { text: string }) {
  const blocks = () => props.text.split(/```[^\n]*\n?/);
  return (
    <div class={styles.text}>
      <For each={blocks()}>
        {(block, i) =>
          i() % 2 === 1 ? (
            <pre class={styles.code}>{block.replace(/\n$/, "")}</pre>
          ) : (
            <p>
              <For each={block.split(/(`[^`\n]+`)/)}>
                {(piece) =>
                  piece.length > 2 && piece.startsWith("`") && piece.endsWith("`") ? (
                    <code>{piece.slice(1, -1)}</code>
                  ) : (
                    piece
                  )
                }
              </For>
            </p>
          )
        }
      </For>
    </div>
  );
}
