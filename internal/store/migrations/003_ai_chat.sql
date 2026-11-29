-- The AI chat of each tab, deleted with the tab. Messages are kept in the
-- form sent to the model, so that later requests repeat them byte for byte.
CREATE TABLE ai_messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    tab_id       INTEGER NOT NULL REFERENCES tabs (id) ON DELETE CASCADE,
    role         TEXT    NOT NULL,            -- user | assistant | tool
    content      TEXT    NOT NULL DEFAULT '', -- as sent to the model
    display      TEXT,                        -- what the chat shows, when it differs (user messages)
    reasoning    TEXT    NOT NULL DEFAULT '',
    tool_calls   TEXT,                        -- JSON array, assistant messages only
    tool_call_id TEXT    NOT NULL DEFAULT '',
    created_at   TEXT    NOT NULL
);
CREATE INDEX ai_messages_tab ON ai_messages (tab_id, id);
