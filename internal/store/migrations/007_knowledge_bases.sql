-- A knowledge base becomes a thing of its own, used by one connection or
-- shared by several on equal terms: entries belong to the base, not to a
-- connection, so they outlive any single member and go with the last one.
-- (006 was a draft that never shipped; a database it touched keeps an
-- unused connections.knowledge_from column.)
CREATE TABLE knowledge_bases (
    id INTEGER PRIMARY KEY AUTOINCREMENT
);

-- Every connection starts with a base of its own, holding its entries.
INSERT INTO knowledge_bases (id) SELECT id FROM connections;
ALTER TABLE connections ADD COLUMN knowledge_base_id INTEGER REFERENCES knowledge_bases (id);
UPDATE connections SET knowledge_base_id = id;
CREATE INDEX connections_knowledge_base ON connections (knowledge_base_id);

-- Entries keep their ids: saved chats refer to them.
CREATE TABLE ai_knowledge_new (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    base_id    INTEGER NOT NULL REFERENCES knowledge_bases (id) ON DELETE CASCADE,
    topic      TEXT    NOT NULL,
    content    TEXT    NOT NULL,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL
);
INSERT INTO ai_knowledge_new (id, base_id, topic, content, created_at, updated_at)
SELECT id, connection_id, topic, content, created_at, updated_at FROM ai_knowledge;
-- Nor are the ids of deleted entries handed out again: the new table takes
-- over the old one's counter. sqlite_sequence has no unique key, so the row
-- the copy just made is updated in place (it exists once a row was copied;
-- an empty table has no counter worth keeping).
UPDATE sqlite_sequence
SET seq = (SELECT seq FROM sqlite_sequence WHERE name = 'ai_knowledge')
WHERE name = 'ai_knowledge_new'
  AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'ai_knowledge');
DROP TABLE ai_knowledge;
ALTER TABLE ai_knowledge_new RENAME TO ai_knowledge;
CREATE INDEX ai_knowledge_base ON ai_knowledge (base_id, id);
