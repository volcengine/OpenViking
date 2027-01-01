# OpenViking 上下文诊断参考手册

本文配合 SKILL.md 使用，列出配置和状态文件的位置、错误原文及含义、常见症状，以及带有专用诊断脚本的宿主的排障说明。以下均为默认路径；`OPENVIKING_HOME`、`OPENVIKING_CONFIG_FILE`、`OPENVIKING_CLI_CONFIG_FILE`、`OPENVIKING_DEBUG_LOG`、`OPENVIKING_HOOK_STATE_DIR` 和 `OPENVIKING_PENDING_DIR` 可调整相应位置。下文的 `<harness>` 是配置中使用的客户端名称，如 `claude_code`、`codex`、`cursor`、`trae`、`trae_cn`、`zcode`、`opencode`、`dsh`、`pi` 等。

## 文件位置与用途

| 路径 | 用途 |
|---|---|
| `~/.openviking/ovcli.conf` | 客户端连接配置：`url`、`api_key`、`account`、`user`，以及可选的 `plugin.<harness>.*` 调优项。文件权限为 0600。 |
| `~/.openviking/ov.conf` | 服务端配置。集成仅读取 `server.url/host/port`、`server.root_api_key`（最后才尝试的密钥）和旧版顶层 `<harness>` 配置块。 |
| `~/.openviking/ovcli.conf.<name>` | 已保存的 CLI 配置档案（`ov config switch` 会用选中的档案覆盖 `ovcli.conf`）。`ovcli.conf.bak.<epoch>` 是安装程序生成的备份，不是配置档案。 |
| `<repo root>/.openviking/config.json` / `config.local.json` | 工作区的两层配置，必须指定 `version: 1`。支持 `peer.source`、`peer.id`、`recall.*`、`capture.*`、`bypass.session_patterns`、`labels`。`config.json` 提交入库并共享；`config.local.json` 仅供本地使用，由 Git 忽略。读取时默认信任，不会弹窗确认，但会剔除连接及凭据字段（`url`、`api_key`、`account`、`user`、`extra_headers` 等）并发出警告，也不会展开 `${VAR}`。若 `.gitignore` 将整个 `.openviking/` 排除，`config.json` 就无法正常提交；应将忽略范围缩小到 `.openviking/media/` 和 `.openviking/downloads/`。 |
| `~/.openviking/workspaces/<slot>.json` | 本机工作区登记文件，每个工作区一个（`<dir name>-<hash>.json`，权限 0600）。优先级高于上述两份工作区配置。没有程序会自动写入，需由用户手动创建。为其他仓库登记的配置会被忽略，不会继承。 |
| `~/.openviking/agent-integrations/<client>/` | 安装程序为 Cursor、TRAE、TRAE CN、ZCode、GitHub Copilot、MiniMax Code 和 Antigravity 组装的运行环境；CodeBuddy Code 和 Qoder CLI 在此目录下保存本地插件市场。 |
| `~/.openviking/hook-state/<client>/<session>.json` / `.lock` | 每个会话的钩子状态（采集游标、召回及用户画像记录），以及使同一会话的钩子串行执行的锁。 |
| `~/.openviking/logs/<client>-hooks.log` | JSONL 格式的钩子和代理日志（Claude Code 使用 `cc-hooks.log`）；仅在 `OPENVIKING_DEBUG=1` 或 `debug: true` 时写入。 |
| `~/.openviking/pending/` | 离线写入队列（只收录可重试的失败）。会话启动时，`/health` 检查通过后重放队列。 |

## 配置解析顺序

