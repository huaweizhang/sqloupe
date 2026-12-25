import type { Messages } from "./zh";

const plural = (n: number | string, one: string, many: string) => `${n} ${String(n) === "1" ? one : many}`;

/** UI text in English. Same shape as zh.ts. */
export const en: Messages = {
  common: {
    close: "Close",
    cancel: "Cancel",
    save: "Save",
    copy: "Copy",
    copied: "Copied",
    retry: "Retry",
    loading: "Loading…",
    delete: "Delete",
    stop: "Stop",
    settings: "Settings",
  },

  app: {
    noConnection: "Queries belong to a connection: add one first",
    newConnection: "New connection",
  },

  theme: {
    system: "System",
    light: "Light",
    dark: "Dark",
    current: (name) => `Theme: ${name}`,
  },

  connections: {
    heading: "Connections",
    newConnection: "New connection",
    none: "No saved connections yet",
    refresh: "Refresh schema",
    edit: "Edit connection",
  },

  schema: {
    filterPlaceholder: "Filter tables",
    filterLabel: (connection) => `Filter tables of ${connection}`,
    refreshFailed: (error) => `Refresh failed: ${error}`,
    noMatch: "No matching tables",
    noTables: "No visible tables",
    partial: "Too many tables: only some columns were loaded",
    copiedName: (name) => `Copied ${name}`,
    view: (name) => `${name} (view)`,
    preview: (rows) => `Open the first ${rows} rows in a new tab`,
    copyName: "Copy name",
    primaryKey: " (primary key)",
  },

  tabs: {
    newTab: "New tab",
    renameHint: (title) => `${title} (double-click or right-click to rename)`,
    close: "Close tab",
    more: "More tab actions",
    closeOthers: "Close other tabs",
    closeAll: "Close all tabs",
    nameLabel: "Tab name",
    defaultTitle: (n) => `Query ${n}`,
  },

  toolbar: {
    readOnly: "Read-only",
    runAll: "Run all",
    run: "Run",
    openChat: "Chat with AI and let it write SQL (⌘I)",
    closeChat: "Hide AI chat (⌘I)",
    database: "database",
    schema: "schema",
    defaultWith: (name) => `Default (${name})`,
    noDatabase: "No database selected",
    default: "Default",
    pickerTitle: (noun) => `The ${noun} the query runs in; once picked, table names need no ${noun} prefix`,
  },

  transaction: {
    tabHint: { active: "Open transaction", failed: "Failed transaction: roll it back" },
    badge: { active: "Transaction open", failed: "Transaction failed" },
    badgeHint: {
      active: "This tab's session has an open transaction; its locks are held until it is committed or rolled back",
      failed: "A statement in the transaction failed; the session refuses everything else until it is rolled back",
    },
    commit: "Commit",
    rollback: "Roll back",
    confirmTitle: "Open transaction",
    confirmMessage: (tabs, action) =>
      `${tabs.map((t) => `“${t}”`).join(", ")} ${tabs.length === 1 ? "has" : "have"} an open transaction. ` +
      `${action} closes its connection, and the transaction's changes are rolled back.`,
    confirmButton: "Roll back and continue",
    actionClose: "Closing the tab",
    actionCloseOthers: "Closing the other tabs",
    actionCloseAll: "Closing all tabs",
    actionSave: "Saving the connection",
  },

  history: {
    open: "History",
    title: "History",
    search: "Search SQL",
    allConnections: "All connections",
    empty: "Nothing has been run yet",
    noMatch: "No matching entries",
    loadMore: "Load more",
    insertHint: "Insert into the editor (selected, so ⌘↵ runs it)",
    deleteEntry: "Delete this entry",
    clearConnection: "Clear this connection's history",
    clearAll: "Clear every connection's history",
    confirmClearConnection: (name) => `Clear all of ${name}'s history?`,
    confirmClearAll: "Clear the history of every connection?",
    cleared: "History cleared",
    rowsAtLeast: (n) => `at least ${plural(n, "row", "rows")}`,
  },

  workspace: {
    nothingToRun: "Nothing to run",
    resizeChat: "Resize the editor and AI chat",
    resizeResults: "Resize the editor and results",
  },

  editor: {
    placeholder: "Type SQL…    ⌘↵ run statement   ⇧⌘↵ run all",
    tooBig: (size, max) => `File too large (${size}); the limit is ${max}`,
    dropTooBig: (size, max) => `The editor would grow to ${size}; the limit is ${max}`,
    fileTooBig: (name, size, max) => `${name} is too large (${size}); the limit is ${max}`,
    notText: (name) => `${name} is not a text file`,
  },

  completion: {
    table: "table",
    view: "view",
    database: "database",
    schema: "schema",
  },

  results: {
    requestFailed: "Request failed",
    status: { ok: "Done", error: "Error", cancelled: "Cancelled", timeout: "Timed out" },
    resultN: (n) => `Result ${n}`,
    rows: (n) => plural(n, "row", "rows"),
    truncatedTitle: "Load more, or change the row limit in Settings",
    showing: (shown, total) => `Showing first ${shown} · ${plural(total, "row", "rows")} in total`,
    showingAtLeast: (shown, total) => `Showing first ${shown} · at least ${plural(total, "row", "rows")}`,
    loadMore: (n) => `Load next ${n}`,
    readingAll: "Reading every row…",
    rereading: "Running the query again to read every row…",
    rereadHint:
      "The rows beyond the limit were not read: loading more or copying runs the query again, and the data may have changed",
    firstRows: (n) => `the first ${n} rows (the result has over a million; the rest were not copied)`,
    stoppedTitle:
      "Reading stopped past the row limit, so the total was not counted. Load more (this runs the query again), or change the limit in Settings",
    sortHint: "Click to sort (ascending, descending, off); only the loaded rows are sorted",
    filterPlaceholder: "Filter",
    filterLoadedOnly: "The result was cut off: only the loaded rows are filtered",
    filtered: (shown, loaded) => `${shown} of ${loaded} rows match`,
    askAI: "Ask AI",
    askAIHint: (rows) =>
      `Attach this result's columns, row count and first ${rows} rows to your next message to the AI`,
    copiedRows: (what) => `Copied ${what}`,
    copiedAll: (n, truncated) =>
      `Copied ${plural(n, "result", "results")}${truncated ? "; results over a million rows include only the first million" : ""}`,
    copyMenu: "Copy results",
    current: "This result",
    copyJson: "Copy as JSON",
    tsvHint: "Pastes into spreadsheets",
    copyTsv: "Copy as TSV",
    exportCsv: "Export CSV file",
    all: (n) => `All results (${n})`,
    allHint: "With each statement's SQL",
    copyAllJson: "Copy all as JSON",
    affected: (n) => `${plural(n, "row", "rows")} affected · `,
    cancelledTitle: "Query cancelled",
    cancelledBody: (done, duration) => `${plural(done, "result", "results")} finished in ${duration}`,
    timeoutTitle: (seconds) => `Query timed out (limit ${seconds} s)`,
    timeoutBody: "The timeout can be changed in Settings",
    failedToStart: "Could not start",
    failedAt: (n) => `Statement ${n} failed`,
    detail: "Detail",
    hint: "Hint",
    running: (statements) => `Running${statements > 1 ? ` ${statements} statements` : ""}…`,
    cellCopied: "Cell copied",
    selectedCell: "Selected cell",
    copyCell: "Copy cell",
    rowN: (n) => `Row ${n}`,
    selectRowHint:
      "Click to select the row. Use ⌘C or Copy to copy it. Click the row number again or press Esc to deselect.",
    characters: (n) => plural(n, "character", "characters"),
  },

  edit: {
    addRow: "Add a row",
    deleteRow: "Delete the selected row (⌘⌫); again to restore it",
    setNull: "Set the selected cell to NULL",
    setEmpty: "Set the selected cell to the empty string",
    setDefault: "Leave this column of the new row to its default",
    discard: "Discard all changes",
    submit: (n) =>
      n > 0
        ? `Write ${plural(String(n), "change", "changes")} to the database (⌘S)`
        : "Edit cells, add or delete rows, then click here to write them to the database",
    hint: "↵ confirms, ⇧↵ new line, Tab next column, Esc cancels. To see the full value: Space, or ⌥ double-click",
    pending: (n) => plural(String(n), "change", "changes"),
    submitted: (n, inTransaction) =>
      `Wrote ${plural(String(n), "change", "changes")}${inTransaction ? "; they are in the open transaction and take effect when it commits" : ""}`,
    failed: (change) =>
      change < 0 ? "Nothing was written" : `Change ${change + 1} failed; none of the changes were written`,
    selectFirst: "Select a cell first",
    loadMoreBlocked: "Write or discard the changes before loading more",
    default: "DEFAULT",
    readOnlyConnection: "Read-only connection",
    readOnly: (r) => {
      switch (r.kind) {
        case "manyTables":
          return "Read-only: the result comes from several tables";
        case "grouped":
          return "Read-only: the rows are groups (GROUP BY or aggregates), not rows of a table";
        case "view":
          return `Read-only: ${r.table} is a view`;
        case "noKey":
          return `Read-only: ${r.table} has no primary key (or unique NOT NULL key) to find rows by`;
        case "keyMissing":
          return `Read-only: the result lacks ${r.table}'s key columns ${r.columns.join(", ")}`;
        case "binaryKey":
          return `Read-only: ${r.table}'s key is a binary column`;
      }
    },
    discardTitle: "Discard unwritten changes?",
    discardMessage: (n) =>
      `${plural(String(n), "change", "changes")} in the results have not been written to the database; running again discards them.`,
    discardButton: "Discard and run",
    closeMessage: (n) =>
      `${plural(String(n), "change", "changes")} in the results have not been written to the database; closing discards them.`,
    closeButton: "Discard and close",
  },

  cross: {
    badge: "Cross-database",
    badgeHint:
      "Cross-database query: -- @conn <connection> AS <name> [IN <database>] starts a step that runs read-only on that connection; -- @local combines the earlier steps' rows in a local SQLite database. ⌘↵ runs up to the step at the cursor, ⇧⌘↵ runs all",
    running: (steps: number) => `Running ${plural(steps, "step", "steps")}…`,
    failedAt: (n: number) => `Step ${n} failed`,
    batches: (n: number) => `${n} batches`,
    batchesHint:
      "Too many values to use at once, so the step ran in batches and the rows were combined; aggregates, ORDER BY, LIMIT and DISTINCT apply per batch",
    problem: (p) => {
      switch (p.kind) {
        case "codeBeforeFirstStep":
          return "A cross-database script starts with -- @conn or -- @local; there can be no SQL before the first step";
        case "badDirective":
          return `Cannot read this line: ${p.line}. Write -- @conn <connection> AS <name> [IN <database>], or -- @local [AS <name>]`;
        case "unknownConnection":
          return `Step ${p.step}: no connection is named "${p.name}"`;
        case "emptyStep":
          return `Step ${p.step} has no SQL`;
        case "manyStatements":
          return `Step ${p.step} has more than one statement; each step is one`;
      }
    },
  },

  shortcuts: {
    runCurrent: "Run statement",
    runAll: "Run all",
    runSelection: "Run selection only",
    afterSelecting: "Select, then",
    openFile: "Open a SQL file",
    dragToEditor: "Drop it on the editor",
  },

  connectionDialog: {
    tls: {
      prefer: "Encrypt if possible (prefer)",
      disable: "No encryption (disable)",
      require: "Encrypt, don't verify certificate (require)",
      "verify-full": "Encrypt and verify certificate (verify-full)",
    },
    updated: "Connection updated",
    saved: "Connection saved",
    deleteWithQueries: (n) => `Delete together with ${plural(n, "query", "queries")}?`,
    deleteWithTransactions: (n, open) =>
      `Delete together with ${plural(n, "query", "queries")}? ${open} of them ${open === 1 ? "has" : "have"} an open transaction, which will be rolled back`,
    confirmDelete: "Really delete?",
    deleted: "Connection deleted",
    editTitle: "Edit connection",
    newTitle: "New connection",
    test: "Test connection",
    type: "Type",
    name: "Name",
    host: "Host",
    port: "Port",
    username: "User",
    password: "Password",
    passwordWillClear: "The saved password will be cleared on save",
    passwordKeep: "Leave empty to keep the saved password",
    database: "Database",
    databaseHint: "Leave empty to use the database named after the user",
    color: "Color tag",
    readOnly: "Read-only connection",
    readOnlyHint: "— sessions start read-only to prevent accidental writes",
    keepPassword: "Keep the saved password",
    clearPassword: "Clear the saved password",
    connected: (version) => `Connected · ${version}`,
    ssh: "Connect through an SSH tunnel",
    sshHint: "— log in to an SSH server and reach the database from there; enter the host above as that server sees it",
    sshHost: "SSH host",
    sshPort: "SSH port",
    sshUsername: "SSH user",
    sshAuth: "Authentication",
    sshAuths: { password: "Password", key: "Key file", agent: "ssh-agent" },
    sshPassword: "SSH password",
    sshKeyPath: "Private key file",
    sshKeyChoose: "Choose…",
    sshKeyNone: "No file chosen",
    sshKeyPickerTitle: "Choose the SSH private key",
    sshPassphrase: "Key passphrase",
    sshPassphraseHint: "Leave empty if the key has no passphrase",
    sshSecretKeep: "Leave empty to keep the saved one",
    sshAgentHint: "Uses the keys in the ssh-agent SSH_AUTH_SOCK pointed to when sqloupe started",
    sshHostKeyTrusted: (fp) => `Trusted host key ${fp}`,
    sshHostKeyKnownHosts:
      "The host key is checked against ~/.ssh/known_hosts; if it is not there, testing the connection asks you to confirm it",
    sshForgetHostKey: "Stop trusting",
    sshTrust: "Trust this key and retry",
    sshTrustChanged: "I have checked: trust the new key",
  },

  settings: {
    title: "Settings",
    saved: "Settings saved",
    rowLimit: "Rows kept per result set",
    rowLimitHint:
      "Outside a transaction, reading stops at the limit; inside one, every row is read and counted, but only these are shown",
    timeout: "Query timeout (seconds)",
    timeoutHint: "0 means no limit; on timeout the query is cancelled on the server",
    theme: "Theme",
    language: "Language",
    languageAuto: "Browser default",
    endpoint: "API address",
    endpointHint: "An OpenAI-compatible API; requests go to {address}/v1/chat/completions",
    apiKeyHint: "Stored encrypted on this machine, never sent to the browser",
    keySaved: "Saved; leave empty to keep it",
    keyPaste: "Paste an API key",
    deleteKey: "Delete the saved key",
    keyWillDelete: "The saved key will be deleted on save",
    model: "Model",
    fetching: "Fetching…",
    fetchModels: "Fetch list",
    modelsFound: (n) => `The API offers ${plural(n, "model", "models")}; pick one in the Model field`,
    extraBody: "Extra parameters (JSON)",
    extraBodyDeepSeek:
      "Merged into every request. Empty for a DeepSeek model = thinking mode off (the parameters in the placeholder)",
    extraBodyOther: "Merged into every request. Empty = nothing extra",
  },

  chat: {
    examples: [
      "Daily order counts for the last 7 days",
      "Explain the SQL in the editor",
      "Group the selected query by user",
    ],
    panel: "AI chat",
    changeModel: "Change the model in Settings",
    knowledge: (n) => `Knowledge base (${plural(n, "entry", "entries")})`,
    clear: "Clear chat",
    collapse: "Hide (⌘I)",
    notConfigured: "AI is not set up yet.",
    configure: "Add an API key in Settings",
    intro: "Describe the query you want; the AI writes it straight into the editor on the left.",
    gotIt: "Got it",
    confirmQuestion:
      "Was the result of that query right? If so, the AI files what it learned in the knowledge base for next time.",
    confirmYes: "Yes, remember it",
    confirmNo: "No",
    confirmSent: "The result is right; add it to the knowledge base",
    placeholder: "Ask the AI to write or change SQL…  ↵ send, ⇧↵ new line",
    send: "Send (↵)",
    thinking: "Thinking…",
    stopped: "Stopped",
    catalogMissing: (error) =>
      `The schema did not load${error ? ` (${error})` : ""}, and the AI needs it to write correct SQL. Refresh the schema on the left, then send again.`,
    tooManyRounds: (n) => `Stopped after more than ${n} tool calls in a row.`,
    connectionLost: "The connection to the server was lost; the answer is incomplete.",
    attached: (result, columns, rows) =>
      `${result} attached: ${plural(columns, "column", "columns")}, first ${plural(rows, "row", "rows")}`,
    attachedHint:
      "Goes to the AI with your next message: the statement, columns, row count and first rows (long values cut short); it is kept in this chat",
    removeAttachment: "Don't attach this result",
    usage: (prompt, cached, completion, requests) =>
      `In ${prompt}${cached ? ` (${cached} cached)` : ""} · out ${completion} tokens · ${plural(requests, "request", "requests")}`,
    usageHint: "Tokens used by this reply, as the model gateway reports them",
  },

  knowledge: {
    title: (connection) => `Knowledge base · ${connection}`,
    intro:
      "When a query the AI wrote runs and you confirm the result is right, the AI files what it learned here and uses it for later questions. Delete entries that are wrong, or tell the AI in the chat to fix them.",
    empty: "Nothing here yet.",
    updated: (when) => `updated ${when}`,
    deleteEntry: "Delete this entry",
    confirmDelete: (topic) => `Delete “${topic}”?`,
    shareLabel: "Share one knowledge base with another connection",
    shareNone: "Not shared",
    confirmShare: (here, others) =>
      `Have “${here}” and ${others.map((n) => `“${n}”`).join(", ")} share one knowledge base?\nThe entries of both become one set; from then on, whatever is added, changed or deleted on any of the connections applies to all of them.`,
    nowShared: "Now sharing one knowledge base",
    sharedBy: (names) => `${names.map((n) => `“${n}”`).join(", ")} share this knowledge base`,
    leave: (name) => `Take “${name}” out`,
    confirmLeave: (name, entries) =>
      `Take “${name}” out of the shared knowledge base?\nIt takes a copy of the current ${plural(entries, "entry", "entries")} along; after that it and the others change apart.`,
    left: "No longer sharing",
    databaseMismatch: (here, other) =>
      `Note: the two connections have different default databases (${here} / ${other}). Entries name tables with their database, so they will not match.`,
  },

  tools: {
    label: {
      write_sql: "Write to editor",
      edit_sql: "Edit SQL",
      list_tables: "List tables",
      search_schema: "Search schema",
      save_knowledge: "Save to knowledge base",
      delete_knowledge: "Delete knowledge entry",
      read_knowledge: "Read knowledge base",
      describe_tables: "Describe tables",
      explain_sql: "Show the query plan",
    },
    running: (label) => `${label}…`,
    failed: (label) => `${label}: failed`,
    notRun: (label) => `${label}: not run`,
    badArgs: (label) => `${label}: invalid arguments`,
    outOfScope: (label, schema) => `${label}: ${schema} is out of scope`,
    unknown: (name) => `Unknown tool ${name}`,
    noContent: (label) => `${label}: nothing to write`,
    mode: {
      replace_all: "Replaced everything",
      replace_selection: "Replaced the selection",
      insert_at_cursor: "Inserted at cursor",
    },
    wrote: (how, lines) => `${how}, ${plural(lines, "line", "lines")}`,
    edited: (lines) => (lines.includes("–") ? `Edited lines ${lines}` : `Edited line ${lines}`),
    namesMissing: (note, n) => `${note}; ${plural(n, "name", "names")} not found in the schema`,
    someNamesMissing: "; some names are not in the schema",
    containing: (pattern) => `matching “${pattern}”`,
    listed: (scope, n) => `Listed tables${scope ? ` (${scope})` : ""}: ${n}`,
    described: (tables) => `Described: ${tables.join(", ") || "nothing found"}`,
    searched: (keywords, scope, n) =>
      `Searched “${keywords.join(", ")}”${scope ? ` (${scope})` : ""}: ${plural(n, "table", "tables")}`,
    editNotFound: (label) => `${label}: text to change not found`,
    notLoaded: (label) => `${label}: schema not loaded`,
    noSuchConnection: (label, name) => `${label}: no connection “${name}”`,
    connectionFailed: (label, name) => `${label}: could not load the schema of ${name}`,
    onConnection: (name, note) => `${name}: ${note}`,
    crossBroken: (note) => `${note}; the cross-database script has an error`,
    noSuchSchema: (label, schema) => `${label}: no ${schema}`,
    knowledgeSaved: (topic) => `Saved to knowledge base: ${topic}`,
    knowledgeUpdated: (topic) => `Updated knowledge base: ${topic}`,
    knowledgeDeleted: (topic) => `Deleted knowledge entry: ${topic}`,
    knowledgeRead: (topics) => `Read knowledge base: ${topics.join(", ")}`,
    entryMissing: (label) => `${label}: no such entry`,
    knowledgeGoneTables: (label) => `${label}: names tables that don't exist`,
    notFound: (label) => `${label}: nothing found`,
    knowledgeFailed: "Saving to the knowledge base failed",
    explained: "Looked at the query plan",
    explainFailed: (error) => `Query plan: ${error}`,
  },

  time: {
    justNow: "just now",
  },
};
