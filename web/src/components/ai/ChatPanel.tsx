import ArrowUp from "lucide-solid/icons/arrow-up";
import BookOpen from "lucide-solid/icons/book-open";
import Check from "lucide-solid/icons/check";
import CircleX from "lucide-solid/icons/circle-x";
import LoaderCircle from "lucide-solid/icons/loader-circle";
import PanelRightClose from "lucide-solid/icons/panel-right-close";
import Sparkles from "lucide-solid/icons/sparkles";
import Square from "lucide-solid/icons/square";
import Trash from "lucide-solid/icons/trash";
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
  sendMessage,
  setDraft,
  stopChat,
  type ChatPart,
  type ChatTurn,
} from "../../state/ai";
import { connectionById } from "../../state/app";
import { knowledgeOf, loadKnowledge } from "../../state/knowledge";
import { reportError } from "../../state/toast";
import { chatFocus, setSettingsOpen, toggleChat } from "../../state/ui";
import { Button, IconButton } from "../ui/Button";
import { KnowledgeDialog } from "./KnowledgeDialog";
import styles from "./ChatPanel.module.css";

const EXAMPLES = ["统计最近 7 天每天的订单数", "解释一下编辑器里的这条 SQL", "把选中的查询改成按用户分组"];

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
    <aside class={styles.panel} aria-label="AI 对话">
      <header class={styles.header}>
        <Sparkles class={styles.headerIcon} />
        <span class={styles.title}>AI</span>
        <Show when={aiConfig()}>
          <span class={styles.model} title="在设置里更换模型">
            {aiConfig()!.model}
          </span>
        </Show>
        <span class={styles.grow} />
        <IconButton
          title={`知识库（${knowledgeOf(props.tab.connectionId)?.length ?? 0} 条）`}
          onClick={() => setKbOpen(true)}
        >
          <BookOpen />
        </IconButton>
        <IconButton
          title="清空对话"
          disabled={chat().busy || chat().turns.length === 0}
          onClick={() => clearChat(props.tab.id).catch(reportError)}
        >
          <Trash />
        </IconButton>
        <IconButton title="收起（⌘I）" onClick={() => toggleChat(false)}>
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
              <p>还没有配置 AI。</p>
              <button type="button" class={styles.link} onClick={() => setSettingsOpen(true)}>
                在设置里填写 API Key
              </button>
            </div>
          </Match>
          <Match when={chat().turns.length === 0}>
            <div class={styles.empty}>
              <p>描述你想要的查询，AI 会直接写进左边的编辑器。</p>
              <ul class={styles.examples}>
                <For each={EXAMPLES}>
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
            知道了
          </button>
        </div>
      </Show>

      <Show when={chat().confirm && !chat().busy}>
        <div class={styles.confirm} role="status">
          <span>刚才执行的查询，结果对吗？对的话 AI 会把用到的知识记进知识库，下次直接参考。</span>
          <Button size="sm" variant="primary" onClick={() => confirmResult(props.tab.id)}>
            对，记下来
          </Button>
          <Button
            size="sm"
            onClick={() => {
              dismissConfirm(props.tab.id);
              input.focus();
            }}
          >
            不对
          </Button>
        </div>
      </Show>

      <Show when={connection()}>
        {(conn) => <KnowledgeDialog open={kbOpen()} connection={conn()} onClose={() => setKbOpen(false)} />}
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
          placeholder="让 AI 写或改 SQL…  ↵ 发送，⇧↵ 换行"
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
              title="发送（↵）"
              type="submit"
              class={styles.send}
              disabled={!configured() || !chat().draft.trim()}
            >
              <ArrowUp />
            </IconButton>
          }
        >
          <IconButton title="停止" class={styles.stop} onClick={() => stopChat(props.tab.id)}>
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
            <LoaderCircle /> 思考中…
          </span>
        </Show>
        <Show when={props.turn.stopped}>
          <span class={styles.stopped}>已停止</span>
        </Show>
        <Show when={props.turn.error}>
          <p class={styles.error}>{props.turn.error}</p>
        </Show>
      </div>
    </Show>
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
