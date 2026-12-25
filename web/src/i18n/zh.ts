/**
 * UI text in Chinese, the reference dictionary: en.ts must have the same
 * shape. Only text people read lives here; what the model reads (prompts,
 * tool results, schema context) stays in the code that builds it.
 */
import type { CrossProblem } from "../lib/cross-sql";
import type { ReadOnlyReason } from "../lib/result-edit";

export const zh = {
  common: {
    close: "关闭",
    cancel: "取消",
    save: "保存",
    copy: "复制",
    copied: "已复制",
    retry: "重试",
    loading: "加载中…",
    delete: "删除",
    stop: "停止",
    settings: "设置",
  },

  app: {
    noConnection: "查询属于连接：先新建一个连接",
    newConnection: "新建连接",
  },

  theme: {
    system: "跟随系统",
    light: "浅色",
    dark: "深色",
    current: (name: string) => `主题：${name}`,
  },

  connections: {
    heading: "连接",
    newConnection: "新建连接",
    none: "还没有保存的连接",
    refresh: "刷新结构",
    edit: "编辑连接",
  },

  schema: {
    filterPlaceholder: "筛选表名",
    filterLabel: (connection: string) => `筛选 ${connection} 的表名`,
    refreshFailed: (error: string) => `刷新失败：${error}`,
    noMatch: "没有匹配的表",
    noTables: "没有可见的表",
    partial: "表太多，只加载了一部分列",
    copiedName: (name: string) => `已复制 ${name}`,
    view: (name: string) => `${name}（视图）`,
    preview: (rows: number) => `在新标签页查看前 ${rows} 行`,
    copyName: "复制名称",
    primaryKey: "（主键）",
  },

  tabs: {
    newTab: "新建标签页",
    renameHint: (title: string) => `${title}（双击或右键可重命名）`,
    close: "关闭标签页",
    more: "更多标签页操作",
    closeOthers: "关闭其他标签页",
    closeAll: "关闭全部标签页",
    nameLabel: "标签页名称",
    defaultTitle: (n: number) => `查询 ${n}`,
  },

  toolbar: {
    readOnly: "只读",
    runAll: "运行全部",
    run: "运行",
    openChat: "和 AI 对话，让它写 SQL（⌘I）",
    closeChat: "收起 AI 对话（⌘I）",
    database: "数据库",
    schema: "Schema",
    defaultWith: (name: string) => `默认（${name}）`,
    noDatabase: "未选择数据库",
    default: "默认",
    pickerTitle: (noun: string) => `查询在哪个${noun}中执行；选定后，表名可以不写${noun}前缀`,
  },

  transaction: {
    tabHint: { active: "有未提交的事务", failed: "事务出错，需要回滚" },
    badge: { active: "事务未提交", failed: "事务出错" },
    badgeHint: {
      active: "这个标签页的会话里有一个未提交的事务，它持有的锁会一直保留，直到提交或回滚",
      failed: "事务里有语句出错，在回滚之前，这个会话会拒绝执行其他语句",
    },
    commit: "提交",
    rollback: "回滚",
    confirmTitle: "有未提交的事务",
    confirmMessage: (tabs: string[], action: string) =>
      `${tabs.map((t) => `“${t}”`).join("、")} 里有未提交的事务。${action}会断开它的连接，事务里的修改会被回滚。`,
    confirmButton: "回滚并继续",
    actionClose: "关闭标签页",
    actionCloseOthers: "关闭其他标签页",
    actionCloseAll: "关闭全部标签页",
    actionSave: "保存连接设置",
  },

  history: {
    open: "执行历史",
    title: "执行历史",
    search: "搜索 SQL",
    allConnections: "所有连接",
    empty: "还没有执行记录",
    noMatch: "没有匹配的记录",
    loadMore: "加载更多",
    insertHint: "插入到编辑器（插入后已选中，⌘↵ 即可运行）",
    deleteEntry: "删除这条记录",
    clearConnection: "清空这个连接的历史",
    clearAll: "清空所有连接的历史",
    confirmClearConnection: (name: string) => `确认清空 ${name} 的全部历史？`,
    confirmClearAll: "确认清空所有连接的历史？",
    cleared: "历史已清空",
    rowsAtLeast: (n: string) => `至少 ${n} 行`,
  },

  workspace: {
    nothingToRun: "没有可执行的语句",
    resizeChat: "调整编辑器与 AI 对话的宽度",
    resizeResults: "调整编辑器与结果区高度",
  },

  editor: {
    placeholder: "输入 SQL…    ⌘↵ 运行当前语句   ⇧⌘↵ 运行全部",
    tooBig: (size: string, max: string) => `文件太大（${size}），最多 ${max}`,
    dropTooBig: (size: string, max: string) => `拖入后编辑器内容会达到 ${size}，最多 ${max}`,
    fileTooBig: (name: string, size: string, max: string) => `${name} 太大（${size}），最多 ${max}`,
    notText: (name: string) => `${name} 不是文本文件`,
  },

  completion: {
    table: "表",
    view: "视图",
    database: "数据库",
    schema: "schema",
  },

  results: {
    requestFailed: "请求失败",
    status: { ok: "完成", error: "错误", cancelled: "已取消", timeout: "已超时" },
    resultN: (n: number) => `结果 ${n}`,
    rows: (n: string) => `${n} 行`,
    truncatedTitle: "可以加载更多，或在设置中调整行数上限",
    showing: (shown: string, total: string) => `显示前 ${shown} 行 · 共 ${total} 行`,
    showingAtLeast: (shown: string, total: string) => `显示前 ${shown} 行 · 至少 ${total} 行`,
    loadMore: (n: string) => `加载下 ${n} 行`,
    readingAll: "正在读取全部行…",
    rereading: "正在重新执行这条查询，读取全部行…",
    rereadHint: "超过上限的行没有读回来：加载更多和复制会重新执行这条查询，数据可能已经变化",
    firstRows: (n: string) => `前 ${n} 行（结果超过 100 万行，后面的没有复制）`,
    stoppedTitle: "超过行数上限后就停止了读取，没有统计总行数。可以加载更多（会重新执行这条查询），或在设置中调整上限",
    sortHint: "点击排序（升序、降序、取消），只对已加载的行排序",
    filterPlaceholder: "筛选",
    filterLoadedOnly: "结果被截断了，只在已加载的行里筛选",
    filtered: (shown: string, loaded: string) => `筛选出 ${shown} / ${loaded} 行`,
    askAI: "问 AI",
    askAIHint: (rows: number) => `把这个结果的列、行数和前 ${rows} 行附到下一条消息里，问 AI`,
    copiedRows: (what: string) => `已复制 ${what}`,
    copiedAll: (n: number, truncated: boolean) =>
      `已复制 ${n} 个结果${truncated ? "，其中超过 100 万行的结果只复制了前 100 万行" : ""}`,
    copyMenu: "复制结果",
    current: "当前结果",
    copyJson: "复制为 JSON",
    tsvHint: "可粘贴到表格软件",
    copyTsv: "复制为 TSV",
    exportCsv: "导出 CSV 文件",
    all: (n: number) => `全部结果（${n} 个）`,
    allHint: "附带各自的 SQL",
    copyAllJson: "复制全部为 JSON",
    affected: (n: string) => `影响 ${n} 行 · `,
    cancelledTitle: "查询已取消",
    cancelledBody: (done: number, duration: string) => `已完成 ${done} 个结果，耗时 ${duration}`,
    timeoutTitle: (seconds: number) => `查询超时（上限 ${seconds} 秒）`,
    timeoutBody: "可在设置中调整超时时间",
    failedToStart: "未能开始执行",
    failedAt: (n: number) => `第 ${n} 条语句执行出错`,
    detail: "详情",
    hint: "提示",
    running: (statements: number) => `正在执行${statements > 1 ? ` ${statements} 条语句` : ""}…`,
    cellCopied: "已复制单元格",
    selectedCell: "选中的单元格",
    copyCell: "复制单元格",
    rowN: (n: number) => `第 ${n} 行`,
    selectRowHint: "点击选中整行，用 ⌘C 或右上角的复制按钮复制该行。再次点击行号或按 Esc 取消选中",
    characters: (n: string) => `${n} 字符`,
  },

  edit: {
    addRow: "添加一行",
    deleteRow: "删除选中的行（⌘⌫），再按一次恢复",
    setNull: "把选中的单元格设为 NULL",
    setEmpty: "把选中的单元格设为空串",
    setDefault: "新行的这一列不填，用默认值",
    discard: "放弃全部修改",
    submit: (n: number) =>
      n > 0 ? `把 ${n} 处修改写入数据库（⌘S）` : "修改单元格、添加或删除行之后，点这里写入数据库",
    hint: "↵ 确认，⇧↵ 换行，Tab 下一列，Esc 取消。查看完整值：选中后按空格，或 ⌥ 双击",
    pending: (n: number) => `${n} 处修改`,
    submitted: (n: number, inTransaction: boolean) =>
      `已写入 ${n} 处修改${inTransaction ? "；它们在当前事务里，提交事务后才生效" : ""}`,
    failed: (change: number) => (change < 0 ? "修改没有写入" : `第 ${change + 1} 处修改失败，全部修改都没有写入`),
    selectFirst: "先选中一个单元格",
    loadMoreBlocked: "先写入或放弃修改，再加载更多",
    default: "DEFAULT",
    readOnlyConnection: "只读连接，不能修改",
    readOnly: (r: ReadOnlyReason): string => {
      switch (r.kind) {
        case "manyTables":
          return "只读：结果来自多张表";
        case "grouped":
          return "只读：结果按 GROUP BY 或聚合函数分组，一行不对应表里的一行";
        case "view":
          return `只读：${r.table} 是视图`;
        case "noKey":
          return `只读：${r.table} 没有主键（或非空的唯一键），无法定位要修改的行`;
        case "keyMissing":
          return `只读：结果里缺少 ${r.table} 的主键列 ${r.columns.join(", ")}`;
        case "binaryKey":
          return `只读：${r.table} 的主键是二进制列`;
      }
    },
    discardTitle: "放弃未写入的修改？",
    discardMessage: (n: number) => `结果里有 ${n} 处修改还没有写入数据库，重新执行会丢弃它们。`,
    discardButton: "放弃修改并执行",
    closeMessage: (n: number) => `结果里有 ${n} 处修改还没有写入数据库，关闭会丢弃它们。`,
    closeButton: "放弃修改并关闭",
  },

  cross: {
    badge: "跨库",
    badgeHint:
      "跨库查询：-- @conn 连接名 AS 名字 [IN 库名] 开始一步，在那个连接上只读执行；-- @local 在本机 SQLite 里合并前面各步的结果。⌘↵ 执行到光标所在的一步，⇧⌘↵ 执行全部",
    running: (steps: number) => `正在执行 ${steps} 步…`,
    failedAt: (n: number) => `第 ${n} 步出错`,
    batches: (n: number) => `分 ${n} 批`,
    batchesHint: "引用的值太多，分成几批执行后合并；聚合、排序、LIMIT 和 DISTINCT 都是每批各自生效",
    problem: (p: CrossProblem): string => {
      switch (p.kind) {
        case "codeBeforeFirstStep":
          return "跨库脚本要从 -- @conn 或 -- @local 开始，第一步之前不能有 SQL";
        case "badDirective":
          return `看不懂这一行：${p.line}。写法是 -- @conn 连接名 AS 名字 [IN 库名]，或 -- @local [AS 名字]`;
        case "unknownConnection":
          return `第 ${p.step} 步：没有叫“${p.name}”的连接`;
        case "emptyStep":
          return `第 ${p.step} 步没有 SQL`;
        case "manyStatements":
          return `第 ${p.step} 步有多条语句，每一步只能有一条`;
      }
    },
  },

  shortcuts: {
    runCurrent: "运行当前语句",
    runAll: "运行全部",
    runSelection: "只运行选中部分",
    afterSelecting: "选中后",
    openFile: "打开 SQL 文件",
    dragToEditor: "拖到编辑器",
  },

  connectionDialog: {
    tls: {
      prefer: "优先加密（prefer）",
      disable: "不加密（disable）",
      require: "必须加密，不校验证书（require）",
      "verify-full": "加密并校验证书（verify-full）",
    },
    updated: "连接已更新",
    saved: "连接已保存",
    deleteWithQueries: (n: number) => `连同 ${n} 个查询一起删除？`,
    deleteWithTransactions: (n: number, open: number) =>
      `连同 ${n} 个查询一起删除？其中 ${open} 个有未提交的事务，会被回滚`,
    confirmDelete: "确认删除？",
    deleted: "连接已删除",
    editTitle: "编辑连接",
    newTitle: "新建连接",
    test: "测试连接",
    type: "类型",
    name: "名称",
    host: "主机",
    port: "端口",
    username: "用户名",
    password: "密码",
    passwordWillClear: "保存后将清除已保存的密码",
    passwordKeep: "留空则保持已保存的密码",
    database: "数据库",
    databaseHint: "留空则使用与用户名同名的库",
    color: "颜色标记",
    readOnly: "只读连接",
    readOnlyHint: "— 会话默认只读，防止误写",
    keepPassword: "保留已保存的密码",
    clearPassword: "清除已保存的密码",
    connected: (version: string) => `连接成功 · ${version}`,
    ssh: "通过 SSH 隧道连接",
    sshHint: "— 先登录 SSH 服务器，再从那里连数据库；上面的主机按 SSH 服务器上看到的地址填",
    sshHost: "SSH 主机",
    sshPort: "SSH 端口",
    sshUsername: "SSH 用户名",
    sshAuth: "认证方式",
    sshAuths: { password: "密码", key: "私钥文件", agent: "ssh-agent" },
    sshPassword: "SSH 密码",
    sshKeyPath: "私钥文件",
    sshKeyChoose: "选择…",
    sshKeyNone: "未选择文件",
    sshKeyPickerTitle: "选择 SSH 私钥",
    sshPassphrase: "私钥密码",
    sshPassphraseHint: "私钥没有密码保护就留空",
    sshSecretKeep: "留空则保持已保存的值",
    sshAgentHint: "使用启动 sqloupe 时 SSH_AUTH_SOCK 指向的 ssh-agent 里的密钥",
    sshHostKeyTrusted: (fp: string) => `已信任的主机密钥 ${fp}`,
    sshHostKeyKnownHosts: "主机密钥按 ~/.ssh/known_hosts 校验；不在里面时，测试连接会让你确认",
    sshForgetHostKey: "不再信任",
    sshTrust: "信任这个密钥并重试",
    sshTrustChanged: "我已核实，信任新的密钥",
  },

  settings: {
    title: "设置",
    saved: "设置已保存",
    rowLimit: "每个结果集最多保留的行数",
    rowLimitHint: "事务外的查询读到上限就停止；事务中的查询会读完并计数，但只显示上限内的行",
    timeout: "查询超时（秒）",
    timeoutHint: "0 表示不限制；超时后会在数据库端取消查询",
    theme: "主题",
    language: "语言",
    languageAuto: "跟随浏览器",
    endpoint: "网关地址",
    endpointHint: "OpenAI 兼容的接口地址，请求发往 {地址}/v1/chat/completions",
    apiKeyHint: "加密保存在本机，不会发给浏览器",
    keySaved: "已保存，留空则不修改",
    keyPaste: "粘贴 API Key",
    deleteKey: "删除已保存的 Key",
    keyWillDelete: "保存后会删除已保存的 Key",
    model: "模型",
    fetching: "获取中…",
    fetchModels: "获取列表",
    modelsFound: (n: number) => `网关上有 ${n} 个模型，可以在模型一栏选择`,
    extraBody: "额外参数（JSON）",
    extraBodyDeepSeek: "合并进每次请求。DeepSeek 模型留空 = 关闭思考模式（即占位符里的参数）",
    extraBodyOther: "合并进每次请求。留空 = 不加额外参数",
  },

  chat: {
    examples: ["统计最近 7 天每天的订单数", "解释一下编辑器里的这条 SQL", "把选中的查询改成按用户分组"],
    panel: "AI 对话",
    changeModel: "在设置里更换模型",
    knowledge: (n: number) => `知识库（${n} 条）`,
    clear: "清空对话",
    collapse: "收起（⌘I）",
    notConfigured: "还没有配置 AI。",
    configure: "在设置里填写 API Key",
    intro: "描述你想要的查询，AI 会直接写进左边的编辑器。",
    gotIt: "知道了",
    confirmQuestion: "刚才执行的查询，结果对吗？对的话 AI 会把用到的知识记进知识库，下次直接参考。",
    confirmYes: "对，记下来",
    confirmNo: "不对",
    confirmSent: "结果正确，整理进知识库",
    placeholder: "让 AI 写或改 SQL…  ↵ 发送，⇧↵ 换行",
    send: "发送（↵）",
    thinking: "思考中…",
    stopped: "已停止",
    catalogMissing: (error: string) =>
      `表结构没有加载成功${error ? `（${error}）` : ""}，AI 需要它才能写对 SQL。请在左侧刷新结构后再发送。`,
    tooManyRounds: (n: number) => `连续调用工具超过 ${n} 次，已停止。`,
    connectionLost: "与服务的连接中断了，回答不完整。",
    attached: (result: string, columns: number, rows: number) => `已附上${result}：${columns} 列、前 ${rows} 行`,
    attachedHint: "随下一条消息发给 AI：语句、列、行数和开头几行（过长的值会截断），会保存在这段对话里",
    removeAttachment: "不附上这个结果",
    usage: (prompt: string, cached: string, completion: string, requests: number) =>
      `输入 ${prompt}${cached ? `（缓存命中 ${cached}）` : ""} · 输出 ${completion} tokens · ${requests} 次请求`,
    usageHint: "这一轮回答用掉的 token，由模型网关报告",
  },

  knowledge: {
    title: (connection: string) => `知识库 · ${connection}`,
    intro:
      "AI 写的查询执行成功后，你确认结果正确，AI 就会把用到的知识整理到这里，以后提问时会参考。发现不对的条目可以删掉，也可以直接在对话里告诉 AI 去改。",
    empty: "还没有内容。",
    updated: (when: string) => `${when}更新`,
    deleteEntry: "删除这一条",
    confirmDelete: (topic: string) => `删除“${topic}”？`,
    shareLabel: "和其他连接共用一个知识库",
    shareNone: "不共用",
    confirmShare: (here: string, others: string[]) =>
      `让「${here}」和${others.map((n) => `「${n}」`).join("、")}共用一个知识库？\n两边现有的条目会合并成一份，之后在任何一个连接上的新增、修改、删除，对所有共用的连接都生效。`,
    nowShared: "已共用一个知识库",
    sharedBy: (names: string[]) => `${names.map((n) => `「${n}」`).join("、")}共用这个知识库`,
    leave: (name: string) => `让「${name}」退出`,
    confirmLeave: (name: string, entries: number) =>
      `让「${name}」退出共用？\n它会带走现在这 ${entries} 条的一份副本，之后和其他连接各自维护、互不影响。`,
    left: "已退出共用",
    databaseMismatch: (here: string, other: string) =>
      `注意：两个连接的默认库不同（${here} / ${other}）。条目里的表名带库名前缀，库名不一样时对不上。`,
  },

  /** Notes shown in the chat for the AI's tool calls. */
  tools: {
    label: {
      write_sql: "写入编辑器",
      edit_sql: "修改编辑器",
      list_tables: "查看表清单",
      search_schema: "搜索表结构",
      save_knowledge: "记入知识库",
      delete_knowledge: "删除知识库条目",
      read_knowledge: "读取知识库",
      describe_tables: "查看表结构",
      explain_sql: "查看执行计划",
    } as Record<string, string>,
    running: (label: string) => `正在${label}…`,
    failed: (label: string) => `${label}失败`,
    notRun: (label: string) => `${label}：未执行`,
    badArgs: (label: string) => `${label}：参数有误`,
    outOfScope: (label: string, schema: string) => `${label}：${schema} 不在范围内`,
    unknown: (name: string) => `未知工具 ${name}`,
    noContent: (label: string) => `${label}：没有内容`,
    mode: { replace_all: "替换了全部内容", replace_selection: "替换了选中部分", insert_at_cursor: "插入到光标处" },
    wrote: (how: string, lines: number) => `${how}，${lines} 行`,
    edited: (lines: string) => `修改了第 ${lines} 行`,
    namesMissing: (note: string, n: number) => `${note}；${n} 个名称在表结构里找不到`,
    someNamesMissing: "；有名称在表结构里找不到",
    containing: (pattern: string) => `含“${pattern}”`,
    listed: (scope: string, n: number) => `查看了表清单${scope ? `（${scope}）` : ""}，${n} 个`,
    described: (tables: string[]) => `查看了表结构：${tables.join(", ") || "没找到"}`,
    searched: (keywords: string[], scope: string, n: number) =>
      `搜索了“${keywords.join("、")}”${scope ? `（${scope}）` : ""}，${n} 张表`,
    editNotFound: (label: string) => `${label}：没找到要改的位置`,
    notLoaded: (label: string) => `${label}：结构未加载`,
    noSuchConnection: (label: string, name: string) => `${label}：没有连接“${name}”`,
    connectionFailed: (label: string, name: string) => `${label}：${name} 的表结构加载失败`,
    onConnection: (name: string, note: string) => `${name}：${note}`,
    crossBroken: (note: string) => `${note}；跨库脚本有错`,
    noSuchSchema: (label: string, schema: string) => `${label}：没有 ${schema}`,
    knowledgeSaved: (topic: string) => `记入知识库：${topic}`,
    knowledgeUpdated: (topic: string) => `更新了知识库：${topic}`,
    knowledgeDeleted: (topic: string) => `删除了知识库条目：${topic}`,
    knowledgeRead: (topics: string[]) => `读取了知识库：${topics.join("、")}`,
    entryMissing: (label: string) => `${label}：条目不存在`,
    knowledgeGoneTables: (label: string) => `${label}：有不存在的表`,
    notFound: (label: string) => `${label}：没找到`,
    knowledgeFailed: "知识库保存失败",
    explained: "查看了执行计划",
    explainFailed: (error: string) => `执行计划：${error}`,
  },

  time: {
    justNow: "刚刚",
  },
};

export type Messages = typeof zh;
