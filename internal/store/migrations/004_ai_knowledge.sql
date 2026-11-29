-- What the AI has learned about a connection's database, from queries the
-- user confirmed: where data lives, how tables join, what codes mean. The AI
-- writes and revises the entries; they go with every chat on the connection.
CREATE TABLE ai_knowledge (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    topic         TEXT    NOT NULL,
    content       TEXT    NOT NULL,
    created_at    TEXT    NOT NULL,
    updated_at    TEXT    NOT NULL
);
CREATE INDEX ai_knowledge_connection ON ai_knowledge (connection_id, id);
