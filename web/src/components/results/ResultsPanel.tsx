import CircleCheck from "lucide-solid/icons/circle-check";
import CircleStop from "lucide-solid/icons/circle-stop";
import CircleX from "lucide-solid/icons/circle-x";
import Clock from "lucide-solid/icons/clock";
import ChevronDown from "lucide-solid/icons/chevron-down";
import Copy from "lucide-solid/icons/copy";
import Search from "lucide-solid/icons/search";
import Sparkles from "lucide-solid/icons/sparkles";
import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch, type JSX } from "solid-js";
import type { Batch, Cell, Result } from "../../api/types";
import { describeResult, SHARED_ROWS } from "../../lib/ai-context";
import { nextSort, viewRows, type Sort } from "../../lib/result-view";
import { attachResult } from "../../state/ai";
import { downloadText, resultsToJSON, toDelimited, toJSON } from "../../lib/export";
import { formatCount, formatDuration } from "../../lib/format";
import { api } from "../../api/client";
import { applyPage, runOf, selectResult, state, type Run } from "../../state/app";
import { reportError, toast } from "../../state/toast";
import { Spinner } from "../ui/Button";
import { Menu, MenuGroup, MenuItem } from "../ui/Menu";
import { ResultGrid } from "./ResultGrid";
import { t } from "../../i18n";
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
              <Notice tone="danger" icon={<CircleX />} title={t().results.requestFailed}>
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

  // Sorting and filtering of the shown result, over its loaded rows. Each
  // result starts unsorted and unfiltered.
  const [sort, setSort] = createSignal<Sort>();
  const [filter, setFilter] = createSignal("");
  createEffect(
    on(
      () => `${props.run.startedAt}:${props.run.selected}`,
      () => {
        setSort(undefined);
        setFilter("");
      },
      { defer: true },
    ),
  );
  const shown = createMemo<Cell[][]>(() => {
    const r = result();
    const rows = r?.rows ?? [];
    if (!r?.columns || (!sort() && !filter().trim())) return rows;
    return viewRows(r.columns, rows, sort(), filter()).map((i) => rows[i]);
  });
  const view: View = {
    rows: shown,
    apply: (rows) => {
      const r = result();
      if (!r?.columns || (!sort() && !filter().trim())) return rows;
      return viewRows(r.columns, rows, sort(), filter()).map((i) => rows[i]);
    },
    filtered: () => filter().trim() !== "",
    describe: () => {
      const r = result();
      const s = sort();
      const parts = [
        filter().trim() && `筛选了含“${filter().trim()}”的行`,
        s && r?.columns?.[s.column] && `按 ${r.columns[s.column].name} ${s.dir === "asc" ? "升序" : "降序"}排列`,
      ];
      return parts.filter(Boolean).join("、");
    },
  };

  const askAI = () => {
    const r = result()!;
    const rows = shown();
    attachResult(props.tabId, {
      content: describeResult({
        statement: props.run.statements[r.statement]?.text ?? "",
        columns: r.columns!,
        rows,
        loaded: r.rows?.length ?? 0,
        rowCount: r.rowCount,
        rowCountAtLeast: r.rowCountAtLeast,
        view: view.describe(),
      }),
      label: t().chat.attached(label(r, props.run.selected), r.columns!.length, Math.min(rows.length, SHARED_ROWS)),
    });
  };

  return (
    <>
      <header class={styles.bar}>
        <Show
          when={tabCount() > 1}
          fallback={
            <span class={styles.title}>{result() ? label(result()!, 0) : t().results.status[props.batch.status]}</span>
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
                {t().results.status[props.batch.status]}
              </Chip>
            </Show>
          </div>
        </Show>

        <div class={styles.meta}>
          <Show when={result()}>{(r) => <ResultMeta result={r()} view={view} />}</Show>
          <Show when={pageable(props.batch, props.run.selected)}>
            <LoadMore tabId={props.tabId} batch={props.batch} index={props.run.selected} />
          </Show>
          <Show when={showsError()}>
            <span>{formatDuration(props.batch.durationMs)}</span>
          </Show>
        </div>

        <Show when={result()?.columns && (result()!.rows?.length ?? 0) > 0}>
          <label class={styles.filter} title={result()!.truncated ? t().results.filterLoadedOnly : undefined}>
            <Search />
            <input
              type="search"
              placeholder={t().results.filterPlaceholder}
              aria-label={t().results.filterPlaceholder}
              spellcheck={false}
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
            />
          </label>
        </Show>

        <Show when={result()?.columns}>
          <button type="button" class={styles.askAI} title={t().results.askAIHint(SHARED_ROWS)} onClick={askAI}>
            <Sparkles /> {t().results.askAI}
          </button>
        </Show>

        <CopyMenu tabId={props.tabId} run={props.run} batch={props.batch} result={result()} view={view} />
      </header>

      <Switch>
        <Match when={result()?.columns && result()}>
          {(r) => (
            <ResultGrid
              columns={r().columns!}
              rows={shown()}
              sort={sort()}
              onSort={(column) => setSort((current) => nextSort(current, column))}
            />
          )}
        </Match>
        <Match when={result()}>{(r) => <CommandSummary result={r()} />}</Match>
        <Match when={showsError()}>
          <ErrorDetails run={props.run} batch={props.batch} />
        </Match>
      </Switch>
    </>
  );
}