| 字段 | 优先顺序（从高到低） |
|---|---|
| url | `OPENVIKING_URL` → `OPENVIKING_BASE_URL` → `ovcli.conf url` → `ov.conf server.url` → `http://{server.host\|127.0.0.1}:{server.port\|1933}` |
| api_key | `OPENVIKING_BEARER_TOKEN` → `OPENVIKING_API_KEY` → `ovcli.conf api_key` → `ovcli.conf plugin.<harness>.apiKey` → `ovcli.conf plugin.apiKey` → `ov.conf <harness>.apiKey` → `ov.conf server.root_api_key` |
| account / user | `OPENVIKING_ACCOUNT` / `OPENVIKING_USER` → `ovcli.conf account/user` → `ovcli.conf plugin.<harness>.accountId/userId` → `ovcli.conf plugin.accountId/userId` → `ov.conf <harness>.accountId/userId` |
| peer | `OPENVIKING_PEER_ID` → 本机工作区登记文件 → `config.local.json` → `config.json`（`peer.id`）→ `ovcli.conf plugin.<harness>.peerId` → `ovcli.conf plugin.peerId` → `ovcli.conf actor_peer_id/peer_id` → `ov.conf <harness>.peerId` → 按 `peer.source` 推导（除非 `OPENVIKING_WORKSPACE_PEER=0`） |
| peer.source | `OPENVIKING_PEER_SOURCE` → 本机工作区登记文件 → `config.local.json` → `config.json` → `ovcli.conf plugin.<harness>.peerSource` → `ovcli.conf plugin.peerSource` → `ov.conf <harness>.peerSource` → `git` |
| 鉴权模式 | `OPENVIKING_AUTH_MODE` → `ovcli.conf plugin.<harness>.authMode` → `ovcli.conf plugin.authMode` → `ov.conf <harness>.authMode` → `ov.conf server.auth_mode` → 已设置 account/user 时为 `trusted`，否则为 `api_key` |
| 调优项 | 环境变量 → 本机工作区登记文件 → `config.local.json` → `config.json` → `ovcli.conf plugin.<harness>.*` → `ovcli.conf plugin.*` → `ov.conf <harness>.*` → 默认值 |

上表适用于 `auto` 模式下已设置凭据环境变量，或 ovcli.conf 中没有凭据的情况。如果 ovcli.conf 指定了 URL、密钥、身份或 peer，且未设置凭据环境变量，就固定以该文件为凭据来源：跳过凭据环境变量；`api_key` 仍可依次回退到 `plugin` 下的字段及 `ov.conf <harness>.apiKey`；account/user 则只回退到 `plugin` 下的字段。`OPENVIKING_CREDENTIAL_SOURCE=cli` 强制使用这一方式；`=env` 只读取环境变量，两份配置文件都不读。诊断脚本以 `credential source` 显示实际采用的模式，MCP 代理也使用同一套解析顺序。

URL 只会去掉末尾斜杠，不检查协议，也不规范化路径。`https://api.vikingdb.cn-beijing.volces.com/openviking`（火山引擎托管的 OpenViking 服务）是合法的路径前缀；不要加 `/api/v1` 或 `/mcp` 后缀。

`peer.source` 决定如何推导 peer。默认值 `git` 相当于模板列表 `["{git_remote}", "{git_root}"]`：先用规范化的 origin URL（例如 `git@github.com:volcengine/OpenViking.git` → `github.com-volcengine-openviking`，会去掉用户信息，避免 URL 中的令牌进入 ID）；没有 origin 则用仓库根路径（旧规则 `[^A-Za-z0-9] → -`）；两者都没有就不生成 ID。因此在 Git 仓库之外，默认不发送 peer，记忆写入用户级空间。`{cwd}` 仍可作为变量，但不在默认推导链中；`{dir}` 是工作区根目录的目录名，当前目录不属于工作区时为空。`cwd` 单独使用旧规则（引入 Git 推导之前的行为）；`none` 表示不发送 peer，与 `OPENVIKING_WORKSPACE_PEER=0` 同义。其他值按模板或按顺序尝试的模板列表解释，例如 `"git-{git_remote}"`、`["team-{dir}", "{cwd}"]`；模板引用了空变量就试下一个。推导只读文件系统，不启动 `git` 子进程，因此未安装 `git` 或 Git 因目录所有权可疑而拒绝操作，都不影响推导。各 worktree 通过 `commondir` 归到同一身份，子模块则保留自己的身份；`$HOME` 和 `/` 都不会作为工作区根目录。同一仓库的所有克隆共享一个 peer；fork 的 origin 不同，因此单独归类；`gh pr checkout` 不改变 origin。

此前生成的 peer 无需迁移：旧版按 cwd 推导的 ID 会在本机重新算出；`peer_scope: "all"` 的跨 peer 召回本就包含它，使用 `"actor"` 时也会单独查询它。诊断脚本将其显示为 `previous peer`。各工作区配置层的列表取并集，而不是相互覆盖；在列表开头放入 `"!reset"` 可清除低优先级层贡献的项。未知字段会保留但不起作用；文件声明的版本不是 `1` 时会跳过整个文件并警告。

发送的请求头有：`Authorization: Bearer <key>`、`X-OpenViking-Account/User`（仅 trusted 模式）、`X-OpenViking-Actor-Peer`、`User-Agent: openviking-memory-<client>/<version>`。集成从不发送 `X-API-Key`。开源服务端仍接受该请求头，且两个密钥同时存在时优先采用它，因此网关注入的 `X-API-Key` 会覆盖集成提供的密钥；火山引擎托管的 OpenViking 服务只接受 Bearer。

