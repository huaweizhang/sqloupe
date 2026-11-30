-- A query that stopped reading at the row limit knows only a lower bound of
-- its row count: row_count is then "at least".
ALTER TABLE history ADD COLUMN row_count_at_least INTEGER NOT NULL DEFAULT 0;
