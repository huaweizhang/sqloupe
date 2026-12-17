# sqloupe

[中文](README.md) | English

A local SQL client for PostgreSQL and MySQL. It is a single binary: start it and use it in your browser.

- **Fast**: about 10 ms from cold start to ready. All front-end assets are embedded in the binary and served from memory.
- **Exact**: every value comes back as text, so `bigint` and `numeric`/`decimal` never lose precision, and NULL is always distinct from an empty string.
- **Works like a command-line client**: each tab keeps its own connection, so `BEGIN`, `SET` and temporary tables last across runs.
- **Edit data in the results**: change cells, add rows, delete rows, then click the up arrow to write them all to the database at once; they apply together or not at all.
- **AI that writes SQL**: it searches the schema by business terms and reads the table structure before writing, then checks the names it used; when you confirm a result is right, it remembers what it worked out in a knowledge base, so it gets better with use. No data from query results is sent to the model by default.
- **Cross-database queries**: one script queries several connections step by step and joins the results locally.

![Demo: describe the data you want, the AI searches the schema, reads the table structure, writes the SQL into the editor, and the query runs](docs/screenshots/demo.gif)

## Install

**Download**: get the archive for your system from the [Releases](https://github.com/huaweizhang/sqloupe/releases) page (macOS and Linux on arm64/amd64, and Windows amd64), unpack it and run `sqloupe`, which opens http://127.0.0.1:4580. `checksums.txt` lists the SHA-256 of every archive.

The binaries are not signed by Apple, so on first run macOS may say the app "cannot be opened" or "is damaged". Once you are sure the file came from the Releases page, remove the quarantine flag and run it again:

```sh
xattr -d com.apple.quarantine ./sqloupe
```

**Build from source** (needs Go 1.26+ and Node 20+):

```sh
git clone https://github.com/huaweizhang/sqloupe.git
cd sqloupe
make            # builds the frontend, then bin/sqloupe
./bin/sqloupe
```

`go install` is not supported: the built frontend is not in the repository, so a binary installed that way has no UI.

## Usage

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/main-dark.png">
  <img alt="The sqloupe main window: connections and schema on the left, the SQL editor and results on the right; IDs above 2^53 and numeric(18,4) amounts are shown exactly, and NULL is shown apart from empty strings" src="docs/screenshots/main-light.png">
</picture>

| Flag | Default | Description |
|---|---|---|
| `-addr` | `127.0.0.1:4580` | Listen address. Only loopback addresses are allowed. |
| `-data` | `~/Library/Application Support/sqloupe` (env `SQLOUPE_DATA`) | Data directory |
| `-key-store` | `auto` | Where the encryption key is kept: `auto` (the keychain on macOS, a file elsewhere), `keychain` or `file`. See [Data and security](#data-and-security). |
| `-open` | `true` | Open the browser on start |
| `-version` | | Print the version and exit |

The UI is in English or Chinese: it follows the browser's language by default, and Settings → Language switches it at once.

The page is organized by connection. Pick a connection in the list on the left: its schema tree expands below it, and the query tabs on the right belong to it. Only the selected connection is expanded; click it again to collapse it. Each connection remembers its open tabs and which one was active, and switching connections does not interrupt a running query. A tab's connection is fixed once the tab is created. Deleting a connection deletes its tabs too, and the confirm button says how many queries will go.

**SSH tunnel**: when the database can only be reached from a bastion host, turn on "Connect through an SSH tunnel" in the connection settings and fill in the SSH server's address, user and authentication; it works like `ssh -L`. Authentication is a password, a private key file (such as `~/.ssh/id_ed25519`, with its passphrase if it has one), or ssh-agent (the agent `SSH_AUTH_SOCK` pointed to when sqloupe started). Enter the database "Host" as the SSH server sees it (an internal IP, or `127.0.0.1`); names are resolved on the SSH server too. SSH passwords and key passphrases are encrypted like database passwords.
- **Host keys**: checked against `~/.ssh/known_hosts` first. If the server is not in it, "Test connection" shows its key fingerprint; once you have checked it, "Trust this key and retry" saves the key with the connection. A key that changes later is refused with a warning, never accepted silently. Changing the SSH host or port forgets the trusted key.
- Each tab's session has an SSH connection of its own, which cancels and early stops at the row limit go through too. An idle tunnel sends a keepalive every 30 seconds; if the SSH connection drops, the next run reconnects (an open transaction is lost).
- Jump hosts (ProxyJump) and `~/.ssh/config` are not supported. ssh-agent works through `SSH_AUTH_SOCK` (a Unix socket), so not on Windows: use a key file there.

The drop-down above the editor picks the database the query runs in: a database on MySQL, a schema on PostgreSQL. It matches the first level of the schema tree, and empty databases can be picked too. Once one is picked, table names need no prefix, and completion offers that database's tables directly. Each run first switches to the picked database: MySQL runs `USE`; PostgreSQL sets `search_path` to "the picked schema, public", keeping public so extension functions installed there still work. A `USE` written in the script therefore only lasts for that run. Going back to "Default" returns to the default database from the connection settings. A MySQL connection with no default database cannot be "unselected", and the session stays in the last database picked. After an error inside a PostgreSQL transaction, the schema is not switched until you `ROLLBACK`, so the `ROLLBACK` itself can still get through.

Under each connection, the schema tree shows schemas (databases on MySQL), then tables and views, then columns. Primary key columns have a key icon, and tables can be filtered by name. Hovering over a table shows two buttons. One opens its data in a new tab by running `SELECT * … LIMIT 100`; the other, "Copy name", copies the table name. Copying takes the current tab's database into account and adds the database prefix and quotes when needed. The schema refreshes on its own after `CREATE`, `ALTER`, `DROP`, `RENAME` or `COMMIT`. To refresh by hand, hover over the connection and click its refresh button.

The "Copy" menu at the top right of the results copies the current result as JSON or TSV, or exports a CSV file. When one run produces several result sets, "Copy all as JSON" gives `[{ "statement": …, "rows": [...] }, …]`. In JSON, numbers, booleans and JSON columns keep their types, and big integers and high-precision decimals are kept exactly. Duplicate column names are renamed, for example to `id` and `id_2`. Copy and export include only the rows that were loaded, and you are told when a result was truncated.

Click a column name to sort by that column (ascending, descending, off). Number columns compare as numbers, exactly even for big integers and high-precision decimals, and NULLs always come last. The "Filter" box in the results bar keeps the rows in which any column contains the text you type (type `null` to find NULLs). Sorting and filtering happen in the browser, on the loaded rows only; the filter box says so when a result was truncated. Copying the current result and exporting CSV follow the grid's current sort and filter, while "Copy all as JSON" still gives every loaded row in the original order.

**Editing data**: when the columns of a result taken straight from a table (rather than computed by an expression) all come from the same table and include that table's primary key (or, without one, a unique key of NOT NULL columns), you can change it in the grid. Double-click a cell, or select it and press `↵` or just type, to edit it: `↵` confirms, `⇧↵` adds a line, `Tab` moves to the next column, `Esc` cancels. "NULL" and "''" in the results bar set the selected cell to NULL or to the empty string (two different things); "+" adds a row, whose untouched columns show DEFAULT and get their defaults; the bin or `⌘⌫` deletes the selected row, and again restores it. Changed cells are yellow, new rows green, rows to delete struck through. When you are done, click the up arrow in the results bar (or press `⌘S` in the grid) to write everything to the database at once:

![Editing data: change a price and a stock count, set a note to NULL, delete a row, add a row, then write them all with the up arrow; the grid then shows the values the database stored](docs/screenshots/edit.gif)

- It runs in the tab's session; the `UPDATE`, `INSERT` and `DELETE` statements find rows by their key and go into the history. The changes apply together or not at all: if one fails (the row was deleted or its key changed meanwhile, a constraint refuses it), all of them are undone and stay in the grid, to fix and write again.
- When the tab has an open transaction, the changes go into it (behind a savepoint, so a failure undoes only them) and are not committed for you; likewise with MySQL's autocommit off.
- Afterwards the grid shows the rows as the database stored them: defaults, generated keys, converted values.
- What mostly counts is the table each column of the result is taken from, not how many tables the SQL joins: the result of a `JOIN` can be edited too, as long as the columns it selects all come from one table and include that table's primary key.
- A result is read-only when its columns come from several tables or from a view, it lacks part of the key, it is a cross-database step, the connection is read-only, or its rows are groups made by `GROUP BY` or aggregates (`count`, `sum`, `max`, `group_concat` and so on), since a grouped row is not a row of the table. Grouping is read from the statement: `GROUP BY`, `HAVING` or an aggregate in the query itself, or in a subquery or CTE it reads its rows from, counts; a subquery that only filters or computes a value (such as `WHERE id IN (SELECT … GROUP BY …)`) does not, and neither do window calls (`count(*) OVER (…)`). User-defined aggregates are not recognised. A lock in the results bar tells why on hover. Expression columns (such as `upper(name)`) and binary columns are read-only. This is judged from the structure in the sidebar: refresh it for a table created elsewhere.
- Running again with changes not yet written asks first; write or discard them before loading more rows.

**Transactions**: after `BEGIN` in a tab (or with autocommit off), a ring appears next to the tab name, and the toolbar shows "Transaction open" with "Commit" and "Roll back" buttons. When a statement fails inside a PostgreSQL transaction, the mark turns red: the session refuses everything else until it is rolled back. Sessions live on the server, so the marks survive a page reload. Closing a tab with an open transaction, or changing its connection's settings, asks first, because it closes the connection and rolls the transaction back; deleting a connection says on its confirm button how many transactions will be rolled back. Closing only the browser page does not end a transaction: its locks are held until you come back to commit or roll back, or quit sqloupe (which rolls back every open transaction).

**History**: the clock button in the toolbar opens the run history. It lists the SQL run on the current connection, newest first; you can search it, or tick "All connections". Click an entry to insert it at the cursor (after the current statement). The inserted text is selected, so `⌘↵` runs it. Entries can be deleted one by one; "Clear" clears only what is listed (the current connection, or all connections).

Stored procedures, functions, triggers and events can be written directly, without `DELIMITER`. When a statement starts with `CREATE … PROCEDURE`, `FUNCTION`, `TRIGGER` or `EVENT`, the semicolons inside `BEGIN … END` do not split it. The same goes for `BEGIN ATOMIC` function bodies on PostgreSQL 14+. In other statements `BEGIN` still starts a transaction, and `BEGIN; …; COMMIT;` is split into separate statements as usual. MySQL also supports the mysql command-line `DELIMITER` directive, so `DELIMITER ;;` scripts from mysqldump run as they are. `DELIMITER` only takes effect at the start of a statement, on a line of its own. The client handles it and never sends it to the server. When you run the current statement or the selection inside a `DELIMITER //` section, the text recorded for that run starts with a `DELIMITER //` line, so it can be re-run on its own.

Drop `.sql` files onto the editor to insert their contents where you release the mouse. The inserted text is selected, so `⌘↵` runs just that file. Several files can be dropped at once. When you drop into an empty tab that still has the default name "Query N", the tab is renamed after the file. UTF-8, UTF-16 with a BOM and GBK/GB18030 are supported, up to 3 MB at a time. Binary files are refused with a message.

## Writing SQL with AI

Click "AI" on the right of the toolbar, or press `⌘I`, to open the chat panel to the right of the editor. Its width can be dragged. Describe the query you want, in English or Chinese (the AI answers in the language you ask in), and the AI writes the SQL straight into the editor; you decide when to run it. Each tab has its own conversation. It survives a reload and is deleted with the tab.

![AI chat: it searches the schema by business terms, reads the table structure, writes the SQL into the editor, and after the run asks whether the result is right so it can remember what it learned](docs/screenshots/ai.png)

- **How it edits**: the AI changes the editor through tool calls. It can replace everything, replace the selection, insert at the cursor (after the current statement when the cursor is inside one), or replace an exact piece of text. Each write is its own undo step, so `⌘Z` takes it back. Newly written statements are selected, so `⌘↵` runs them right away. After a partial edit the cursor sits at the end of the change, rather than selecting only the few words that changed. If you switch tabs while it answers, the SQL still goes into the original tab.
- **What the AI sees**: the database type, the query's database, the schema (columns, table and column comments, indexes, foreign keys), the full editor text and selection, and the error from the last run. With more than one saved connection, also the name, database type and default database of every connection (for writing cross-database scripts, see below). **No data from query results is sent**, unless you click "Ask AI" on a result (see below). The AI cannot run SQL; it can only look at query plans.
- **Query plans**: the AI can look at a statement's plan with a plain `EXPLAIN` (never `ANALYZE`), to check that it parses or whether it uses an index. The statement is not executed: the server adds the prefix itself and accepts a single statement only (PostgreSQL uses the extended protocol, and MySQL connections do not allow multiple statements). Statements starting with `ANALYZE`, `EXPLAIN` and the like are refused, and so is MySQL SQL with executable comments (`/*! … */`). Plans are fetched over a separate short-lived read-only connection with a 10-second limit, so the tab's session is not touched, and nothing goes into the history. On PostgreSQL, plans of queries and of `INSERT`/`UPDATE`/`DELETE`/`MERGE` can be shown; MySQL refuses to explain writes on a read-only connection, so only queries can be explained there. Plans contain statistics such as row estimates, which are sent to the model. PostgreSQL plans contain no table data; MySQL's optimizer reads "const tables" by primary or unique key while planning, so a MySQL plan can reveal whether a row exists or matches a condition (for example `Impossible WHERE noticed after reading const tables`).
- **Showing a result to the AI**: "Ask AI" in the results bar attaches a summary of the current result to your next message: the statement, column names and types, the row count, and the first 5 rows as the grid currently sorts and filters them (at most 50 columns, values over 200 characters cut short). The attachment is shown above the input, where × removes it; it is dropped once sent and never carried over to later messages. It is saved with the chat in `data.db` and sent to the model again on every later turn of that chat; clear the chat if you do not want to keep it. Use it to ask "is this right?" or "why is it empty?". The AI is told not to put any of its values into the knowledge base.
- **Tokens used**: at the end of each reply, a line shows the turn's input and output tokens and the number of requests, plus cache hits when the gateway reports them (DeepSeek and OpenAI do). It is shown only while the page is open, not after a reload, and not at all when the gateway reports no usage.
- **Finding tables in a big database**: when the schema fits, the AI gets all of it. When it does not, the AI gets the table count of each database plus the table names and comments of the current one. It then searches table names, column names and comments for business terms (for example "bank", "card", "acct", or the same words in the language of your comments), reads the full structure of the candidate tables, and compares them before writing. So **the better your comments, the better its choices**.
- **Stays in the picked database**: when a tab has a database picked, the AI only looks for tables and writes SQL in that database. Search, table descriptions, name checks and the knowledge base are limited to it as well. If it cannot find something there, it says so and asks whether to look in other databases. The conversation opens up to all databases only when you say so (for example "across all databases", "other schemas", "cross-database") or click another database's name. Clearing the conversation restores the limit. With no database picked there is no limit.
- **A knowledge base that improves with use**: after SQL written by the AI runs successfully, the chat asks whether the result was right. Click "Yes, remember it", and the AI adds what it worked out to this connection's knowledge base: which database and table hold the data, how tables join, what fields mean and which values they take, and which tables are easy to confuse. Entries on the same topic are merged, and specific values such as names or card numbers are never recorded. The knowledge base goes with every later question, so related questions don't start from scratch. When the AI finds an entry is wrong (for example a name it wrote does not exist, or you say the result is wrong), it fixes or deletes the entry, and every change shows in the chat. The book icon at the top of the chat panel lists entries and lets you delete them. Each connection starts with a knowledge base of its own, deleted along with the connection.
- **Several connections sharing one knowledge base**: databases with the same schema (the environments of one system, say) can share a knowledge base. In the knowledge dialog of any of the connections (the book icon), pick "Share one knowledge base with another connection" and choose the other one.
  - **No connection comes first**: once shared, the knowledge base belongs to none of them in particular. Wherever you ask, confirm, have the AI correct an entry or delete one by hand, it is the same set that changes, for all of them at once, and the AI follows the same rules on each. The dialog reads the same on every one of them.
  - **Sharing merges**: the entries of both become one set (entries keep their numbers). Entries that are the same word for word are kept once; entries on the same topic that differ are all kept, and the AI merges them as it files new knowledge. Sharing is refused when the two have more than 500 entries together, until some are deleted.
  - **Leaving takes a copy**: a connection taken out gets a copy of the current entries, the others keep sharing the original, and the two change apart from then on. A connection that already shares has to leave before it can share with a different one.
  - **Deleting a connection**: the knowledge base stays while another connection uses it, and is deleted with the last one.
  - Neither sharing nor leaving disconnects anything or touches open transactions.
  - Only connections of the same database type can share. Entries name tables with their database, so database names (schema names on PostgreSQL) must be the same on all of them; when two MySQL connections have different default databases, you are warned before sharing.
  - The AI always checks the knowledge base against the schema of the connection at hand. So if the databases sharing it differ (a table that exists in only one of them, say), the AI treats the entries about it as stale on the connections that lack it, and corrects them.
- **Names checked after every write**: each time the AI writes or edits SQL, the table and column names in it are checked against the schema. Names that do not exist (for example a column guessed from naming habits) are sent back to the AI to look up and correct, and appear in the chat as a yellow note. For statements with subqueries or CTEs, only the parts that can be resolved are checked.
- **Setup**: in Settings, fill in the API address (default `https://api.deepseek.com`; any OpenAI-compatible API works, such as your own model gateway), the API key and the model (default `deepseek-flash`; "Fetch list" reads the list from the API). The key is encrypted and stored locally like connection passwords, and is never sent to the browser. "Extra parameters" are merged into every request. When it is left empty, the model decides: for a model whose name contains `deepseek`, thinking mode is turned off by default (otherwise every answer is preceded by a lot of hidden reasoning, which is slow and costs tokens). For other models nothing is added; fill it in yourself when needed, for example `{"reasoning_effort":"low"}`.
- One turn (from your message until the AI finishes answering) makes at most 64 requests to the model. You can click "Stop" at any time, and what was already said is kept.

To rename a tab, double-click or right-click its name, or select it and press `F2`. Press `↵` or click elsewhere to save, `Esc` to cancel. The "⋯" menu at the far end of the tab bar closes the connection's other tabs, or all of them (a fresh empty tab then opens); open transactions and changes not yet written are confirmed first.

Shortcuts: `⌘↵` runs the statement under the cursor (or the selection, if any), and `⇧⌘↵` runs everything. In the result grid, the arrow keys move between cells, `⌘C` copies a cell, and `↵` or a double-click shows the full value; in a result you can edit they edit instead, and Space or an `⌥` double-click shows the full value.

## Cross-database queries

A tab can hold a script of steps, each run on a different connection, with the results combined locally. Each step starts with a directive line:

```sql
-- @conn orders AS o
SELECT customer_id, amount FROM orders WHERE created_at >= '2024-01-01';

-- @conn crm AS c
SELECT id, name FROM customers WHERE id IN ({{o.customer_id}});

-- @local
SELECT c.name, count(*) AS orders, dec_sum(o.amount) AS total
FROM o JOIN c ON c.id = o.customer_id
GROUP BY c.name
ORDER BY total COLLATE decimal DESC;
```

- `-- @conn <connection> AS <name> [IN <database>]` runs the statement below it on that saved connection and names its rows `<name>`. The connection name must match exactly; if two connections share it, you are asked to rename one. `IN <database>` switches to that database first (a schema in PostgreSQL); quote a name with spaces in backticks or double quotes. Without it, the step uses the connection's saved default database. The database picked in the toolbar does not apply to cross-database steps.
- `-- @local [AS <name>]` runs in an in-memory SQLite database where the earlier steps' rows are tables.
- `{{name.column}}` expands to that column's distinct values from an earlier step, separated by commas, ready for `IN (…)`. Canonical numbers from number columns are written as they are; everything else is quoted and escaped for the target database; no values expand to `NULL`. A reference must stand where a value goes: inside a string, a quoted name or a comment it is an error (there is no need to quote it yourself).
- When a step refers to more than 1,000 values, it runs in batches and the rows are combined; the result shows "N batches". Aggregates, `ORDER BY`, `LIMIT` and `DISTINCT` in that step then apply per batch, so do them in a later `@local` step when you need them over everything. `NOT IN ({{…}})` is wrong in batches (each batch excludes only some of the values): with many values, fetch both sides and use `NOT EXISTS` or `LEFT JOIN … IS NULL` in a `@local` step. Only one reference per step may exceed 1,000 values.
- Remote steps always run read-only (even when the connection is not marked read-only) and must be a single `SELECT`, `WITH … SELECT`, `TABLE`, `VALUES` or `SHOW`. Local steps must be a single `SELECT`, `WITH … SELECT` or `VALUES`.
- In the local database, number columns from earlier steps keep their exact text, and comparisons, sorting, `min` and `max` treat them as numbers without losing precision. Arithmetic such as `amount + 1` or `sum(amount)`, however, becomes floating point, so use the exact decimal functions for money: `dec_add(a, b, …)`, `dec_sub(a, b)`, `dec_mul(a, b)`, `dec_div(a, b, scale)`, `dec_round(x, scale)`, `dec_cmp(a, b)` (returns -1, 0 or 1), and the aggregate `dec_sum(x)` (also usable as a window function). Their results are text: sort them with `ORDER BY total COLLATE decimal`, or they sort as strings.
- Each step reads at most 1,000,000 rows and fails rather than silently truncating; a script has at most 32 steps.
- The row limit only bounds what is shown: later steps and `{{…}}` use every row of a step, and loading more or copying reads them on this machine without querying again (see the row limit under "Data and security").
- `⌘↵` runs from the first step to the step under the cursor, and `⇧⌘↵` runs all of them. Each step gets its own result tab, and an error says which step failed. The whole script is one history entry.
- **Letting the AI write them**: with more than one saved connection, the AI knows this syntax and the names of the connections. When the data you ask for lives on another connection (say, "match the orders in the order database with customer names from the customer database"), it writes a cross-database script; when the data is only in another database of the same connection, it writes plain SQL with database-qualified names as usual.
  - It can look at the schema of another connection (list, search and describe tables), which connects to that database; the conversation shows which connection it looked at. After each write, every step's names are checked against the schema of the connection it runs on; `@local` steps are not checked.
  - When the editor already holds other SQL, the AI is told to ask before replacing it rather than inserting the script (which would leave the whole editor unable to run).
  - Query plans are for the current connection only, not for scripts. After a cross-database script runs, the AI does not ask whether the result was right, and nothing is filed in the knowledge base, which belongs to the current connection alone.


## Data and security

`data.db` (SQLite) lives in the data directory. It holds connection settings, run history (the most recent 10,000 runs), tab contents, AI conversations and knowledge bases, and settings. Connection passwords and the AI API key are encrypted with AES-256-GCM before they go into `data.db`. The encryption key is 32 random bytes, kept where `-key-store` says:

- **Keychain** (the default on macOS, or `-key-store=keychain`): the key is stored in the system keychain under the service `sqloupe` and the account `data-key-<random id>`. The data directory only holds a `secret.keychain` file that records the account name. Each data directory has its own entry.
  - If the data directory already has a `secret.key`, it is moved into the keychain on start. The file is deleted only after the key has been read back and found identical. If the move fails, the file is kept and used, and the log says so.
  - On first start, if the keychain is not available, `auto` falls back to a file, while `keychain` stops with an error.
  - If a data directory whose key is in the keychain cannot find its entry (for example after the directory was copied to another machine), sqloupe stops with an error rather than quietly generating a new key.
  - Keychain entries are written through the system's `/usr/bin/security`, so any program running as the same OS user can read them without a prompt. What the keychain protects against is the key leaking along with the data directory, when that directory is copied, backed up or read by another OS user. It does not protect against other programs running as you.
- **File** (the default elsewhere, or `-key-store=file`): the key is stored in `secret.key` in the data directory, with mode 0600. If the key was in the keychain, starting once with `-key-store=file` moves it back into `secret.key` and deletes both the keychain entry and `secret.keychain`. On macOS you then need to pass this flag every time, or `auto` will move the key back into the keychain.

**Backup and migration**: in file mode, copy `data.db` and `secret.key` together. In keychain mode, copy `data.db` and `secret.keychain`, and create the same entry in the new machine's keychain: read the value on the old machine with `security find-generic-password -s sqloupe -a <account name from secret.keychain> -w`, and write it on the new one with `security add-generic-password -s sqloupe -a <account name> -w '<value read>'`. A simpler way is to start once on the old machine with `-key-store=file`, which moves the key back into a file, then copy as in file mode. Without the key, saved passwords cannot be decrypted.

The server listens only on the local machine and refuses requests whose Host is not localhost (against DNS rebinding), requests from a cross-site Origin, and writes that do not declare `application/json`. This way other web pages cannot use your browser to run SQL with your saved credentials.

## Development

```sh
make dev        # Go API (:4580) + Vite hot reload (http://localhost:5173), data in a temp directory, key in a file
make test       # go vet, Go unit tests, TypeScript type check, front-end unit tests
make test-db    # also the engine integration tests against real PG/MySQL (see the notes in the Makefile)
cd web && npm run format   # Prettier
make release VERSION=v0.1.0  # archives for every platform plus checksums.txt in dist/
scripts/screenshots/record.sh  # re-record the screenshots and GIFs in docs/screenshots (needs Docker, Node and Pillow)
```

**Releasing**: push a tag starting with `v`. GitHub Actions (`.github/workflows/release.yml`) runs the tests, builds every platform, then creates the Release and uploads the archives:

```sh
git tag v0.1.0 && git push origin v0.1.0
```

```
main.go               startup, flags, graceful shutdown
internal/secret       AES-GCM encryption, key kept in the keychain or a file
internal/store        SQLite storage and migrations (migrations/*.sql)
internal/engine       connect, run, cancel; postgres.go uses pgconn, mysql.go uses go-mysql; edit.go writes grid edits, cross*.go runs cross-database queries
internal/ai           client for OpenAI-compatible model APIs (streaming, tool calls)
internal/server       JSON API, local-only access guard, static assets, AI chat
web/src/api           API types and request helpers
web/src/lib           SQL splitting (split-sql.ts), cross-database scripts (cross-sql.ts), grid edits (result-edit.ts), formatting, export
web/src/state         app state (connections, tabs, results, schema)
web/src/components    UI components; styles are CSS Modules plus the design tokens in styles/tokens.css
```

A few implementation choices:

- **Multiple statements are split in the front end** and sent one by one, as the `psql` and `mysql` command-line clients do. The splitter handles quotes, comments, PostgreSQL `$$` bodies and MySQL backticks, so each statement's result, timing and error position map back to the editor separately.
- **Cancel**: PostgreSQL sends a CancelRequest; MySQL runs `KILL QUERY` on a separate connection. Both stop only the current statement and keep the connection and its transaction. Through an SSH tunnel, that extra connection is opened over the same SSH connection (`internal/engine/tunnel.go`).
- **The row limit**: a read-only query outside a transaction (starting with `SELECT`, `WITH`, `TABLE`, `VALUES` or `SHOW`, and without the words `INSERT`, `UPDATE`, `DELETE`, `MERGE` or `INTO`) stops at the first row past the limit. PostgreSQL sends a CancelRequest, waits for the server to take it, then reads the rows already on their way; MySQL runs `KILL QUERY` from a second connection and, if that fails, simply reads to the end without dropping the connection. The UI then shows "at least N rows". Inside a transaction (or with MySQL autocommit off) nothing stops early, because a cancel would put a PostgreSQL transaction into the failed state; writes and statements that are not recognised are also read to the end and counted. Note that if a `SELECT` calls a function that writes, stopping early undoes those writes too.
- **Rows past the limit**: for a result longer than the limit, "Load next N" shows more, and copying or exporting CSV gives every row (sorted and filtered as shown, up to a million rows, with a notice beyond). Where they come from depends on how the first run read them; the first run costs what it always did:
  - Rows that were read to the end anyway (queries in a transaction, writes, unrecognised statements, and every step of a cross-database query) used to be dropped past the limit; now they stay in memory on this machine (up to a million per result) and are served from there without running anything again. A write such as `INSERT … RETURNING` never runs again.
  - A read-only query that stopped early runs again, on the same connection, until enough rows are in, and its rows replace the shown ones, so everything shown comes from one run. A slow query is slow again, the data may have changed, and a function with side effects called from the `SELECT` (a write, a sequence) runs again; the button's tooltip says so. If the connection was lost, or a transaction has been opened since, you are asked to run the query again rather than reading on another connection.
  - The kept rows belong to the tab's last run and are freed by its next run or when it closes.
- **Transaction state**: after each batch, the transaction state is read from the driver (PostgreSQL's ReadyForQuery status, `SERVER_STATUS_IN_TRANS` in MySQL's OK packet), kept in the session and returned with the results; on load, the page fetches every session's state from `GET /api/transactions`.

## Known limitations

- Without `DELIMITER`, a procedure body is recognized only by how the statement starts. If a comment sits between `CREATE` and a keyword such as `PROCEDURE`, or the `DEFINER` user name contains a space, it is not recognized and the body is split at its semicolons. Wrap it in `DELIMITER` in that case.
- The schema is read over a separate short-lived connection and does not use the tab's session. PostgreSQL 10 or later is required. At most 100,000 columns are loaded per connection, with a notice when the schema is incomplete. The schema tree is not virtualized, so expanding a schema with tens of thousands of tables is slow.
- A "Read-only connection" makes the session read-only by default to prevent mistakes. It is not access control: a single `SET` statement turns it off. When you really need read-only access, use a read-only account in the database.

## License

[MIT](LICENSE)
