import CircleCheck from "lucide-solid/icons/circle-check";
import CircleStop from "lucide-solid/icons/circle-stop";
import CircleX from "lucide-solid/icons/circle-x";
import Clock from "lucide-solid/icons/clock";
import ArrowUp from "lucide-solid/icons/arrow-up";
import ChevronDown from "lucide-solid/icons/chevron-down";
import Copy from "lucide-solid/icons/copy";
import Lock from "lucide-solid/icons/lock";
import Plus from "lucide-solid/icons/plus";
import Search from "lucide-solid/icons/search";
import Sparkles from "lucide-solid/icons/sparkles";
import Trash from "lucide-solid/icons/trash";
import Undo2 from "lucide-solid/icons/undo-2";
import X from "lucide-solid/icons/x";
import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch, type JSX } from "solid-js";
import type { Batch, Cell, Result } from "../../api/types";
import { describeResult, SHARED_ROWS } from "../../lib/ai-context";
import {
  addRow,
  applyEditResult,
  buildEdit,
  changeCount,
  draftValue,
  editTarget,
  emptyDraft,
  isTarget,
  keepLoaded,
  removeNewRow,
  setCell,
  setNewCell,
  toggleDelete,
  type Draft,
  type EditTarget,
} from "../../lib/result-edit";
import { nextSort, viewRows, type Sort } from "../../lib/result-view";
import { attachResult } from "../../state/ai";
import { downloadText, resultsToJSON, rowToJSON, toDelimited, toJSON } from "../../lib/export";
import { formatCount, formatDuration } from "../../lib/format";
import { api } from "../../api/client";
import {
  applyEditedRows,
  applyPage,
  connectionById,
  draftOf,
  noteTransaction,
  runOf,
  selectResult,
  serverOffset,
  setDraft,
  state,
  type Run,
} from "../../state/app";
import { catalogOf } from "../../state/catalog";
import { reportError, toast } from "../../state/toast";
import { Spinner } from "../ui/Button";
import { Menu, MenuGroup, MenuItem } from "../ui/Menu";
import { ResultGrid, type GridControls, type GridEdit, type Position } from "./ResultGrid";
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
        setEditError(undefined);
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

  // --- editing ---

  const connection = () => connectionById(state.tabs.find((tab) => tab.id === props.tabId)?.connectionId);
  /** What the shown result's rows can be written to, or why they cannot. */
  const target = createMemo(() => {
    const r = result();
    const c = connection();
    if (!r?.columns || !c || props.run.cross) return;
    return editTarget(r.columns, catalogOf(c.id)?.catalog, c.driver, props.run.statements[r.statement]?.text);
  });
  const editable = createMemo<EditTarget | undefined>(() => {
    const tg = target();
    return isTarget(tg) && !connection()?.readOnly ? tg : undefined;
  });
  const readOnlyReason = () => {
    const tg = target();
    if (!tg) return;
    return isTarget(tg) ? (connection()?.readOnly ? t().edit.readOnlyConnection : undefined) : t().edit.readOnly(tg);
  };
  const draft = () => draftOf(props.tabId, props.run.selected);
  const updateDraft = (d: Draft) => setDraft(props.tabId, props.run.selected, d);
  const pending = () => changeCount(draft());
  const [selection, setSelection] = createSignal<Position>();
  const [selectedRow, setSelectedRow] = createSignal<number>();
  const [editError, setEditError] = createSignal<{ title: string; message: string }>();
  const [submitting, setSubmitting] = createSignal(false);
  let grid: GridControls | undefined;

  /** A grid row: a shown row of the result, or a new one after them. */
  const rowAt = (i: number): { row: Cell[] } | { insert: number } =>
    i < shown().length ? { row: shown()[i] } : { insert: i - shown().length };

  const gridEdit: GridEdit = {
    added: () => draft().inserts,
    value: (i, c) => {
      const at = rowAt(i);
      return "row" in at ? draftValue(draft(), at.row, c) : draft().inserts[at.insert]?.[c];
    },
    state: (i) => {
      const at = rowAt(i);
      return "row" in at ? (draft().deletes.has(at.row) ? "deleted" : undefined) : "added";
    },
    changed: (i, c) => {
      const at = rowAt(i);
      return "row" in at
        ? (draft().updates.get(at.row)?.has(c) ?? false)
        : draft().inserts[at.insert]?.[c] !== undefined;
    },
    editable: (i, c) => {
      const tg = editable();
      if (!tg?.editable[c]) return false;
      const at = rowAt(i);
      return "insert" in at || (!draft().deletes.has(at.row) && tg.keyColumns.every((k) => at.row[k] !== null));
    },
    set: (i, c, value) => {
      const at = rowAt(i);
      updateDraft("row" in at ? setCell(draft(), at.row, c, value) : setNewCell(draft(), at.insert, c, value));
    },
    toggleDelete: (i) => {
      const at = rowAt(i);
      updateDraft("row" in at ? toggleDelete(draft(), at.row) : removeNewRow(draft(), at.insert));
    },
    submit: () => submit(),
  };

  const newRow = () => {
    const tg = editable()!;
    updateDraft(addRow(draft(), tg.editable.length));
    const col = Math.max(0, tg.editable.indexOf(true));
    queueMicrotask(() => grid?.select({ row: shown().length + draft().inserts.length - 1, col }));
  };
  const deleteRow = () => {
    const p = selection();
    if (!p) return toast(t().edit.selectFirst);
    gridEdit.toggleDelete(p.row);
    grid?.select(p, selectedRow() !== undefined); // back to the grid, for its keys
  };
  const setSelected = (value: Cell | undefined) => {
    const p = selection();
    if (!p || selectedRow() !== undefined || !gridEdit.editable(p.row, p.col)) return toast(t().edit.selectFirst);
    const at = rowAt(p.row);
    if (value === undefined && "insert" in at) updateDraft(setNewCell(draft(), at.insert, p.col, undefined));
    else if (value !== undefined) gridEdit.set(p.row, p.col, value);
    grid?.select(p);
  };
  const selectionIsNew = () => {
    const p = selection();
    return !!p && "insert" in rowAt(p.row);
  };
  const discard = () => {
    updateDraft(emptyDraft);
    setEditError(undefined);
  };

  const submit = async () => {
    const tg = editable();
    const r = result();
    if (!tg || !r || submitting()) return;
    const d = keepLoaded(draft(), r.rows ?? []);
    const built = buildEdit(d, tg);
    if (built.edit.changes.length === 0) return;
    const { startedAt, selected: index } = props.run;
    setSubmitting(true);
    setEditError(undefined);
    try {
      const res = await api.tabs.edit(props.tabId, built.edit);
      if (res.error) {
        noteTransaction(props.tabId, res.transaction);
        const e = res.error;
        setEditError({
          title: t().edit.failed(res.failed),
          message: [e.message, e.detail, e.hint].filter(Boolean).join("\n"),
        });
        // Show the row whose change failed.
        const origin = built.origins[res.failed];
        const row = !origin ? -1 : "row" in origin ? shown().indexOf(origin.row) : shown().length + origin.insert;
        if (row >= 0) grid?.select({ row, col: selection()?.col ?? 0 });
        return;
      }
      applyEditedRows(props.tabId, startedAt, index, applyEditResult(r.rows ?? [], d, tg, built, res), res.transaction);
      setDraft(props.tabId, index, emptyDraft);
      toast(t().edit.submitted(built.edit.changes.length, Boolean(res.transaction)), "success");
    } catch (e) {
      reportError(e);
    } finally {
      setSubmitting(false);
    }
  };

  /** A grid row's values as it shows them, pending edits included; a default is NULL. */
  const rowValues = (i: number): Cell[] =>
    (result()?.columns ?? []).map((_, c) => (editable() ? gridEdit.value(i, c) : shown()[i]?.[c]) ?? null);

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
            <LoadMore tabId={props.tabId} batch={props.batch} index={props.run.selected} blocked={pending() > 0} />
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

        <Show when={readOnlyReason()}>
          {(reason) => (
            <span class={styles.readOnly} title={reason()} aria-label={reason()}>
              <Lock />
            </span>
          )}
        </Show>
        <Show when={editable()}>
          <div class={styles.editTools}>
            <button
              type="button"
              class={styles.tool}
              title={t().edit.addRow}
              aria-label={t().edit.addRow}
              onClick={newRow}
            >
              <Plus />
            </button>
            <button
              type="button"
              class={styles.tool}
              title={t().edit.deleteRow}
              aria-label={t().edit.deleteRow}
              onClick={deleteRow}
            >
              <Trash />
            </button>
            <button type="button" class={styles.tool} title={t().edit.setNull} onClick={() => setSelected(null)}>
              NULL
            </button>
            <button type="button" class={styles.tool} title={t().edit.setEmpty} onClick={() => setSelected("")}>
              ''
            </button>
            <Show when={selectionIsNew()}>
              <button
                type="button"
                class={styles.tool}
                title={t().edit.setDefault}
                onClick={() => setSelected(undefined)}
              >
                {t().edit.default}
              </button>
            </Show>
            <Show when={pending() > 0}>
              <button
                type="button"
                class={styles.tool}
                title={t().edit.discard}
                aria-label={t().edit.discard}
                disabled={submitting()}
                onClick={discard}
              >
                <Undo2 />
              </button>
            </Show>
            <button
              type="button"
              class={styles.submit}
              classList={{ [styles.submitReady]: pending() > 0 }}
              title={t().edit.submit(pending())}
              aria-label={t().edit.submit(pending())}
              disabled={pending() === 0 || submitting()}
              onClick={submit}
            >
              {submitting() ? <Spinner /> : <ArrowUp />}
              <Show when={pending() > 0}>{pending()}</Show>
            </button>
          </div>
        </Show>

        <Show when={result()?.columns}>
          <button type="button" class={styles.askAI} title={t().results.askAIHint(SHARED_ROWS)} onClick={askAI}>
            <Sparkles /> {t().results.askAI}
          </button>
        </Show>

        <CopyMenu
          tabId={props.tabId}
          run={props.run}
          batch={props.batch}
          result={result()}
          view={view}
          selection={selectedRow() !== undefined ? { row: selectedRow()! } : selection() && { cell: selection()! }}
          rowValues={rowValues}
          copySelection={() => grid?.copy()}
        />
      </header>

      <Show when={editError()}>
        {(e) => (
          <div class={styles.editError} role="alert">
            <CircleX />
            <div>
              <b>{e().title}</b>
              <p>{e().message}</p>
            </div>
            <button
              type="button"
              class={styles.tool}
              aria-label={t().common.close}
              title={t().common.close}
              onClick={() => setEditError(undefined)}
            >
              <X />
            </button>
          </div>
        )}
      </Show>

      <Switch>
        <Match when={result()?.columns && result()}>
          {(r) => (
            <ResultGrid
              columns={r().columns!}
              rows={shown()}
              sort={sort()}
              onSort={(column) => setSort((current) => nextSort(current, column))}
              resetKey={`${props.run.startedAt}:${props.run.selected}:${sort()?.column}:${sort()?.dir}:${filter()}`}
              edit={editable() ? gridEdit : undefined}
              onSelect={setSelection}
              onSelectRow={setSelectedRow}
              controls={(c) => (grid = c)}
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

function LoadMore(props: { tabId: number; batch: Batch; index: number; blocked: boolean }) {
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
      const page = await api.tabs.rows(props.tabId, runId!, index, serverOffset(result()), next());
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
      disabled={loading() || props.blocked}
      title={props.blocked ? t().edit.loadMoreBlocked : result().rereads ? t().results.rereadHint : undefined}
      onClick={load}
    >
      {loading() ? <Spinner /> : t().results.loadMore(formatCount(next()))}
    </button>
  );
}

function CopyMenu(props: {
  tabId: number;
  run: Run;
  batch: Batch;
  result: Result | undefined;
  view: View;
  /** What is selected in the grid: a whole row, or a cell. */
  selection: { row: number } | { cell: Position } | undefined;
  rowValues: (row: number) => Cell[];
  /** Copies the grid's selection, as ⌘C does. */
  copySelection: () => void;
}) {
  const tables = () => props.batch.results.map((r, index) => ({ r, index })).filter(({ r }) => r.columns);
  const current = () => (props.result?.columns ? props.result : undefined);

  // All rows of a result: read from the server when only some were sent
  // (kept there, or by running the statement again), else the loaded ones.
  // `complete` is false past the server's limit (a million rows).
  const fullRows = async (index: number): Promise<{ rows: Cell[][]; complete: boolean }> => {
    const r = props.batch.results[index];
    if (!pageable(props.batch, index)) return { rows: r.rows ?? [], complete: !r.truncated };
    toast(r.rereads ? t().results.rereading : t().results.readingAll, "info");
    if (r.edited && !r.rereads) {
      // The server keeps the rows as they were read: those loaded here, which
      // were edited since, go as they are now, followed by the rest.
      const offset = serverOffset(r);
      const rest = await api.tabs.rows(props.tabId, props.batch.runId!, index, offset, 0);
      const complete = !rest.rowCountAtLeast && offset + rest.rows.length >= rest.rowCount;
      return { rows: [...(r.rows ?? []), ...rest.rows], complete };
    }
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

  const selectedRow = () => (props.selection && "row" in props.selection ? props.selection.row : undefined);
  const selectedCell = () => (props.selection && "cell" in props.selection ? props.selection.cell : undefined);

  // A row selected by its number: copies are of it alone.
  const copyRow = (format: "json" | "tsv") => {
    const r = current()!;
    const i = selectedRow()!;
    const row = props.rowValues(i);
    const text = format === "json" ? rowToJSON(r.columns!, row) : toDelimited(r.columns!, [row], "\t");
    copy(Promise.resolve(text), () => t().results.copiedRows(t().results.rowN(i + 1)));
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
          <Show when={current() && selectedRow() !== undefined}>
            <MenuGroup label={t().results.rowN(selectedRow()! + 1)}>
              <MenuItem onSelect={() => copyRow("json")}>{t().results.copyJson}</MenuItem>
              <MenuItem hint={t().results.tsvHint} onSelect={() => copyRow("tsv")}>
                {t().results.copyTsv}
              </MenuItem>
            </MenuGroup>
          </Show>
          <Show when={current() && selectedCell()}>
            <MenuGroup label={t().results.selectedCell}>
              <MenuItem hint="⌘C" onSelect={props.copySelection}>
                {t().results.copyCell}
              </MenuItem>
            </MenuGroup>
          </Show>
          <Show when={current()}>
            <MenuGroup label={t().results.current}>
              <Show when={selectedRow() === undefined}>
                <MenuItem onSelect={() => copyCurrent("json")}>{t().results.copyJson}</MenuItem>
                <MenuItem hint={t().results.tsvHint} onSelect={() => copyCurrent("tsv")}>
                  {t().results.copyTsv}
                </MenuItem>
              </Show>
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