## Peer：让一个目录拥有独立记忆

```json
{"version": 1, "peer": {"id": "my-project"}}
```

把这段配置保存为目标目录下的 `.openviking/config.json`。无论是否为仓库，该目录及其所有子目录的记忆都会写入指定 peer。

| 用户需求 | 操作 |
|---|---|
| “让这个文件夹单独记忆” | 在该目录的 `.openviking/config.json` 中填写 `peer.id`。 |
| “这两个仓库应该共享记忆” | 在两个仓库的 `.openviking/config.json` 中填写相同的 `peer.id`。 |
| “只召回这个项目的记忆” | 在同一文件中将 `recall.peer_scope` 设为 `"actor"`。 |
| “恢复以前按目录区分的方式” | 在同一文件中设置 `peer.source: "cwd"`；要对本机所有目录生效，则设置 `OPENVIKING_PEER_SOURCE=cwd`。 |
| “完全不按项目区分” | 在同一文件中设置 `peer.source: "none"`。 |

管理 peer 只涉及这个配置文件和诊断脚本显示路径的本机工作区登记文件。没有用于创建、重命名或合并 peer 的 `ov` 子命令。更改 ID 不会移动已有记忆：`peer_scope: "all"` 的跨 peer 召回仍能查到之前写入的内容；`"actor"` 下的额外查询也仍能查到引入 Git 推导前使用的 cwd ID。

## 服务端鉴权模式（见 `GET /health` → `auth_mode`）

| 模式 | 凭据 | 身份 |
|---|---|---|
| `dev` | 无需凭据，任何密钥均可 | 取 `X-OpenViking-Account/User` 请求头，否则为 `default`；角色为 root。 |
| `api_key` | 必须提供密钥 | 从密钥获取；服务端会静默去掉 account/user 请求头。 |
| `trusted` | root 密钥可选 | 从请求头获取；缺失时返回 400 `Trusted mode requests must include X-OpenViking-Account …`。 |

密钥格式：`base64url(account).base64url(user).base64url(secret)`（三段，身份信息可读）。其他格式返回 `401 Invalid API Key`，没有单独的“账号错误”提示。

`role: root` 的密钥只允许访问 `/api/v1/system/status`、`/api/v1/admin/*`、`/api/v1/observer/*`、`/api/v1/tasks/*` 和少数系统路径；集成使用的数据接口（`/api/v1/sessions`、`/api/v1/search`、`/api/v1/fs`、`/mcp`）均返回 `403 ROOT API keys cannot access tenant-scoped data APIs in api_key mode`。

## 错误信息对照

服务端（REST）格式：`{"status":"error","error":{"code":…,"message":…}}`

| HTTP | code | message | 含义 |
|---|---|---|---|
| 401 | UNAUTHENTICATED | `Missing API Key when resolving identity.` | 凭据未到达服务端（网关移除了 `Authorization`，或使用了小写 `bearer`）。 |
| 401 | UNAUTHENTICATED | `Invalid API Key` | 密钥未知或已撤销，或者密钥格式正确，但对应的账号或用户不存在。 |
| 403 | PERMISSION_DENIED | `ROOT API keys cannot access tenant-scoped data APIs …` | 将 root 密钥用作集成密钥。 |
| 403 | PERMISSION_DENIED | `Requires role: …` | 密钥有效，但角色不足以访问该路由。 |
| 400 | INVALID_ARGUMENT | `Trusted mode requests must include X-OpenViking-Account …` | trusted 模式缺少 account/user。 |
| 412 | FAILED_PRECONDITION | `User deletion is in progress` | 用户正在删除中。 |

直接访问 `/mcp` 时：`406 Not Acceptable: Client must accept both application/json and text/event-stream` 表示客户端必须接受这两种响应类型；`400` 返回纯文本 `Invalid Content-Type header`；`401/403` 以 JSON-RPC `-32001` 携带服务端消息；`404` 表示该 URL 下没有 MCP 端点。

集成的 MCP 代理报错（即宿主在工具调用失败时显示的内容）：

