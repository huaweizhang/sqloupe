import { createSignal } from "solid-js";
import { api } from "../api/client";
import type { Catalog } from "../api/types";
import { errorMessage } from "./toast";

export interface CatalogState {
  /** The last catalog loaded; kept while a refresh is in flight. */
  catalog?: Catalog;
  loading: boolean;
  error?: string;
}

// Per connection id. Snapshots in a signal, like query results: a catalog can
// be large and is only ever replaced, never edited.
const [catalogs, setCatalogs] = createSignal<ReadonlyMap<number, CatalogState>>(new Map());
const inFlight = new Map<number, Promise<void>>();

export const catalogOf = (connectionId: number | null | undefined) =>
  connectionId ? catalogs().get(connectionId) : undefined;

function update(connectionId: number, state: CatalogState | undefined) {
  setCatalogs((prev) => {
    const next = new Map(prev);
    if (state) next.set(connectionId, state);
    else next.delete(connectionId);
    return next;
  });
}

/** Loads the catalog unless it is already loaded or loading. */
export function ensureCatalog(connectionId: number) {
  if (!catalogs().has(connectionId)) loadCatalog(connectionId);
}

/** (Re)loads the catalog; concurrent calls share one request. */
export function loadCatalog(connectionId: number): Promise<void> {
  const pending = inFlight.get(connectionId);
  if (pending) return pending;

  const previous = catalogs().get(connectionId)?.catalog;
  update(connectionId, { catalog: previous, loading: true });
  // A request superseded by forgetCatalog() must not write its stale result.
  const current = () => inFlight.get(connectionId) === request;
  const request: Promise<void> = api.connections
    .catalog(connectionId)
    .then(
      (catalog) => {
        if (current()) update(connectionId, { catalog, loading: false });
      },
      (e) => {
        if (current()) update(connectionId, { catalog: previous, loading: false, error: errorMessage(e) });
      },
    )
    .finally(() => {
      if (current()) inFlight.delete(connectionId);
    });
  inFlight.set(connectionId, request);
  return request;
}

/** Reloads a catalog that has been loaded before, e.g. after DDL ran. */
export function refreshCatalog(connectionId: number) {
  if (catalogs().has(connectionId)) loadCatalog(connectionId);
}

/** Drops a cached catalog, e.g. after its connection was edited or deleted. */
export function forgetCatalog(connectionId: number) {
  inFlight.delete(connectionId);
  update(connectionId, undefined);
}
