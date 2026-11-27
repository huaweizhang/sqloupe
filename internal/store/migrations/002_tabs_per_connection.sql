-- Every tab now belongs to one connection for good, is deleted with it, and
-- may pick the database (MySQL) or schema (PostgreSQL) its queries use.

-- Tabs that never had a connection go to the first one, so their text is kept;
-- with no connection at all there is nowhere to keep them.
UPDATE tabs SET connection_id = (SELECT min(id) FROM connections) WHERE connection_id IS NULL;
DELETE FROM tabs WHERE connection_id IS NULL;

CREATE TABLE tabs_new (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    title         TEXT    NOT NULL,
    content       TEXT    NOT NULL DEFAULT '',
    database      TEXT    NOT NULL DEFAULT '',
    position      INTEGER NOT NULL,
    updated_at    TEXT    NOT NULL
);
INSERT INTO tabs_new (id, connection_id, title, content, position, updated_at)
SELECT id, connection_id, title, content, position, updated_at FROM tabs;

-- Carry over the id counter: ids of tabs closed earlier must stay unused.
DELETE FROM sqlite_sequence WHERE name = 'tabs_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'tabs_new', seq FROM sqlite_sequence WHERE name = 'tabs';

DROP TABLE tabs;
ALTER TABLE tabs_new RENAME TO tabs;
CREATE INDEX tabs_connection ON tabs (connection_id, position);
