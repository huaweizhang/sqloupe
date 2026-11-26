-- AUTOINCREMENT: ids are never reused, so a stale reference (an open
-- session, a cached editor state, a history entry) can never point at a
-- different row.
CREATE TABLE connections (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT    NOT NULL,
    driver       TEXT    NOT NULL CHECK (driver IN ('postgres', 'mysql')),
    host         TEXT    NOT NULL,
    port         INTEGER NOT NULL,
    username     TEXT    NOT NULL DEFAULT '',
    password_enc BLOB,
    database     TEXT    NOT NULL DEFAULT '',
    tls          TEXT    NOT NULL DEFAULT 'prefer',
    color        TEXT    NOT NULL DEFAULT '',
    readonly     INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT    NOT NULL,
    updated_at   TEXT    NOT NULL
);

CREATE TABLE history (
    id              INTEGER PRIMARY KEY,
    connection_id   INTEGER,
    connection_name TEXT    NOT NULL,
    sql             TEXT    NOT NULL,
    status          TEXT    NOT NULL CHECK (status IN ('ok', 'error', 'cancelled', 'timeout')),
    error           TEXT    NOT NULL DEFAULT '',
    row_count       INTEGER NOT NULL DEFAULT 0,
    duration_ms     REAL    NOT NULL,
    started_at      TEXT    NOT NULL
);
CREATE INDEX history_connection ON history (connection_id, id);

CREATE TABLE tabs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT    NOT NULL,
    content       TEXT    NOT NULL DEFAULT '',
    connection_id INTEGER REFERENCES connections (id) ON DELETE SET NULL,
    position      INTEGER NOT NULL,
    updated_at    TEXT    NOT NULL
);

CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
