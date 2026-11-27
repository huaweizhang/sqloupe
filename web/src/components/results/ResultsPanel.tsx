import CircleCheck from "lucide-solid/icons/circle-check";
import CircleStop from "lucide-solid/icons/circle-stop";
import CircleX from "lucide-solid/icons/circle-x";
import Clock from "lucide-solid/icons/clock";
import ChevronDown from "lucide-solid/icons/chevron-down";
import Copy from "lucide-solid/icons/copy";
import { createSignal, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js";
import type { Batch, Result } from "../../api/types";
import { downloadText, resultsToJSON, toDelimited, toJSON } from "../../lib/export";
import { formatCount, formatDuration } from "../../lib/format";
import { runOf, selectResult, state, type Run } from "../../state/app";
import { reportError, toast } from "../../state/toast";
import { Spinner } from "../ui/Button";
import { Menu, MenuGroup, MenuItem } from "../ui/Menu";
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

        <CopyMenu run={props.run} batch={props.batch} result={result()} />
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

function CopyMenu(props: { run: Run; batch: Batch; result: Result | undefined }) {
  const tables = () => props.batch.results.filter((r) => r.columns);
  const current = () => (props.result?.columns ? props.result : undefined);

  const copy = async (text: string, message: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(message, "success");
    } catch (e) {
      reportError(e);
    }
  };

  const copyCurrent = (format: "json" | "tsv") => {
    const r = current()!;
    const rows = r.rows ?? [];
    const text = format === "json" ? toJSON(r.columns!, rows) : toDelimited(r.columns!, rows, "\t");
    copy(text, `已复制 ${describeRows(r)}`);
  };

  const exportCsv = () => {
    const r = current()!;
    // A BOM makes Excel read the file as UTF-8.
    downloadText(`result-${Date.now()}.csv`, "\ufeff" + toDelimited(r.columns!, r.rows ?? [], ","), "text/csv");
  };

  const copyAll = () => {
    const sets = tables();
    const text = resultsToJSON(
      sets.map((r) => ({
        statement: props.run.statements[r.statement]?.text ?? "",
        columns: r.columns!,
        rows: r.rows ?? [],
      })),
    );
    const note = sets.some((r) => r.truncated) ? "，其中被截断的结果只含已加载的行" : "";
    copy(text, `已复制 ${sets.length} 个结果${note}`);
  };

  return (
    <Show when={tables().length > 0}>
      <div class={styles.actions}>
        <Menu
          label="复制结果"
          trigger={
            <>
              <Copy /> 复制 <ChevronDown />
            </>
          }
        >
          <Show when={current()}>
            <MenuGroup label="当前结果">
              <MenuItem onSelect={() => copyCurrent("json")}>复制为 JSON</MenuItem>
              <MenuItem hint="可粘贴到表格软件" onSelect={() => copyCurrent("tsv")}>
                复制为 TSV
              </MenuItem>
              <MenuItem onSelect={exportCsv}>导出 CSV 文件</MenuItem>
            </MenuGroup>
          </Show>
          <Show when={tables().length > 1 || !current()}>
            <MenuGroup label={`全部结果（${tables().length} 个）`}>
              <MenuItem hint="附带各自的 SQL" onSelect={copyAll}>
                复制全部为 JSON
              </MenuItem>
            </MenuGroup>
          </Show>
        </Menu>
      </div>
    </Show>
  );
}

function describeRows(r: Result) {
  const loaded = r.rows?.length ?? 0;
  return r.truncated
    ? `前 ${formatCount(loaded)} 行（共 ${formatCount(r.rowCount)} 行，其余未加载）`
    : `${formatCount(loaded)} 行`;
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
              props.batch.errorStatement < 0 ? "未能开始执行" : `第 ${props.batch.errorStatement + 1} 条语句执行出错`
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
        <dt>打开 SQL 文件</dt>
        <dd>拖到编辑器</dd>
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