| JSON-RPC | 消息 | 含义 |
|---|---|---|
| `-32001` | `OpenViking MCP authentication failed (HTTP 401\|403). Check ~/.openviking/ovcli.conf or OPENVIKING_API_KEY …` | 凭据错误；`data.serverMessage` 包含服务端原文。 |
| `-32001` | `OpenViking MCP request failed. Check the configured URL (<mcpUrl>) …` | 传输错误。查看 `data.cause`：`fetch failed` 表示连接被拒、DNS 或 TLS 错误；`This operation was aborted` 表示超时；JSON `SyntaxError` 表示 SSE 响应体无法解析。消息中的 URL 就是实际使用的地址。 |
| `-32002` | `OpenViking MCP upstream returned HTTP <n>.` | 其他 HTTP 状态码；若 `data.serverMessage` 是 HTML，说明该 URL 不是 OpenViking 端点。 |
| `-32003` | `OpenViking MCP upstream returned an empty response` | 返回 2xx，但响应体为空或不是 JSON，可能是网络认证门户或代理插入的中间页面。 |

钩子日志可按阶段检索：`health_check`（连通性）；`push_turns` / `capture_write` / `pending_enqueue`（采集）；`recall_context_assembled` / `recall_search_summary` / `recall_injection_built`（召回）；`mcp-proxy` 的 `start`（可见解析后的 `mcpUrl`，`hasApiKey` 只表示存在密钥，不代表有效）；`uncaught`（崩溃）。一般的代理请求失败不会写日志，应查看标准输出上的 JSON-RPC 错误。

## 本地服务端（仅适用于回环地址）

| 路径 | 用途 |
|---|---|
| `~/.openviking/ov.conf`（或 `OPENVIKING_CONFIG_FILE` 指定的位置，再回退到 `/etc/openviking/ov.conf`） | 服务端配置。诊断脚本针对集成解析到的那份配置检查是否混入插件专用字段；如果服务端以其他 `--config` 启动，它实际使用的是启动时指定的文件。 |
| `<storage.workspace>/` | 数据目录：`viking/`（内容）、`vectordb/context/`（索引）、`_system/queue/queue.db`。`storage.workspace` 默认为相对于服务端工作目录的 `./data`。 |
| `<workspace>/log/openviking.log` | 仅在 `log.output: "file"` 时使用。默认输出到 stdout（终端、tmux、nohup 输出文件、`journalctl -u openviking` 或 `docker logs openviking`）。日志按时间轮转，文件名为 `openviking.log.YYYY-MM-DD`。 |
| docker | 容器名 `openviking`，镜像 `ghcr.io/volcengine/openviking`；`~/.openviking` 挂载到 `/app/.openviking`，其中包含配置、ovcli.conf 和数据。可执行 `docker exec openviking openviking-server doctor`。 |

进程命令为 `<python> -E …/bin/openviking-server`。请按命令行中的 `openviking-server` 查找，不要按进程名（`Python`）查找。默认监听 `127.0.0.1:1933`；`--host`/`--port` 会覆盖 `server.host`/`server.port`。初始化完成后才监听端口，因此启动期间出现 `connection refused` 属正常现象；`/health` 返回 200 不代表 embedding 或 VLM 正常。如果服务端启动时退出，会在启动终端输出原因；在前台运行 `openviking-server` 是最快的查看方式。这是用户的进程，停止或重启前先征得同意。

`GET /ready`（无需鉴权，返回 200 或 503）：`{"status":"ready"|"not_ready","checks":{"agfs":{"status":…,"checks":{"filesystem":…}},"vectordb":…,"api_key_manager":…,"embedding":…,"ollama":…}}`。`ok`、`not_configured` 和 `not_supported` 均算作健康；`embedding` 会实际调用一次嵌入接口，时限 10 秒。启动期间返回 `503 {"status":"not_ready","reason":"initializing"}`；尚未提供此端点的旧服务端返回 404。官方 Docker 镜像在没有 ov.conf 时，对所有路由都返回 `503 {"status":"pending_initialization", "fix":[…]}`。

启动失败信息（由服务端输出；除另有说明外，退出码为 1）：

| 错误原文 | 原因 |
|---|---|
| `OpenViking configuration file not found.` | 所有解析出的路径下都没有 ov.conf。 |
| `Unknown config field '…' in OpenVikingConfig` / `Extra inputs are not permitted` | 出现未知字段，包括只有集成才读取的顶层 `<harness>` 块和 `server.url`。 |
| `SECURITY: server.auth_mode='dev' requires server.host to be localhost` | 以 dev 模式（未配置 `auth_mode` 和 `root_api_key`）监听非回环地址。 |
| `Invalid server.root_api_key: empty string is not allowed` | 配置使用了 `""` 而不是 `null`。 |
| `Another OpenViking process is already using the data directory` | 两个服务端使用同一工作区（退出码 3，`Application startup failed. Exiting.`）。 |
| `EmbeddingRebuildRequiredError` / `embedding dimension (…) does not match current configuration` | 已有工作区更换了 embedding 模型（退出码 3）。 |
| `[Errno 48] / [Errno 98] Address already in use` | 端口被占用；可用 `lsof -nP -iTCP:1933 -sTCP:LISTEN` 检查。 |
| `FATAL: AUTHENTICATION HEALTH CHECK FAILED` | OIDC/LDAP 后端不可达。 |

