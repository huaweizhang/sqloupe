import { createVirtualizer } from "@tanstack/solid-virtual";
import ArrowDown from "lucide-solid/icons/arrow-down";
import ArrowUp from "lucide-solid/icons/arrow-up";
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import type { Cell, Column } from "../../api/types";
import { delimitedLine } from "../../lib/export";
import type { NewCell } from "../../lib/result-edit";
import type { Sort } from "../../lib/result-view";
import { reportError, toast } from "../../state/toast";
import { ValueViewer } from "./ValueViewer";
import { t } from "../../i18n";
import styles from "./ResultGrid.module.css";

const ROW_HEIGHT = 26;
const HEADER_HEIGHT = 32;
const MIN_WIDTH = 72;
const MAX_WIDTH = 420;
// Horizontal padding (2 × 12) + right border + slack for sub-pixel rounding.
const CELL_PADDING = 30;
const SAMPLE_ROWS = 200;

export interface Position {
  row: number;
  col: number;
}

/**
 * Editing, when the result can be edited. Row indexes count the shown rows,
 * then the new rows after them.
 */
export interface GridEdit {
  /** New rows, shown after the rows. */
  added: () => readonly NewCell[][];
  /** What a cell shows, its pending value included; undefined = the default. */
  value: (row: number, col: number) => NewCell;
  state: (row: number) => "deleted" | "added" | undefined;
  changed: (row: number, col: number) => boolean;
  editable: (row: number, col: number) => boolean;
  set: (row: number, col: number, value: Cell) => void;
  toggleDelete: (row: number) => void;
  submit: () => void;
}

export interface GridControls {
  /** Selects a cell, or with `wholeRow` its row, and focuses the grid. */
  select: (p: Position, wholeRow?: boolean) => void;
  /** Copies the selected cell, or the selected row as a tab-separated line. */
  copy: () => void;
}

interface ResultGridProps {
  columns: Column[];
  /** The rows to show, already sorted and filtered. */
  rows: Cell[][];
  sort?: Sort;
  /** A click on a column's header. */
  onSort?: (column: number) => void;
  /**
   * Scroll and selection go back to the start when this changes; by default
   * when the rows do. Edited rows are new arrays without being new rows.
   */
  resetKey?: unknown;
  edit?: GridEdit;
  onSelect?: (p: Position | undefined) => void;
  /** The row selected as a whole (by its number), or undefined when a cell is. */
  onSelectRow?: (row: number | undefined) => void;
  controls?: (c: GridControls) => void;
}

/**
 * A virtualized grid. Only the visible rows are in the DOM, so a result of
 * any size scrolls smoothly; column widths are measured from the header and
 * a sample of rows. With `edit`, cells can be changed in place.
 */
