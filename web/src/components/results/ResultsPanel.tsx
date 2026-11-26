import CircleCheck from "lucide-solid/icons/circle-check";
import CircleStop from "lucide-solid/icons/circle-stop";
import CircleX from "lucide-solid/icons/circle-x";
import Clock from "lucide-solid/icons/clock";
import Copy from "lucide-solid/icons/copy";
import Download from "lucide-solid/icons/download";
import { createSignal, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js";
import type { Batch, Result } from "../../api/types";
import { downloadText, toDelimited } from "../../lib/export";
import { formatCount, formatDuration } from "../../lib/format";
import { runOf, selectResult, state, type Run } from "../../state/app";
import { toast } from "../../state/toast";
import { IconButton, Spinner } from "../ui/Button";
import { ResultGrid } from "./ResultGrid";
import styles from "./ResultsPanel.module.css";

export function ResultsPanel(props: { tabId: number }) {
  const run = () => runOf(props.tabId);

  return (
    <section class={styles.panel}>
      <Switch fallback={<Empty />}>
        <Match when={run()?.status === "running" && run()}>{(r) => <Running run={r()} />}</Match>
        <Match when={run()?.failure}>
          {(message) => (
            <div class={styles.center}>
              <Notice tone="danger" icon={<CircleX />} title="请求失败">
                {message()}
              </Notice>
            </div>
          )}
        </Match>
        <Match when={run()?.batch && run()}>
          {(r) => <Outcome run={r()} batch={r().batch!} tabId={props.tabId} />}
        </Match>
      </Switch>
    </section>
  );
}

function Outcome(props: { run: Run; batch: Batch; tabId: number }) {
  const result = () => props.batch.results[props.run.selected] as Result | undefined;
  const showsError = () => props.run.selected === props.batch.results.length;
  const tabCount = () => props.batch.results.length + (props.batch.error ? 1 : 0);

  return (
    <>
      <header class={styles.bar}>
        <Show
          when={tabCount() > 1}
          fallback={
            <span class={styles.title}>{result() ? label(result()!, 0) : statusLabel[props.batch.status]}</span>
          }
        >
          <div class={styles.chips} role="tablist">
            <For each={props.batch.results}>
              {(r, i) => (
                <Chip active={props.run.selected === i()} onClick={() => selectResult(props.tabId, i())}>
                  {label(r, i())}
                </Chip>
              )}
            </For>
            <Show when={props.batch.error}>
              <Chip
                active={showsError()}
                tone={props.batch.status === "error" ? "danger" : "warning"}
                onClick={() => selectResult(props.tabId, props.batch.results.length)}
              >
                {statusLabel[props.batch.status]}
              </Chip>
            </Show>
          </div>
        </Show>

        <div class={styles.meta}>
          <Show when={result()}>{(r) => <ResultMeta result={r()} />}</Show>
          <Show when={showsError()}>
            <span>{formatDuration(props.batch.durationMs)}</span>
          </Show>
        </div>

        <Show when={result()?.columns && result()}>{(r) => <ExportActions result={r()} />}</Show>
      </header>

      <Switch>
        <Match when={result()?.columns && result()}>
          {(r) => <ResultGrid columns={r().columns!} rows={r().rows ?? []} />}
        </Match>
        <Match when={result()}>{(r) => <CommandSummary result={r()} />}</Match>
        <Match when={showsError()}>
          <ErrorDetails run={props.run} batch={props.batch} />
        </Match>
      </Switch>
    </>
  );
}

const statusLabel = { ok: "完成", error: "错误", cancelled: "已取消", timeout: "已超时" } as const;

function label(r: Result, index: number) {
  // PostgreSQL's "INSERT 0 2" carries a legacy OID (always 0); show "INSERT 2".
  return r.columns ? `结果 ${index + 1}` : r.command.replace(/^INSERT 0 /, "INSERT ");
}

function Chip(props: { active: boolean; tone?: "danger" | "warning"; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={props.active}
      class={styles.chip}
      classList={{
        [styles.chipActive]: props.active,
        [styles.chipDanger]: props.tone === "danger",
        [styles.chipWarning]: props.tone === "warning",
      }}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

function ResultMeta(props: { result: Result }) {
  return (
    <>
      <Show
        when={props.result.truncated}
        fallback={<Show when={props.result.columns}>{formatCount(props.result.rowCount)} 行</Show>}
      >
        <span class={styles.truncated} title="可在设置中调整行数上限">
          显示前 {formatCount(props.result.rows?.length ?? 0)} 行 · 共 {formatCount(props.result.rowCount)} 行
        </span>
      </Show>
      <span>{formatDuration(props.result.durationMs)}</span>
    </>
  );
}

function ExportActions(props: { result: Result }) {
  const columns = () => props.result.columns!;
  const rows = () => props.result.rows ?? [];

  const copy = async () => {
    await navigator.clipboard.writeText(toDelimited(columns(), rows(), "\t"));
    toast(`已复制 ${formatCount(rows().length)} 行`, "success");
  };
  const exportCsv = () => {
    // A BOM makes Excel read the file as UTF-8.
    downloadText(`result-${Date.now()}.csv`, "﻿" + toDelimited(columns(), rows(), ","), "text/csv");
  };

  return (
    <div class={styles.actions}>
      <IconButton title="复制为表格（TSV）" onClick={copy}>
        <Copy />
      </IconButton>
      <IconButton title="导出 CSV" onClick={exportCsv}>
        <Download />
      </IconButton>
    </div>
  );
}

function CommandSummary(props: { result: Result }) {
  return (
    <div class={styles.center}>
      <Notice tone="success" icon={<CircleCheck />} title={label(props.result, 0)}>
        <Show when={props.result.affectedRows > 0}>影响 {formatCount(props.result.affectedRows)} 行 · </Show>
        {formatDuration(props.result.durationMs)}
      </Notice>
    </div>
  );
}

function ErrorDetails(props: { run: Run; batch: Batch }) {
  const error = () => props.batch.error!;
  const statement = () => props.run.statements[props.batch.errorStatement];
  const done = () => props.batch.results.length;

  return (
    <div class={styles.scrollArea}>
      <Switch>
        <Match when={props.batch.status === "cancelled"}>
          <Notice tone="warning" icon={<CircleStop />} title="查询已取消">
            已完成 {done()} 个结果，耗时 {formatDuration(props.batch.durationMs)}
          </Notice>
        </Match>
        <Match when={props.batch.status === "timeout"}>
          <Notice tone="warning" icon={<Clock />} title={`查询超时（上限 ${state.settings.timeoutSeconds} 秒）`}>
            可在设置中调整超时时间
          </Notice>
        </Match>
        <Match when={true}>
          <Notice
            tone="danger"
            icon={<CircleX />}
            title={
              props.batch.errorStatement < 0 ? "无法连接数据库" : `第 ${props.batch.errorStatement + 1} 条语句执行出错`
            }
            code={error().code}
          >
            <p class={styles.errorMessage}>{error().message}</p>
            <Show when={error().detail}>
              <p class={styles.errorExtra}>
                <b>详情</b>
                {error().detail}
              </p>
            </Show>
            <Show when={error().hint}>
              <p class={styles.errorExtra}>
                <b>提示</b>
                {error().hint}
              </p>
            </Show>
            <Show when={statement()}>
              <pre class={styles.statement}>{statement()!.text}</pre>
            </Show>
          </Notice>
        </Match>
      </Switch>
    </div>
  );
}

function Running(props: { run: Run }) {
  const [now, setNow] = createSignal(performance.now());
  const timer = setInterval(() => setNow(performance.now()), 100);
  onCleanup(() => clearInterval(timer));

  return (
    <div class={styles.center}>
      <div class={styles.running}>
        <Spinner />
        <span>正在执行{props.run.statements.length > 1 ? ` ${props.run.statements.length} 条语句` : ""}…</span>
        <span class={styles.elapsed}>{formatDuration(now() - props.run.startedAt)}</span>
      </div>
    </div>
  );
}

function Empty() {
  return (
    <div class={styles.center}>
      <dl class={styles.shortcuts}>
        <dt>运行当前语句</dt>
        <dd>
          <kbd>⌘</kbd> <kbd>↵</kbd>
        </dd>
        <dt>运行全部</dt>
        <dd>
          <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>↵</kbd>
        </dd>
        <dt>只运行选中部分</dt>
        <dd>
          选中后 <kbd>⌘</kbd> <kbd>↵</kbd>
        </dd>
      </dl>
    </div>
  );
}

function Notice(props: {
  tone: "success" | "warning" | "danger";
  icon: JSX.Element;
  title: string;
  code?: string;
  children: JSX.Element;
}) {
  return (
    <div class={`${styles.notice} ${styles[props.tone]}`}>
      <div class={styles.noticeIcon}>{props.icon}</div>
      <div class={styles.noticeBody}>
        <div class={styles.noticeTitle}>
          {props.title}
          <Show when={props.code}>
            <span class={styles.code}>{props.code}</span>
          </Show>
        </div>
        <div class={styles.noticeText}>{props.children}</div>
      </div>
    </div>
  );
}