服务端运行日志中的关键信息：`Dimension mismatch`（配置的维度不符），`Dense vector dimension mismatch`（写入被丢弃），`Credential … failed with auth` 和 `Backup VLM also failed`（VLM 密钥问题），`Embedding circuit breaker is open`（服务提供方不可用，消息已重新入队）。

`openviking-server doctor`（等同于 `ov doctor`）检查配置、Python、原生引擎、AGFS、鉴权、Embedding（实际探测）、VLM（只检查密钥是否存在）、Ollama、VikingBot 和磁盘。只输出文本，遇到 FAIL 时退出码为 1；需要使用服务端的 Python 环境。仅通过 npm / cargo 安装的独立 Rust `ov` 二进制会报告 `unknown command`。

## 常见症状与排查方法

| 症状 | 可能原因 | 如何确认 | 处理方式 |
|---|---|---|---|
| 修改 `ovcli.conf` 后不再工作 | 编辑时破坏了 JSON 格式 | 诊断输出含 `cannot be parsed` | 修复 JSON。 |
| 编辑 `ovcli.conf` 或执行 `ov config switch` 都不生效 | 环境变量或 shell 启动文件导出的值优先（`credential source: env`） | 诊断输出含 `← env`；运行 `env \| grep OPENVIKING_` | 移除对应的 export。 |
| 服务端健康但召回为空 | 密钥错误（401 也表现为无结果）、用户空间不符、peer 范围或分数阈值不合适 | 携带密钥访问 `/health`；检查 `/api/v1/system/status` → `result.user` | 修正密钥；设置 `OPENVIKING_PEER_ID`；降低 `OPENVIKING_SCORE_THRESHOLD`。 |
| 移动仓库或改名后召回为空 | 现在很少出现：peer 默认跟随 `origin`，移动、改名、使用 worktree 或重新克隆都不改变它。无 origin 的仓库会回退到根路径，移动后身份仍会变化 | 查看诊断结果 `peer … ← workspace (…)`：`{git_remote}` 不受移动影响，`{git_root}` 会受影响；`previous peer` 显示旧 ID | 执行 `git remote add origin …`，或在 `.openviking/config.json` 中固定 `peer.id`，也可设置 `OPENVIKING_PEER_ID`。 |
| 非仓库目录中没有项目记忆 | 这是预期行为：向上找不到 `.git` 或 `.openviking/config.json` 时没有 peer，记忆存于用户级空间 | 诊断报告的 Workspace 节显示 `not a workspace: …` | 在该目录创建含 `peer.id` 的 `.openviking/config.json`，也可保持现状。 |
| 只有某个仓库无法召回或采集 | 已提交的 `.openviking/config.json` 关闭了 `recall.enabled` / `capture.enabled`，或固定了 `peer.id` | Workspace 节有 `<key> = … ← config.json (workspace)`，并伴有提示警告 | 用 `.openviking/config.local.json` 或 `~/.openviking/workspaces/<slot>.json` 覆盖。 |
| 看似连接正常，MCP 工具仍返回 401 | `/health` 不需要鉴权 | 诊断结果含 `api key rejected` | 修正密钥。 |
| 缺少 MCP 工具 | 插件 MCP 未加载、缺少 node，或 `/mcp` 未经代理转发 | 检查诊断报告的 Plugin install 部分和 Connection 部分的 `/mcp` 探测结果 | 启用插件、修复 node 环境或反向代理配置。 |
| curl 正常，集成却显示离线 | 使用了企业代理或私有 CA，Node 默认不使用它们 | 查看诊断报告的代理/TLS 提示；运行 `node -e "fetch('<url>/health')"` | 在启动环境中设置 `NODE_USE_ENV_PROXY=1` / `NODE_EXTRA_CA_CERTS`。 |
| 出现 `0 memories extracted`，或提交会话始终不产生记忆 | 服务端未配置 VLM、VLM 调用失败，或 embedding 失败 | 诊断报告 `/ready: embedding`；ov.conf 缺少 `vlm` 块；服务端日志出现 `Backup VLM also failed` / `Credential … failed with auth` | 修正 ov.conf 中的 VLM/embedding 配置，重启服务端。 |
| 编辑 ov.conf 后立刻出现 `server unreachable` | 新配置导致服务端在重启时退出 | 查看诊断报告 Server health 中的配置检查，以及服务端终端的启动信息 | 修正指出的问题，再次启动。 |
| 切换 embedding 模型后召回为空且索引不再增长 | 维度不匹配，所有向量写入均被丢弃 | 启动时报 `EmbeddingRebuildRequiredError`，或运行中的日志出现 `Dense vector dimension mismatch` | 恢复原模型或使用新工作区。 |
| 安装程序提示 `Unsupported OS` | 系统是 Windows | — | 按该宿主的文档手动安装。 |

