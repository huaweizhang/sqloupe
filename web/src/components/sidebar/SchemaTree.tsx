import ChevronRight from "lucide-solid/icons/chevron-right";
import Copy from "lucide-solid/icons/copy";
import Database from "lucide-solid/icons/database";
import Eye from "lucide-solid/icons/eye";
import Folder from "lucide-solid/icons/folder";
import KeyRound from "lucide-solid/icons/key-round";
import Play from "lucide-solid/icons/play";
import Search from "lucide-solid/icons/search";
import Table2 from "lucide-solid/icons/table-2";
import { createMemo, createSignal, For, Match, onMount, Show, Switch } from "solid-js";
import type { Catalog, CatalogSchema, CatalogTable, Connection } from "../../api/types";
import { formatCount } from "../../lib/format";
import { qualifiedName } from "../../lib/sql-ident";
import { activeTab, openAndRun } from "../../state/app";
import { catalogOf, ensureCatalog, loadCatalog } from "../../state/catalog";
import { reportError, toast } from "../../state/toast";
import { Button, IconButton } from "../ui/Button";
import { t } from "../../i18n";
import styles from "./SchemaTree.module.css";

const PREVIEW_ROWS = 100;

// Nodes whose open state differs from their default, kept across view switches.
const [toggled, setToggled] = createSignal<ReadonlySet<string>>(new Set());

