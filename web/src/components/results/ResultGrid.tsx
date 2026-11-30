import { createVirtualizer } from "@tanstack/solid-virtual";
import ArrowDown from "lucide-solid/icons/arrow-down";
import ArrowUp from "lucide-solid/icons/arrow-up";
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import type { Cell, Column } from "../../api/types";
import type { Sort } from "../../lib/result-view";
import { toast } from "../../state/toast";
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

interface Position {
  row: number;
  col: number;
}

interface ResultGridProps {
  columns: Column[];
  /** The rows to show, already sorted and filtered. */
  rows: Cell[][];
  sort?: Sort;
  /** A click on a column's header. */
  onSort?: (column: number) => void;
}

/**
 * A virtualized, read-only grid. Only the visible rows are in the DOM, so a
 * result of any size scrolls smoothly; column widths are measured from the
 * header and a sample of rows.
 */
export function ResultGrid(props: ResultGridProps) {
  let scroller!: HTMLDivElement;
  const [selected, setSelected] = createSignal<Position>();
  const [viewing, setViewing] = createSignal<Position>();

  const widths = createMemo(() => measureColumns(props.columns, props.rows));
  const gutterWidth = createMemo(() => Math.max(44, String(props.rows.length).length * 8 + 24));
  const template = createMemo(() => [gutterWidth(), ...widths()].map((w) => `${w}px`).join(" "));
  const totalWidth = createMemo(() => widths().reduce((sum, w) => sum + w, gutterWidth()));

  const virtualizer = createVirtualizer({
    get count() {
      return props.rows.length;
    },
    getScrollElement: () => scroller,
    estimateSize: () => ROW_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT,
    overscan: 12,
  });

  createEffect(
    on(
      () => props.rows,
      () => {
        setSelected(undefined);
        scroller.scrollTo(0, 0);
      },
      { defer: true },
    ),
  );

  const cell = (p: Position) => props.rows[p.row]?.[p.col];
  const viewed = createMemo(() => {
    const p = viewing();
    return p ? { column: props.columns[p.col], value: cell(p) ?? null } : undefined;
  });

  const move = (dRow: number, dCol: number) => {
    const current = selected() ?? { row: 0, col: 0 };
    const next = {
      row: clamp(current.row + dRow, 0, props.rows.length - 1),
      col: clamp(current.col + dCol, 0, props.columns.length - 1),
    };
    setSelected(next);
    virtualizer.scrollToIndex(next.row);
  };

  const copySelected = async () => {
    const p = selected();
    if (!p) return;
    await navigator.clipboard.writeText(cell(p) ?? "");
    toast(t().results.cellCopied, "success");
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const page = Math.max(1, Math.floor(scroller.clientHeight / ROW_HEIGHT) - 1);
    const keys: Record<string, () => void> = {
      ArrowUp: () => move(-1, 0),
      ArrowDown: () => move(1, 0),
      ArrowLeft: () => move(0, -1),
      ArrowRight: () => move(0, 1),
      PageUp: () => move(-page, 0),
      PageDown: () => move(page, 0),
      Enter: () => setViewing(selected()),
    };
    if ((e.metaKey || e.ctrlKey) && e.key === "c") {
      e.preventDefault();
      copySelected();
    } else if (keys[e.key]) {
      e.preventDefault();
      keys[e.key]();
    }
  };

  const isSelected = (row: number, col: number) => selected()?.row === row && selected()?.col === col;

  return (
    <>
      <div ref={scroller} class={styles.scroller} tabIndex={0} onKeyDown={onKeyDown}>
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
            {(item) => (
              <div
                class={styles.row}
                classList={{
                  [styles.stripe]: item.index % 2 === 1,
                  [styles.selectedRow]: selected()?.row === item.index,
                }}
                style={{
                  "grid-template-columns": template(),
                  transform: `translateY(${HEADER_HEIGHT + item.start}px)`,
                }}
              >
                <div class={styles.gutter}>{item.index + 1}</div>
                <For each={props.rows[item.index]}>
                  {(value, col) => (
                    <div
                      class={`${styles.cell} ${styles[props.columns[col()].kind] ?? ""}`}
                      classList={{
                        [styles.null]: value === null,
                        [styles.selectedCell]: isSelected(item.index, col()),
                      }}
                      onMouseDown={() => setSelected({ row: item.index, col: col() })}
                      onDblClick={() => setViewing({ row: item.index, col: col() })}
                    >
                      {value ?? "NULL"}
                    </div>
                  )}
                </For>
              </div>
            )}
          </For>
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