## Claude Code

专用诊断脚本为 `hosts/claude-code/ov-memory-doctor.mjs`；`scripts/ov-memory-doctor.mjs` 会转交给它执行。如果报告显示 `this script is not running from the registered install`，请从报告给出的路径重新运行：Claude Code 实际执行的是该副本中的钩子。

| 路径 | 用途 |
|---|---|
| `~/.claude/plugins/installed_plugins.json` | 安装登记信息：`plugins["openviking-memory@openviking"][0].installPath/version/lastUpdated`。 |
| `~/.claude/plugins/known_marketplaces.json` | `openviking` 市场对应的 `source`（`directory` 路径、`github` 或 TOS 清单的 `url`）、`installLocation`、`autoUpdate`。 |
| `~/.claude/plugins/cache/openviking/openviking-memory/<version>/` | Claude Code 实际运行的副本，按 `.claude-plugin/plugin.json` 中的版本号区分。 |
| `~/.claude/settings.json` | `enabledPlugins`、`statusLine`、可选 `env` 及旧版 `hooks`。 |
| `~/.openviking/marketplaces/openviking-claude/` | 旧安装程序生成的目录型市场；重新运行安装程序会将市场登记切换到 TOS URL。 |
| `~/.openviking/memory-plugin-marketplace/` | 发行包解压后的插件目录。仅在 Claude Code 2.1.224 之前作为市场使用，不支持自动更新。 |
| `~/.openviking/state/` | `last-recall.json`、`last-capture.json`、`last-session-event.json`、`daily-stats.json`、`server-probe.json`、`host-cli-probe.json`、`recall-digest.json`、`ws-identity-<hash>.json`。仅由 Claude Code 写入。 |
| `~/.openviking/last_inject.md` | 最近一次 SessionStart 注入的完整文本。 |

| 诊断结果 | 含义 | 操作 |
|---|---|---|
| `plugin disabled — every hook exits immediately` | 没有可解析的配置、`OPENVIKING_MEMORY_ENABLED=0`，或 ov.conf 设置了 `claude_code.enabled: false` | 按报告指出的原因修复。新机器上创建 `~/.openviking/ovcli.conf`，填写 `url` 和 `api_key`（`chmod 600`）。 |
| `not registered in installed_plugins.json` / `claude plugin list does not show …` | 插件从未安装，或安装在旧 ID 下 | 用 `--harness claude` 重新运行安装程序。 |
| `plugin is disabled in ~/.claude/settings.json` | 已安装，但 `enabledPlugins` 对应值为 false 或缺失 | 执行 `claude plugin enable openviking-memory@openviking`，重启 Claude Code。 |
| `marketplace 'openviking' … missing directory`，或登记为文件 | 检出目录或归档已移动，或市场被登记成文件（`marketplace update` 会报 EISDIR） | 执行 `claude plugin marketplace remove openviking`，再重新运行安装程序。 |
| `no skills/ directory in this plugin copy`，或已登记版本落后于仓库 | 按版本号区分的缓存已过时；若版本号未变，`claude plugin update` 不会做任何改动 | 执行 `claude plugin marketplace update openviking && claude plugin uninstall openviking-memory@openviking && claude plugin install openviking-memory@openviking`。 |
| `legacy openviking hooks … settings.json`、多余插件 ID，或用户级 MCP `openviking` | 2.0 之前的安装残留导致每个钩子触发两次、MCP 服务注册两次 | 先备份 `~/.claude/settings.json`，移除 `.hooks` 中的 openviking 项；执行 `claude plugin uninstall <stale id>` 和 `claude mcp remove openviking -s user`。 |
| `last auto-recall … reason=offline/bypass/disabled/short_query` | 钩子已运行，但决定不注入 | `offline` → 检查连接；`bypass` → 检查 `OPENVIKING_BYPASS_SESSION*`；`short_query` → 提示词短于 `minQueryLength`。只有 `no_results`/`filtered_out` 表示执行了搜索；搜索返回 401 也会显示为 `no_results`。 |
| `turns_failed > 0` / `capture payload(s) waiting` | 写入被拒（401/403/404 直接丢弃，不进队列），或当时服务端不可用（进入队列，下次 SessionStart 重放） | 修复凭据或连接；`OPENVIKING_WRITE_PATH_ASYNC=0` 可让错误显示在 stderr。 |