export function ResultGrid(props: ResultGridProps) {
  let scroller!: HTMLDivElement;
  const [selected, setSelected] = createSignal<Position>();
  // A click on a row's number selects the row as a whole; `selected` keeps its column.
  const [wholeRow, setWholeRow] = createSignal(false);
  const [viewing, setViewing] = createSignal<Position>();
  // The cell being edited, and its text so far.
  const [editing, setEditing] = createSignal<Position>();
  const [text, setText] = createSignal("");
  let dirty = false;

  const count = () => props.rows.length + (props.edit?.added().length ?? 0);
  const valueAt = (row: number, col: number): NewCell =>
    props.edit ? props.edit.value(row, col) : props.rows[row]?.[col];

  const widths = createMemo(() => measureColumns(props.columns, props.rows));
  const gutterWidth = createMemo(() => Math.max(44, String(count()).length * 8 + 24));
  const lefts = createMemo(() => {
    let x = gutterWidth();
    return widths().map((w) => ((x += w), x - w));
  });
  const template = createMemo(() => [gutterWidth(), ...widths()].map((w) => `${w}px`).join(" "));
  const totalWidth = createMemo(() => widths().reduce((sum, w) => sum + w, gutterWidth()));

  const virtualizer = createVirtualizer({
    get count() {
      return count();
    },
    getScrollElement: () => scroller,
    estimateSize: () => ROW_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT,
    overscan: 12,
  });

  const clearSelection = () => {
    setSelected(undefined);
    setWholeRow(false);
  };

  createEffect(
    on(
      () => props.resetKey ?? props.rows,
      () => {
        setEditing(undefined);
        clearSelection();
        scroller.scrollTo(0, 0);
      },
      { defer: true },
    ),
  );
  // Rows can go (deleted, or filtered out): keep the selection on one that is there.
  createEffect(() => {
    const p = selected();
    if (!p || p.row < count()) return;
    if (count() === 0) clearSelection();
    else setSelected({ row: count() - 1, col: p.col });
  });
  createEffect(() => props.onSelect?.(selected()));
  createEffect(() => props.onSelectRow?.(wholeRow() ? selected()?.row : undefined));

  const select = (p: Position, whole = false) => {
    setSelected(p);
    setWholeRow(whole);
    virtualizer.scrollToIndex(p.row);
  };
  const toggleRow = (row: number) => {
    if (wholeRow() && selected()?.row === row) clearSelection();
    else select({ row, col: selected()?.col ?? 0 }, true);
  };
  props.controls?.({
    select: (p, whole) => {
      select(p, whole);
      scroller.focus();
    },
    copy: () => {
      copySelected();
      scroller.focus();
    },
  });

  const cell = (p: Position) => valueAt(p.row, p.col);
  const viewed = createMemo(() => {
    const p = viewing();
    return p ? { column: props.columns[p.col], value: cell(p) ?? null } : undefined;
  });

  /** Up and down keep a whole row selected; left and right go back to its cells. */
  const move = (dRow: number, dCol: number) => {
    const current = selected() ?? { row: 0, col: 0 };
    select(
      {
        row: clamp(current.row + dRow, 0, count() - 1),
        col: clamp(current.col + dCol, 0, props.columns.length - 1),
      },
      wholeRow() && dCol === 0,
    );
  };

  // --- editing ---

  const canEdit = (p: Position | undefined): p is Position => !!p && !!props.edit?.editable(p.row, p.col);

  /** Opens the cell's editor, with `initial` replacing its text when typing started it. */
  const startEdit = (p: Position, initial?: string) => {
    select(p);
    setText(initial ?? cell(p) ?? "");
    dirty = initial !== undefined;
    setEditing(p);
  };

  const finishEdit = (save: boolean, then?: [number, number]) => {
    const p = editing();
    if (!p) return;
    setEditing(undefined);
    if (save && dirty) props.edit?.set(p.row, p.col, text());
    if (then) move(...then);
    scroller.focus();
  };

  const onEditorKey = (e: KeyboardEvent) => {
    e.stopPropagation(); // the grid's keys do not apply while typing
    if (e.key === "Escape") {
      e.preventDefault();
      finishEdit(false);
    } else if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      finishEdit(true);
    } else if (e.key === "Tab") {
      e.preventDefault();
      finishEdit(true, [0, e.shiftKey ? -1 : 1]);
    }
  };

  const copySelected = async () => {
    const p = selected();
    if (!p) return toast(t().edit.selectFirst);
    try {
      if (wholeRow()) {
        const row = props.columns.map((_, col) => valueAt(p.row, col) ?? null);
        await navigator.clipboard.writeText(delimitedLine(row, "\t"));
        toast(t().results.copiedRows(t().results.rowN(p.row + 1)), "success");
      } else {
        await navigator.clipboard.writeText(cell(p) ?? "");
        toast(t().results.cellCopied, "success");
      }
    } catch (e) {
      reportError(e);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const page = Math.max(1, Math.floor(scroller.clientHeight / ROW_HEIGHT) - 1);
    // A whole row is not a cell: ↵, F2, space and typing do nothing to it.
    const p = wholeRow() ? undefined : selected();
    const keys: Record<string, () => void> = {
      Escape: clearSelection,
      ArrowUp: () => move(-1, 0),
      ArrowDown: () => move(1, 0),
      ArrowLeft: () => move(0, -1),
      ArrowRight: () => move(0, 1),
      PageUp: () => move(-page, 0),
      PageDown: () => move(page, 0),
      Enter: () => (canEdit(p) ? startEdit(p) : setViewing(p)),
      F2: () => canEdit(p) && startEdit(p),
      // The full value, also of a cell that ↵ would edit.
      " ": () => setViewing(p),
    };
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === "c") {
      e.preventDefault();
      copySelected();
    } else if (props.edit && mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      props.edit.submit();
    } else if (props.edit && mod && (e.key === "Backspace" || e.key === "Delete")) {
      e.preventDefault();
      const row = selected()?.row;
      if (row !== undefined) props.edit.toggleDelete(row);
    } else if (keys[e.key]) {
      e.preventDefault();
      keys[e.key]();
    } else if (canEdit(p) && e.key.length === 1 && !mod && !e.altKey && !e.isComposing && e.keyCode !== 229) {
      // Typing over a cell starts editing it, like a spreadsheet.
      e.preventDefault();
      startEdit(p, e.key);
    }
  };

  const isSelected = (row: number, col: number) => !wholeRow() && selected()?.row === row && selected()?.col === col;

  // Rows and the header stretch past the last column when the grid is narrow.
  const onGridClick = (e: MouseEvent) => {
    const target = e.target;
    if (
      target === scroller ||
      (target instanceof Element &&
        target.matches(`.${styles.canvas}, .${styles.row}, .${styles.header}, .${styles.headerGutter}`))
    ) {
      clearSelection();
    }
  };

  return (
    <>
      <div ref={scroller} class={styles.scroller} tabIndex={0} onKeyDown={onKeyDown} onClick={onGridClick}>
        <div
          class={styles.canvas}
          style={{ width: `${totalWidth()}px`, height: `${HEADER_HEIGHT + virtualizer.getTotalSize()}px` }}
        >
          <div class={styles.header} style={{ "grid-template-columns": template(), height: `${HEADER_HEIGHT}px` }}>
            <div class={`${styles.gutter} ${styles.headerGutter}`} />
            <For each={props.columns}>
              {(column, i) => (
                <button
                  type="button"
                  class={styles.headerCell}
                  classList={{
                    [styles.numeric]: column.kind === "number",
                    [styles.sorted]: props.sort?.column === i(),
                  }}
                  title={t().results.sortHint}
                  aria-sort={
                    props.sort?.column === i() ? (props.sort.dir === "asc" ? "ascending" : "descending") : undefined
                  }
                  onClick={() => props.onSort?.(i())}
                >
                  <span class={styles.columnName}>{column.name}</span>
                  <span class={styles.columnType}>{column.type}</span>
                  <Show when={props.sort?.column === i() && props.sort} keyed>
                    {(sort) =>
                      sort.dir === "asc" ? <ArrowUp class={styles.sortIcon} /> : <ArrowDown class={styles.sortIcon} />
                    }
                  </Show>
                </button>
              )}
            </For>
          </div>

          <For each={virtualizer.getVirtualItems()}>
            {(item) => {
              const rowState = () => props.edit?.state(item.index);
              return (
                <div
                  class={styles.row}
                  classList={{
                    [styles.stripe]: item.index % 2 === 1,
                    [styles.selectedRow]: selected()?.row === item.index,
                    [styles.wholeRow]: wholeRow() && selected()?.row === item.index,
                    [styles.deletedRow]: rowState() === "deleted",
                    [styles.addedRow]: rowState() === "added",
                  }}
                  style={{
                    "grid-template-columns": template(),
                    transform: `translateY(${HEADER_HEIGHT + item.start}px)`,
                  }}
                >
                  <div
                    class={styles.gutter}
                    title={t().results.selectRowHint}
                    onMouseDown={() => toggleRow(item.index)}
                  >
                    {rowState() === "added" ? "+" : item.index + 1}
                  </div>
                  <For each={props.columns}>
                    {(column, col) => {
                      const value = () => valueAt(item.index, col());
                      return (
                        <div
                          class={`${styles.cell} ${styles[column.kind] ?? ""}`}
                          classList={{
                            [styles.null]: value() == null,
                            [styles.changed]: props.edit?.changed(item.index, col()),
                            [styles.selectedCell]: isSelected(item.index, col()),
                          }}
                          onMouseDown={() => {
                            setSelected({ row: item.index, col: col() });
                            setWholeRow(false);
                          }}
                          onDblClick={(e) => {
                            const p = { row: item.index, col: col() };
                            if (canEdit(p) && !e.altKey) startEdit(p);
                            else setViewing(p);
                          }}
                        >
                          {value() === undefined ? t().edit.default : (value() ?? "NULL")}
                        </div>
                      );
                    }}
                  </For>
                </div>
              );
            }}
          </For>

          <Show when={editing()}>
            {(p) => (
              <textarea
                ref={(el) =>
                  queueMicrotask(() => {
                    el.focus();
                    el.setSelectionRange(el.value.length, el.value.length);
                  })
                }
                class={styles.editor}
                classList={{ [styles.numeric]: props.columns[p().col]?.kind === "number" }}
                style={{
                  top: `${HEADER_HEIGHT + p().row * ROW_HEIGHT}px`,
                  left: `${lefts()[p().col]}px`,
                  width: `${Math.max(widths()[p().col], 160)}px`,
                }}
                rows={Math.min(8, text().split("\n").length)}
                spellcheck={false}
                title={t().edit.hint}
                value={text()}
                onInput={(e) => {
                  dirty = true;
                  setText(e.currentTarget.value);
                }}
                onKeyDown={onEditorKey}
                onBlur={() => finishEdit(true)}
              />
            )}
          </Show>
        </div>
      </div>

      <ValueViewer
        cell={viewed()}
        onClose={() => {
          setViewing(undefined);
          scroller.focus();
        }}
      />
    </>
  );
}

let measureContext: CanvasRenderingContext2D | null = null;

function measureColumns(columns: Column[], rows: Cell[][]): number[] {
  measureContext ??= document.createElement("canvas").getContext("2d");
  const ctx = measureContext!;
  const css = getComputedStyle(document.documentElement);
  const mono = `12px ${css.getPropertyValue("--font-mono")}`;
  const ui = `600 12px ${css.getPropertyValue("--font-ui")}`;
  const small = `11px ${css.getPropertyValue("--font-mono")}`;
  const sample = rows.slice(0, SAMPLE_ROWS);

  return columns.map((column, i) => {
    ctx.font = ui;
    let width = ctx.measureText(column.name).width;
    ctx.font = small;
    // + the type, and room for the sort arrow.
    width += ctx.measureText(column.type).width + 8 + 16;

    ctx.font = mono;
    for (const row of sample) {
      const text = row[i] ?? "NULL";
      // Anything this long is clipped anyway; skip measuring all of it.
      width = Math.max(width, ctx.measureText(text.length > 80 ? text.slice(0, 80) : text).width);
      if (width >= MAX_WIDTH) break;
    }
    return Math.round(clamp(width + CELL_PADDING, MIN_WIDTH, MAX_WIDTH));
  });
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}