function label(r: Result, index: number) {
  if (r.label) return r.label; // a step of a cross-database run
  // PostgreSQL's "INSERT 0 2" carries a legacy OID (always 0); show "INSERT 2".
  return r.columns ? t().results.resultN(index + 1) : r.command.replace(/^INSERT 0 /, "INSERT ");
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

/** The grid's sorted and filtered rows. */
interface View {
  rows: () => Cell[][];
  /** Sorts and filters other rows of the shown result the same way. */
  apply: (rows: Cell[][]) => Cell[][];
  filtered: () => boolean;
  /** How the rows were sorted and filtered, for the model. */
  describe: () => string;
}

function ResultMeta(props: { result: Result; view: View }) {
  const loaded = () => props.result.rows?.length ?? 0;
  return (
    <>
      <Show when={props.view.filtered()}>
        <span class={styles.filtered}>
          {t().results.filtered(formatCount(props.view.rows().length), formatCount(loaded()))}
        </span>
      </Show>
      <Show
        when={props.result.truncated}
        fallback={<Show when={props.result.columns}>{t().results.rows(formatCount(props.result.rowCount))}</Show>}
      >
        <span
          class={styles.truncated}
          title={props.result.rowCountAtLeast ? t().results.stoppedTitle : t().results.truncatedTitle}
        >
          {props.result.rowCountAtLeast
            ? t().results.showingAtLeast(formatCount(loaded()), formatCount(props.result.rowCount))
            : t().results.showing(formatCount(loaded()), formatCount(props.result.rowCount))}
        </span>
      </Show>
      <Show when={props.result.batches}>
        {(n) => <span title={t().cross.batchesHint}>{t().cross.batches(n())}</span>}
      </Show>
      <span>{formatDuration(props.result.durationMs)}</span>
    </>
  );
}

/**
 * Whether more rows of a result can be read: the server keeps them, or runs
 * the statement again for them.
 */
function pageable(batch: Batch, index: number) {
  const r = batch.results[index];
  return Boolean(batch.runId && r?.columns && r.truncated);
}

function LoadMore(props: { tabId: number; batch: Batch; index: number }) {
  const [loading, setLoading] = createSignal(false);
  const result = () => props.batch.results[props.index];
  const loaded = () => result().rows?.length ?? 0;
  const next = () =>
    result().rowCountAtLeast
      ? state.settings.rowLimit
      : Math.min(state.settings.rowLimit, result().rowCount - loaded());
  const load = async () => {
    const { runId } = props.batch;
    const index = props.index;
    setLoading(true);
    try {
      const page = await api.tabs.rows(props.tabId, runId!, index, loaded(), next());
      applyPage(props.tabId, runId!, index, page);
    } catch (e) {
      reportError(e);
    } finally {
      setLoading(false);
    }
  };
  return (
    <button
      type="button"
      class={styles.loadMore}
      disabled={loading()}
      title={result().rereads ? t().results.rereadHint : undefined}
      onClick={load}
    >
      {loading() ? <Spinner /> : t().results.loadMore(formatCount(next()))}
    </button>
  );
}

function CopyMenu(props: { tabId: number; run: Run; batch: Batch; result: Result | undefined; view: View }) {
  const tables = () => props.batch.results.map((r, index) => ({ r, index })).filter(({ r }) => r.columns);
  const current = () => (props.result?.columns ? props.result : undefined);

  // All rows of a result: read from the server when only some were sent
  // (kept there, or by running the statement again), else the loaded ones.
  // `complete` is false past the server's limit (a million rows).
  const fullRows = async (index: number): Promise<{ rows: Cell[][]; complete: boolean }> => {
    const r = props.batch.results[index];
    if (!pageable(props.batch, index)) return { rows: r.rows ?? [], complete: !r.truncated };
    toast(r.rereads ? t().results.rereading : t().results.readingAll, "info");
    const page = await api.tabs.rows(props.tabId, props.batch.runId!, index, 0, 0);
    return { rows: page.rows, complete: !page.rowCountAtLeast && page.rows.length >= page.rowCount };
  };

  // The text may still be on its way: ClipboardItem takes a promise, so the
  // copy keeps the click's permission while rows are fetched (Safari).
  const copy = async (text: Promise<string>, message: () => string) => {
    try {
      try {
        const blob = text.then((s) => new Blob([s], { type: "text/plain" }));
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      } catch {
        // No ClipboardItem: copy once the text is there. A failed fetch throws here.
        await navigator.clipboard.writeText(await text);
      }
      toast(message(), "success");
    } catch (e) {
      reportError(e);
    }
  };

  // The current result goes as the grid shows it: sorted and filtered.
  const copyCurrent = (format: "json" | "tsv") => {
    const r = current()!;
    let what = "";
    const text = fullRows(props.run.selected).then(({ rows, complete }) => {
      const view = props.view.apply(rows);
      what =
        props.view.filtered() || complete
          ? t().results.rows(formatCount(view.length))
          : t().results.firstRows(formatCount(view.length));
      return format === "json" ? toJSON(r.columns!, view) : toDelimited(r.columns!, view, "\t");
    });
    copy(text, () => t().results.copiedRows(what));
  };

  const exportCsv = async () => {
    const r = current()!;
    try {
      const { rows } = await fullRows(props.run.selected);
      // A BOM makes Excel read the file as UTF-8.
      downloadText(
        `result-${Date.now()}.csv`,
        "\ufeff" + toDelimited(r.columns!, props.view.apply(rows), ","),
        "text/csv",
      );
    } catch (e) {
      reportError(e);
    }
  };

  const copyAll = () => {
    const sets = tables();
    let truncated = false;
    // One after another: reading a result again holds the tab's session.
    const text = (async () => {
      const full: { rows: Cell[][]; complete: boolean }[] = [];
      for (const { index } of sets) full.push(await fullRows(index));
      truncated = full.some((f) => !f.complete);
      return resultsToJSON(
        sets.map(({ r }, i) => ({
          statement: props.run.statements[r.statement]?.text ?? "",
          columns: r.columns!,
          rows: full[i].rows,
        })),
      );
    })();
    copy(text, () => t().results.copiedAll(sets.length, truncated));
  };

  return (
    <Show when={tables().length > 0}>
      <div class={styles.actions}>
        <Menu
          label={t().results.copyMenu}
          trigger={
            <>
              <Copy /> {t().common.copy} <ChevronDown />
            </>
          }
        >
          <Show when={current()}>
            <MenuGroup label={t().results.current}>
              <MenuItem onSelect={() => copyCurrent("json")}>{t().results.copyJson}</MenuItem>
              <MenuItem hint={t().results.tsvHint} onSelect={() => copyCurrent("tsv")}>
                {t().results.copyTsv}
              </MenuItem>
              <MenuItem onSelect={exportCsv}>{t().results.exportCsv}</MenuItem>
            </MenuGroup>
          </Show>
          <Show when={tables().length > 1 || !current()}>
            <MenuGroup label={t().results.all(tables().length)}>
              <MenuItem hint={t().results.allHint} onSelect={copyAll}>
                {t().results.copyAllJson}
              </MenuItem>
            </MenuGroup>
          </Show>
        </Menu>
      </div>
    </Show>
  );
}

function CommandSummary(props: { result: Result }) {
  return (
    <div class={styles.center}>
      <Notice tone="success" icon={<CircleCheck />} title={label(props.result, 0)}>
        <Show when={props.result.affectedRows > 0}>{t().results.affected(formatCount(props.result.affectedRows))}</Show>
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
          <Notice tone="warning" icon={<CircleStop />} title={t().results.cancelledTitle}>
            {t().results.cancelledBody(done(), formatDuration(props.batch.durationMs))}
          </Notice>
        </Match>
        <Match when={props.batch.status === "timeout"}>
          <Notice tone="warning" icon={<Clock />} title={t().results.timeoutTitle(state.settings.timeoutSeconds)}>
            {t().results.timeoutBody}
          </Notice>
        </Match>
        <Match when={true}>
          <Notice
            tone="danger"
            icon={<CircleX />}
            title={
              props.batch.errorStatement < 0
                ? t().results.failedToStart
                : props.run.cross
                  ? t().cross.failedAt(props.batch.errorStatement + 1)
                  : t().results.failedAt(props.batch.errorStatement + 1)
            }
            code={error().code}
          >
            <p class={styles.errorMessage}>{error().message}</p>
            <Show when={error().detail}>
              <p class={styles.errorExtra}>
                <b>{t().results.detail}</b>
                {error().detail}
              </p>
            </Show>
            <Show when={error().hint}>
              <p class={styles.errorExtra}>
                <b>{t().results.hint}</b>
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
        <span>
          {props.run.cross
            ? t().cross.running(props.run.statements.length)
            : t().results.running(props.run.statements.length)}
        </span>
        <span class={styles.elapsed}>{formatDuration(now() - props.run.startedAt)}</span>
      </div>
    </div>
  );
}

function Empty() {
  return (
    <div class={styles.center}>
      <dl class={styles.shortcuts}>
        <dt>{t().shortcuts.runCurrent}</dt>
        <dd>
          <kbd>⌘</kbd> <kbd>↵</kbd>
        </dd>
        <dt>{t().shortcuts.runAll}</dt>
        <dd>
          <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>↵</kbd>
        </dd>
        <dt>{t().shortcuts.runSelection}</dt>
        <dd>
          {t().shortcuts.afterSelecting} <kbd>⌘</kbd> <kbd>↵</kbd>
        </dd>
        <dt>{t().shortcuts.openFile}</dt>
        <dd>{t().shortcuts.dragToEditor}</dd>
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