- `OPENVIKING_DEBUG=1` 必须传给 Claude Code 自身的进程。仅在 shell 中 export 不会生效，应写入 `~/.claude/settings.json` 的 `env` 块。`PATH`、`NODE_USE_ENV_PROXY` 和 `NODE_EXTRA_CA_CERTS` 也在这里设置。`cc-hooks.log` 中出现 `subagent-stop transcript_read ENOENT` 无害，可忽略。
- MCP 接入：`claude mcp list`（较慢，约 30–60 秒）应显示 `plugin:openviking-memory:openviking: node <installPath>/servers/mcp-proxy.mjs - ✔ Connected`；运行 `claude mcp get 'plugin:openviking-memory:openviking'` 时需使用带引号的完整名称。在会话内使用 `/mcp` 可重新连接代理。
- 追踪一次采集：从 `~/.openviking/state/last-capture.json` 读取 `ov_session_id`。`last-capture.json` 还记录 `turns_captured`、`turns_queued`（可重试）、`turns_failed`（已丢弃）、`pending_tokens`、`commit_count`；`last-recall.json` 记录 `reason`（`ok`、`no_results`、`filtered_out`、`short_query`、`offline`、`bypass`、`disabled`、`bad_stdin`）、`count` 和 `latency_ms`。
- 状态栏：`OV ✓` 表示 `/health` 在 1 秒内返回 200（不代表鉴权成功）；`OV ⚠ slow` 表示探测超时；`OV ✗ offline` 表示连接被拒、DNS/TLS 错误或响应不是 2xx；`OV ⚡ bypass` 表示匹配绕过条件；`✗ N dropped` 对应 `turns_failed`。不活跃超过 30 分钟后，状态栏会隐藏细分项；只剩 `OV ✓` 说明空闲，不是故障。状态栏全空则可能是 `statusLine.command` 指向的路径不存在、设置了 `OPENVIKING_STATUSLINE=off`，或插件已禁用。
- `hooks/hooks.json` 中的钩子超时：SessionStart 120 秒，UserPromptSubmit 60 秒，Stop 和 SubagentStop 45 秒，PreCompact 和 SessionEnd 30 秒，SubagentStart 10 秒，PreToolUse 和 PostToolUse 5 秒。提交提示词时若多等约 10–30 秒，是本地压缩器启动 `claude -p` 所致（可将 `OPENVIKING_RECALL_COMPRESS=off`，或设为 `server`）。
- 更新：通过 GitHub 安装的，执行 `claude plugin marketplace update openviking && claude plugin update openviking-memory@openviking`；通过 TOS 安装且 Claude Code 版本为 2.1.224 或更高的，会在后台自动更新，也可按需执行 `claude plugin update openviking-memory@openviking`；旧版 TOS、归档和开发仓库检出安装则需重新运行安装程序。
- `hosts/claude-code/setup.mjs` 需要 TTY；新机器可直接写入 `ovcli.conf`，或重新运行安装程序。不要将 `claude plugin list` 通过管道传给 `grep -q`，先保存输出再检查（启用 `pipefail` 时，管道提前退出会被误判为“未安装”）。
- `OPENVIKING_MEMORY_ENABLED=0` 会禁用钩子，但不会禁用 MCP 工具；`OPENVIKING_MCP_URL` 对此插件无效。

## Codex

专用诊断脚本为 `hosts/codex/ov-memory-doctor.mjs`；`scripts/ov-memory-doctor.mjs` 会转交给它执行。Codex 从插件缓存执行钩子，因此应从本技能源文件所在的副本运行诊断。如果报告显示 `cached plugin X differs from this copy`，请从 `~/.codex/plugins/cache/openviking/openviking-memory/<newest version>/` 重新运行。

