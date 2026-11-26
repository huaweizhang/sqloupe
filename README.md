# db-web

本地运行的 SQL 客户端：一个二进制文件，启动后在浏览器里使用。支持 PostgreSQL 和 MySQL。

- **快**：冷启动到可用约 10 ms，前端资源全部嵌入二进制，从内存直接返回。
- **准**：所有值以文本形式返回，`bigint`、`numeric`/`decimal` 不丢精度；NULL 与空串严格区分。
- **像命令行客户端一样工作**：每个标签页固定一条连接，`BEGIN`、`SET`、临时表跨多次执行都有效。

## 使用

```sh
make            # 构建 bin/db-web（需要 Go 1.26+、Node 20+）
./bin/db-web    # 打开 http://127.0.0.1:4580
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| `-addr` | `127.0.0.1:4580` | 监听地址，只允许回环地址 |
| `-data` | `~/Library/Application Support/db-web`（环境变量 `DBWEB_DATA`） | 数据目录 |
| `-open` | `true` | 启动后打开浏览器 |

快捷键：`⌘↵` 运行光标所在语句（有选区时运行选区），`⇧⌘↵` 运行全部；结果表格中可用方向键移动，`⌘C` 复制单元格，`↵` 或双击查看完整值。

## 数据与安全

数据目录里有两个文件：

- `data.db`（SQLite）：连接配置、执行历史（保留最近 1 万条）、标签页内容、设置。
- `secret.key`：32 字节随机密钥，权限 0600。连接密码用 AES-256-GCM 加密后存进 `data.db`，并与连接 id 绑定。

**备份或迁移时两个文件要一起拷贝**，缺了 `secret.key` 已保存的密码就无法解密，需要重新输入。

服务只监听本机，并会拒绝以下请求：Host 不是 localhost 的（防 DNS 重绑定）、跨站 Origin 的、以及写操作没有声明 `application/json` 的。这样其他网页无法借你的浏览器，用已保存的凭据执行 SQL。

## 开发

```sh
make dev        # Go API（:4580）+ Vite 热更新（http://localhost:5173），数据放在临时目录
make test       # go vet、Go 单元测试、TypeScript 类型检查、前端单元测试
make test-db    # 再加上针对真实 PG/MySQL 的引擎集成测试（见 Makefile 里的说明）
cd web && npm run format   # Prettier
```

```
main.go               启动、参数、优雅退出
internal/secret       AES-GCM 密钥与加解密
internal/store        SQLite 存储与迁移（migrations/*.sql）
internal/engine       连接、执行、取消；postgres.go 用 pgconn，mysql.go 用 go-mysql
internal/server       JSON API、本机访问防护、静态资源
web/src/api           接口类型与请求封装
web/src/lib           SQL 拆分（split-sql.ts）、格式化、导出
web/src/state         应用状态（连接、标签页、执行结果、历史）
web/src/components    界面组件；样式为 CSS Modules + styles/tokens.css 设计变量
```

几个实现上的取舍：

- **多语句在前端拆分**，像 `psql` 和 `mysql` 命令行那样逐条发送。拆分器能处理引号、注释、PG 的 `$$` 函数体和 MySQL 的反引号，因此每条语句的结果、耗时、报错位置都能单独对应到编辑器里。
- **取消**：PG 发送 CancelRequest；MySQL 另开一条连接执行 `KILL QUERY`。两者都只停止当前语句，连接本身和其中的事务保留。
- **行数上限**只限制显示和传输：超出部分仍会从数据库读出并计数（界面上显示"共 N 行"），所以超大查询要靠超时或手动取消来终止。

## 已知限制

- MySQL 的存储过程、函数和触发器，如果 `BEGIN … END` 里有分号，目前无法执行：拆分器会在分号处把语句切开，而且还不支持 `DELIMITER` 指令。PostgreSQL 的函数体写在 `$$` 里，不受影响。
- 还没有库表结构树，自动补全只覆盖关键字。
- "只读连接"是把会话默认设为只读，用来防止误操作，并不是权限控制：执行一条 `SET` 语句就能改回去。真正需要只读时，请使用数据库里的只读账号。
- 标签页里如果有未提交的事务，界面上目前没有任何提示。