function toggle(key: string) {
  setToggled((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
}

/** The structure of one connection, unfolded under it in the connection list. */
export function SchemaTree(props: { connection: Connection }) {
  const catalogState = () => catalogOf(props.connection.id);
  const [filter, setFilter] = createSignal("");
  onMount(() => ensureCatalog(props.connection.id));

  return (
    <div class={styles.tree}>
      <Switch>
        <Match when={catalogState()?.catalog}>
          {(catalog) => (
            <>
              <div class={styles.search}>
                <Search />
                <input
                  type="search"
                  placeholder={t().schema.filterPlaceholder}
                  aria-label={t().schema.filterLabel(props.connection.name)}
                  spellcheck={false}
                  value={filter()}
                  onInput={(e) => setFilter(e.currentTarget.value)}
                />
              </div>
              <Show when={catalogState()?.error}>
                <p class={styles.error}>{t().schema.refreshFailed(catalogState()!.error!)}</p>
              </Show>
              <Schemas catalog={catalog()} connection={props.connection} filter={filter().trim().toLowerCase()} />
            </>
          )}
        </Match>
        <Match when={catalogState()?.error}>
          {(error) => (
            <div class={styles.empty}>
              <p class={styles.error}>{error()}</p>
              <Button size="sm" onClick={() => loadCatalog(props.connection.id)}>
                {t().common.retry}
              </Button>
            </div>
          )}
        </Match>
        <Match when={true}>
          <p class={styles.empty}>{t().common.loading}</p>
        </Match>
      </Switch>
    </div>
  );
}

function Schemas(props: { catalog: Catalog; connection: Connection; filter: string }) {
  const visible = createMemo(() => {
    const f = props.filter;
    if (!f) return props.catalog.schemas;
    return props.catalog.schemas
      .map((s) => ({ ...s, tables: s.tables.filter((table) => table.name.toLowerCase().includes(f)) }))
      .filter((s) => s.tables.length > 0);
  });
  const single = () => props.catalog.schemas.length === 1;

  return (
    <Show
      when={visible().length > 0}
      fallback={<p class={styles.empty}>{props.filter ? t().schema.noMatch : t().schema.noTables}</p>}
    >
      <ul class={styles.list} role="tree">
        <For each={visible()}>
          {(schema) => (
            <SchemaNode
              schema={schema}
              catalog={props.catalog}
              connection={props.connection}
              openByDefault={single() || schema.name === (activeTab()?.database || props.catalog.defaultSchema)}
              forceOpen={!!props.filter}
            />
          )}
        </For>
      </ul>
      <Show when={props.catalog.truncated}>
        <p class={styles.note}>{t().schema.partial}</p>
      </Show>
    </Show>
  );
}

interface SchemaNodeProps {
  schema: CatalogSchema;
  catalog: Catalog;
  connection: Connection;
  /** The default schema (or the only one) starts expanded; a click flips it. */
  openByDefault: boolean;
  /** While filtering, every schema with a match is shown expanded. */
  forceOpen: boolean;
}

function SchemaNode(props: SchemaNodeProps) {
  const key = () => `${props.connection.id}/${props.schema.name}`;
  const open = () => props.forceOpen || toggled().has(key()) !== props.openByDefault;
  const Icon = props.connection.driver === "mysql" ? Database : Folder;

  return (
    <li role="treeitem" aria-expanded={open()}>
      <button type="button" class={`${styles.row} ${styles.level0}`} onClick={() => toggle(key())}>
        <ChevronRight class={styles.chevron} classList={{ [styles.open]: open() }} />
        <Icon class={styles.icon} />
        <span class={styles.name}>{props.schema.name}</span>
        <span class={styles.count}>{formatCount(props.schema.tables.length)}</span>
      </button>
      <Show when={open()}>
        <ul role="group" class={styles.list}>
          <For each={props.schema.tables}>
            {(table) => (
              <TableNode
                table={table}
                schema={props.schema.name}
                catalog={props.catalog}
                connection={props.connection}
              />
            )}
          </For>
        </ul>
      </Show>
    </li>
  );
}

function TableNode(props: { table: CatalogTable; schema: string; catalog: Catalog; connection: Connection }) {
  const key = () => `${props.connection.id}/${props.schema}/${props.table.name}`;
  const open = () => toggled().has(key());
  const nameIn = (defaultSchema: string) =>
    qualifiedName(props.connection.driver, props.schema, props.table.name, defaultSchema);

  // The preview opens a tab in the default database; a copied name is for
  // the current tab, which may have chosen another one.
  const preview = () => {
    const sql = `SELECT * FROM ${nameIn(props.catalog.defaultSchema)} LIMIT ${PREVIEW_ROWS};`;
    openAndRun(sql, props.connection.id).catch(reportError);
  };
  const copyName = async () => {
    const name = nameIn(activeTab()?.database || props.catalog.defaultSchema);
    await navigator.clipboard.writeText(name);
    toast(t().schema.copiedName(name), "success");
  };

  return (
    <li role="treeitem" aria-expanded={open()}>
      <div class={`${styles.row} ${styles.level1}`} onClick={() => toggle(key())}>
        <ChevronRight class={styles.chevron} classList={{ [styles.open]: open() }} />
        <Show when={props.table.kind === "view"} fallback={<Table2 class={styles.icon} />}>
          <Eye class={styles.icon} />
        </Show>
        <span
          class={styles.name}
          title={
            (props.table.kind === "view" ? t().schema.view(props.table.name) : props.table.name) +
            (props.table.comment ? `\n${props.table.comment}` : "")
          }
        >
          {props.table.name}
        </span>
        <span class={styles.actions} onClick={(e) => e.stopPropagation()}>
          <IconButton title={t().schema.preview(PREVIEW_ROWS)} onClick={preview}>
            <Play />
          </IconButton>
          <IconButton title={t().schema.copyName} onClick={copyName}>
            <Copy />
          </IconButton>
        </span>
      </div>
      <Show when={open()}>
        <ul role="group" class={styles.list}>
          <For each={props.table.columns}>
            {(column) => (
              <li
                role="treeitem"
                class={`${styles.row} ${styles.level2} ${styles.column}`}
                title={`${column.name} ${column.type}${column.notNull ? " NOT NULL" : ""}${column.primaryKey ? t().schema.primaryKey : ""}${column.comment ? `\n${column.comment}` : ""}`}
              >
                <Show when={column.primaryKey} fallback={<span class={styles.icon} />}>
                  <KeyRound class={`${styles.icon} ${styles.key}`} />
                </Show>
                <span class={styles.name}>{column.name}</span>
                <span class={styles.type}>{column.type}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </li>
  );
}