| 路径 | 用途 |
|---|---|
| `~/.codex/config.toml` | `[features] hooks`（或旧版 `plugin_hooks`）、`[plugins."openviking-memory@openviking"] enabled`、`[marketplaces.openviking]`（来源、ref），以及 `session_start`、`user_prompt_submit`、`stop`、`session_end`、`pre_compact` 对应的 `[hooks.state."openviking-memory@openviking:hosts/codex/hooks.json:<event>:0:0"] trusted_hash`。`CODEX_CONFIG_FILE` 可更改文件位置。 |
| `~/.codex/plugins/cache/openviking/openviking-memory/<version>/` | Codex 实际执行钩子的副本，按 `.codex-plugin/plugin.json` 中的版本号区分。 |
| `~/.codex/.tmp/marketplaces/openviking/` | 市场的 Git 克隆；`codex plugin list --json` 报告的源路径指向其中的插件。 |
| `~/.openviking/codex-plugin-state/recall-compressor-profile.json` | 本地压缩器探测结果缓存（`profile.enabled`、`model`、`source`）；`OPENVIKING_CODEX_STATE_DIR` 可更改位置。如果其中有旧版插件的 `<session_id>.json`，会读取一次，作为起始游标。 |
| `~/.openviking/codex-plugin.rc.sh`、`~/.openviking/codex-memory-plugin/runtime/` | 引入插件市场前的安装程序残留。如果仍通过 source 加载该 rc 脚本，它会导出 `OPENVIKING_*` 并锁定为环境变量凭据模式。 |

| 诊断结果 | 含义 | 操作 |
|---|---|---|
| `codex plugin list does not show …` | 插件从未安装，或安装在旧 ID 下 | 用 `--harness codex` 重新运行安装程序。 |
| `hooks disabled in [features]` / `hooks feature is disabled in Codex` | 当前版本使用的钩子功能已禁用 | 在 `~/.codex/config.toml` 的 `[features]` 下设置 `hooks = true`（旧版 Codex 用 `plugin_hooks = true`），并重启 Codex。 |
| `[features] hooks enabled by default` | 当前 CLI 报告钩子已启用；旧版 `plugin_hooks` 不起作用 | 继续检查其余项目。 |
| `[features] hooks is not set`（提示） | CLI 探测未能确定功能状态，旧版开关也未给出结论 | 用 `codex features list` 核实；不能仅凭字段未设置就认定钩子被禁用。 |
| `[plugins."…"] enabled = false` / `installed but disabled` | config.toml 中禁用了插件 | 设置 `enabled = true` 并重启 Codex。 |
| `hooks disabled in [hooks.state]` | 用户在信任提示中拒绝了某个钩子 | 从对应 `[hooks.state."…"]` 块中移除 `enabled = false`；再次批准该钩子。 |
| `hooks without a trust record yet` | Codex 尚未批准这些钩子（新安装，或更新时 `hooks.json` 有变更） | 启动 Codex 会话并接受钩子提示；这不是故障。 |
| `marketplace 'openviking' is not registered`，或根目录缺失 | 市场已移除，或其克隆目录已被删除 | 重新运行安装程序。 |
| `plugin.json does not declare skills` | 插件副本过旧，未加载附带的技能 | 更新插件。 |
| 意外出现 `credential source: env` | 遗留的 `OPENVIKING_*` 变量强制使用环境变量模式，`ov config switch` 和 ovcli.conf 改动均不生效 | 取消设置该变量（检查 shell 启动文件及残留的 `~/.openviking/codex-plugin.rc.sh`）。 |
| `more than one copy of openviking-memory is installed` | 同时安装了两个插件 ID（旧版为 `openviking-plugins-local`） | 执行 `codex plugin remove <stale id>`。 |

- `hosts/codex/hooks.json` 中的钩子超时：SessionStart 70 秒，UserPromptSubmit 130 秒，Stop 30 秒，SessionEnd 3 秒（Codex 强制限制在 3 秒，钩子会另起独立工作进程），PreCompact 60 秒。提交提示词时若卡顿，可能是每次召回时运行了本地压缩器（`codex exec`）；可用 `OPENVIKING_RECALL_COMPRESS=0` 验证。
- 修改 `~/.codex/config.toml` 时，只改上文点名的字段。要停用插件，可执行 `codex plugin remove openviking-memory@openviking`，或设置 `enabled = false`。
- 更新：对 GitHub/TOS 的 Git 市场执行 `codex plugin marketplace upgrade openviking`（保留已固定的 ref；安装程序则会以当前 ref 重新登记）。对于本地目录市场，或升级报告已是最新版但故障仍在的情况，重新运行安装程序。
- `hosts/codex/setup.mjs` 需要 TTY；新机器可直接写入 `ovcli.conf` 或重新运行安装程序。`~/.openviking/state/*.json` 和 `cc-hooks.log` 属于 Claude Code，不属于 Codex。

## 链接

- 源代码：<https://github.com/volcengine/OpenViking>
- 文档索引：<https://docs.openviking.ai/llms.txt>
