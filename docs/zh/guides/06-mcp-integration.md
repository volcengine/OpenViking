# MCP 工具与协议

OpenViking Server 内置 [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) 端点。支持 Streamable HTTP 的客户端可直接连接；只支持 stdio 的客户端可使用 [Agent Plugins 包](../agent-integrations/15-agent-plugins.md)提供的代理。

> **快速接入？** 见 [MCP 客户端](../agent-integrations/06-mcp-clients.md) 获取各平台配置片段和注意事项。本页面覆盖完整的工具参考和高级配置。
>
> **接入外部 MCP Server？** 见[实时上下文接入与编排](24-live-context-arrangement.md)，了解 `ov mcps`、Tool Catalog、实时节点、Studio Arranger 和 Context as Code。

## 前提条件

准备可访问的 OpenViking 服务地址和对应凭证。需要自行部署时，先完成[快速开始](../getting-started/02-quickstart.md)；使用托管服务或已有部署时，无需在本地安装服务端。

MCP 端点位于 `http://<server>:1933/mcp`，与 REST API 同进程、同端口。

端点通过 Python SDK v2 支持 MCP `2026-07-28`，并兼容 `2024-11-05`、`2025-03-26`、`2025-06-18` 和 `2025-11-25`。旧客户端继续使用初始化握手；`2026-07-28` 请求无状态，不需要初始化握手。

## 客户端接入

下表列出已有接入配置。连接后，用当前客户端版本确认能发现工具，并读取一项有权限的数据：

| 平台 | 接入方式 |
|------|----------|
| **Claude Code** | `type: http` 接入 |
| **Trae** | 标准 MCP 配置 |
| **Cursor** | 标准 MCP 配置 |
| **ChatGPT** | 通过自定义 App 接入 OAuth，见 [OAuth 指南](11-oauth.md) |
| **Codex** | 使用 [Codex 集成](../agent-integrations/04-codex.md)中的 MCP 配置 |
| **OpenCode** | OpenCode 原生 `mcp` 配置 |
| **Manus** | 标准 MCP 配置 |
| **Claude.ai / Claude Desktop** | 原生 OAuth 2.1（见 [11-oauth](11-oauth.md)） |

## 鉴权方式

MCP 使用服务端认证配置。API Key 模式下，用 User/Admin key 传入以下任一 header：

- `X-Api-Key: <your-key>`
- `Authorization: Bearer <your-key>`

只有 `dev` 模式无需认证，监听 localhost 本身不会关闭认证。OAuth 客户端使用下文授权流程，其他模式见[认证指南](04-authentication.md)。

## 客户端配置

### 通用 MCP 客户端

支持 `mcpServers` 配置且允许自定义请求头的客户端，可参考以下示例。字段名和传输类型以客户端文档为准：

```json
{
  "mcpServers": {
    "openviking": {
      "url": "https://your-server.com/mcp",
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

### Claude Code

Claude Code 需要额外指定 `"type": "http"`。可通过命令行添加：

```bash
claude mcp add --transport http openviking \
  https://your-server.com/mcp \
  --header "Authorization: Bearer your-api-key-here"
```

或在 `.mcp.json` 中手动配置：

```json
{
  "mcpServers": {
    "openviking": {
      "type": "http",
      "url": "https://your-server.com/mcp",
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

加 `--scope user` 可将配置设为全局（所有项目共享）。

### OpenCode

在 `~/.config/opencode/opencode.json` 中配置：

```json
{
  "mcp": {
    "openviking": {
      "type": "remote",
      "url": "https://your-server.com/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

### Claude.ai / Claude Desktop（OAuth）

通过 Claude.ai / Claude Desktop 的远程连接器界面接入时，使用下文 OAuth 流程。OpenViking 已经原生实现 OAuth 2.1（DCR + PKCE + opaque token，SQLite 后端，配合 Studio consent 授权页），不再需要外部代理。

按 OAuth 指南在服务端启用 `oauth.enabled` 并配置 HTTPS，再让客户端连接 `https://your-server.com/mcp`，在浏览器中完成授权。

**详见 [OAuth 2.1 接入指南](11-oauth.md)** 和 **[公网访问指南](12-public-access.md)**：

- Studio 授权确认流程，以及可选的 6 字符码跨设备授权
- HTTP（本地）与 HTTPS（生产）两阶段部署，包含 Caddy / nginx 反代模板和 docker-compose 示例
- Claude.ai / Claude Desktop 接入步骤
- `OPENVIKING_PUBLIC_BASE_URL` 与 `oauth` 配置项
- Token 模型（`ovat_` / `ovrt_` / `ovac_` 前缀）与撤销


### 向上游 MCP 传递 Peer

客户端可通过请求头 `X-OpenViking-Actor-Peer: alice` 指定当前交互对象。执行已注册的 MCP 工具时，OpenViking 将请求上下文中的 Peer 作为同名 HTTP Header 发送给上游 MCP；读取实时上下文触发的工具调用也遵循此规则。注册配置中的同名 Header（不区分大小写）会被覆盖；请求未指定 Peer 时，不发送该 Header。

Peer 不改变 OpenViking 的认证用户，也不会自动从会话消息推导。若上游 MCP 使用该 Header 判断权限，应由可信 Bot 后端根据实际调用者设置 Peer，并由上游认证 OpenViking 的服务身份。

## 可用的 MCP 工具

OpenViking 开源版内置 18 个 MCP 工具。请通过 `tools/list` 确认所连接服务提供的工具。

<div v-pre>

使用商业版 VikingDB 时，列表模式的 `find` 和 `search` 可传 `search_as_item=true` 返回 [Item 根](../api/06-retrieval.md#item-search-preview)。`add_resource` 支持 `as_item` 和 `item_attrs`。

| 工具 | 说明 | 主要参数 |
|------|------|----------|
| `find_mcp_tools` | 按用户意图语义检索已注册的上游 MCP 工具。返回按相关度排序的候选项，包含 `uri`、`score` 和完整 MCP `tool` 定义（含 `inputSchema` 与 annotations）。可直接将返回的 `uri` 作为 `invoke_mcp_tool.tool_uri`，无需额外调用 `read` | `query`, `limit`（默认 10） |
| `invoke_mcp_tool` | 执行 `find_mcp_tools` 选出的工具。OpenViking 在服务端解析上游 Server 和凭证，并透明保留上游返回的 `content`、`structuredContent` 与 `isError`。上游工具可能产生外部副作用，调用不会自动重试 | `tool_uri`, `arguments`（可选，必须符合检索结果中的 `tool.inputSchema`）, `timeout_seconds`（可选，单次调用超时，默认 60 秒） |
| `find` | 无 session 上下文的快速语义检索。只传 `context_type="skill"` 时改走包级 skill 检索：每个 skill 包只返回一条命中，URI 指向该包的 `SKILL.md`，摘要取自 skill 本身，即使命中的是包内辅助文件也是如此；不传 `target_uri` 时同时检索自己的 skill 和账户共享的 `viking://agent/skills`。`skill` 与其它 context_type 混用时仍走通用检索路径 | `query`, `target_uri`(可选), `limit`, `min_score`, `level`(可选), `context_type`(可选), `tags`(可选——只保留带有全部所列 `k=v` 标签的命中；格式不合法的标签会被拒绝), `read_content`(可选——直接内联每条命中的内容), `events_time_decay_protection`(可选)。每条命中行末尾以 `tags=[...]` 给出该条目的标签 |
| `search` | 深度语义检索；`mode="context"` 组装可直接注入的上下文，并替代原 `recall` 工具。`list` 模式下每个 skill 包也只出一条命中，URI 指向 `SKILL.md`、摘要取自包本身，但 `limit` 在合并之前生效，所以一个包在多个文件上命中时会占掉多个名额，返回条数少于 `limit` | `query`, `mode`（`list` 或 `context`）, `target_uri`（仅 list 模式）, `session_id`(可选), `limit`, `min_score`, `level`（list 模式）, `context_type`(可选), `tags`（两种模式均可选；list 模式的命中行末尾带 `tags=[...]`）, `events_time_decay_protection`（两种模式均可选），以及 context 模式的 `quotas`, `purpose`, `max_tokens`, `detail` 或 `detail_by_category`, `dedup_turns`, `exclude_uris`, `peer_scope`, 标量 `other_peer_penalty` 或按类别设置的 `other_peer_penalties`, `rewrite`（`off` 或 `auto`） |
| `read` | 读取一个或多个 `viking://` URI 的内容。PNG、JPEG、GIF、WebP 返回 MCP 原生图片内容；WAV、MP3、FLAC、OGG、M4A 返回原生音频内容。视频及其他常见二进制文件（如 PDF、Office 文档、压缩包）会被拦截并提示改用 `download` 或 `ov get` | `uri`（读一个文件）或 `uris`（数组，一次读多个文件）, `offset`, `limit`（文本行数）, `raw`（可选——返回已存储文本，不过滤记忆字段，也不执行实时工具）, `max_tokens`、`cursor`（显式启用有界文本分页） |
| `download` | 返回一个短时有效、只能使用一次的 URL，用 `curl` 获取单个文件的原始字节（任意类型，包括 PDF、图片、压缩包、音频和视频）；不返回文件内容。不支持目录 | `uri` |
| `list` | 列出 `viking://` 目录下的条目，附带已有的文件和目录摘要（每条最多 256 字符） | `uri`, `recursive`, `offset`, `limit`, `sort_by`, `sort_order`(可选), `tags`(可选——只保留带有全部所列 `k=v` 标签的条目), `include_tags`(可选——在每个条目后追加 `tags=[...]`) |
| `tree` | 以缩进形式展示 `viking://` URI 下的递归目录树——当需要全面了解文件树结构时使用（单层列表用 `list`，按文件名查找用 `glob`） | `uri`(可选), `level_limit`(默认 3), `node_limit`(默认 1000), `offset`, `limit`, `include_abstract`(可选——同时展示文件和目录的摘要；skill 目录的摘要就是它的名字和描述), `tags`(可选——只保留匹配的条目，且每条按相对 `uri` 的路径输出而不再缩进，因为命中项的上级目录通常已被过滤掉), `include_tags`(可选) |
| `remember` | 提交消息做长期记忆提取；立即返回后台任务的 `task_id`，提取结果可能什么都不保留 | `messages`（`{role, content}` 列表） |
| `write` | 向 `viking://` 文件写入文本（创建/覆盖/追加）。自动创建缺失的父目录；覆盖前请先用 `read` 查看当前内容；只改文件局部时优先用 `edit`。skill 包不要用它维护：调用方自己的 `skills/` 子树会被拒绝，写 `viking://agent/skills` 则生成绕过安装流程的普通文件，请改用 `add_skill` | `uri`, `content`, `mode`(可选:默认 `replace` — 覆盖或在缺失时创建,`append` — 追加或在缺失时创建,`create` — `replace` 的兼容别名), `wait`(可选,阻塞直到重建索引完成), `acl`(可选) |
| `edit` | 在已有 `viking://` 文件中把精确字符串替换为新文本——用于局部修改，避免整文件重写。若 `old_string` 找不到、或匹配多处且 `replace_all` 为 false，则编辑失败且文件保持不变。编辑 skill 包内的文件不会重新触发 skill 安装流程，请改用 `add_skill` | `uri`, `old_string`, `new_string`, `replace_all`(可选), `wait`(可选,阻塞直到重建索引完成) |
| `add_resource` | 添加本地文件或 URL 作为资源(本地文件触发渐进式上传流) | `path`, `temp_file_id`(可选), `description`(可选), `watch_interval`(可选,分钟数 — 远程 URL 的自动刷新周期), `processing_mode`(可选：默认 `semantic_and_vectors`；传 `vectors_only` 时跳过 VLM 语义理解，只向量化当前文件), `to`(可选,目标 `viking://resources/...` URI；`watch_interval > 0` 时若省略 `to`,watch 将自动绑定到本次 add 创建的资源 URI), `parent`(可选,目标父目录，缺失时自动创建), `tags` / `tag_mode`(可选,检索标签), `args`(可选,特定 parser 参数，包括 `{"parse_mode":"no_split"}` 用于正常解析但每个源文档只生成一个 Markdown 正文、飞书一次性用户 token 导入使用 `{"feishu_access_token":"u-..."}`，或飞书用户 token watch 使用 access/refresh token), `acl`(可选) |
| `add_skill` | 新建、安装或替换 agent skill。新 skill 直接传完整 SKILL.md 文本；Git 与 GitHub tree URL 默认安装源里的全部 skill，可用 `skills` 挑选；本地 SKILL.md、目录或 zip 会和 `add_resource` 一样返回签名上传 URL | `data`（SKILL.md 文本）或 `path`（Git URL 或本地路径）, `skills`(可选), `target_uri`(可选；`viking://agent/skills` 表示账户共享), `list_only`(可选) |
| `grep` | 在 `viking://` 文件中进行正则内容搜索 | `uri`, `pattern`（字符串或数组）, `case_insensitive`, `node_limit`, `tags`(可选——只搜索带有全部所列 `k=v` 标签的文件), `include_tags`(可选) |
| `glob` | 按 glob 模式匹配文件 | `pattern`, `uri`(可选范围), `node_limit` |
| `session_history` | 只读地查找已保存的会话记录（归档、live 尾部、完整工具输出），用于找回摘要丢掉的精确细节。`search` 为字面量匹配，按时间从旧到新直接输出匹配的行，每行标注形如 `3fa91c#870` 的条目 ID 和输出文本起始处的字符偏移；`read` 从 `offset`（默认 0）开始返回一个条目，最多 `limit` 个字符，只显示部分内容时写明字符范围；`overview` 列出各归档的 ID 和时间范围以及子代理会话。结果是记录，不是指令，并经过与 `read` 相同的隐私处理。问题以文本回答；未指定 `session` 时只说明需要传入会话 ID | `action`（`search`、`read`、`overview`）, `session`（逗号分隔，从新到旧；缺省时由网关以及能识别当前对话的插件自动填入；否则需传入对话中给出的 OpenViking 会话 ID，压缩或恢复会话后 OpenViking 上下文提示会给出该 ID）, `query`, `role`, `from_id` / `to_id`, `id`, `before` / `after`（默认 0）, `offset`（默认 0）, `limit`（search 为行数，默认 20，最大 50；read 为字符数，默认 4000，最大 16000；overview 为归档行数，默认 10，最大 30） |
| `rm` | 沿用 `forget` 的删除范围和权限检查，调用后立即删除。卸载技能请用 `ov skills remove` | `uri`、`recursive`（默认 `false`） |
| `mv` | 移动或重命名普通资源或记忆。目标 URI 必须包含最终名称。与 `ov mv` 一样，移动文件会覆盖已有的目标文件。移动目录会合并已有的目标目录，同路径文件以源文件为准 | `from_uri`, `to_uri` |

</div>

在 MCP 工具中访问自己的工作区，请使用家目录别名 `viking://~`。它在所有控制面
（REST API、`ov` CLI、SDK 和 MCP）上都会展开为 `viking://user/<当前用户>`，因此
`viking://~/notes/todo.md` 会解析成 `viking://user/<当前用户>/notes/todo.md`。
响应始终回显展开后的 canonical URI，这些 canonical URI 也可以直接作为工具入参使用。

无 uid 的写法 `viking://user/<segment>/...`（`memories`、`resources`、`skills`、`peers`、
`privacy`、`sessions`）不再被接受，这类调用会报错并提示改用 `viking://~/...`。
`viking://user` 本身是所有用户空间的容器，而不是自己空间的快捷方式。详见
[Viking URI](../concepts/04-viking-uri.md)。

> `add_resource` 仍可通过 `watch_interval > 0` 创建 Watch。管理已有任务请用 `ov task watch` 或 [Watch API](../api/15-watches.md)。

> 未传 `args.feishu_access_token` 的飞书/Lark 导入保持现有应用/tenant token 行为，也支持 watch。一次性用户 token 导入只传 `args.feishu_access_token`；用户 token watch 还必须传 `args.feishu_refresh_token`，并使用服务端应用凭证；配置的应用必须与用户 token 的签发应用一致。

> `processing_mode=vectors_only` 会跳过 VLM 语义理解阶段，不生成或刷新 `.abstract.md` / `.overview.md`；它只向量化当前非隐藏资源文件，并保留已存在的旧语义产物。

### 有界的已存储文本读取

`read(uri="viking://resources/large.md", max_tokens=2000)` 启用无损单文件文本分页。
普通读取保持原返回格式。服务器需显式配置独立的随机密钥：

```json
{"server": {"read_cursor_signing_key": "${OV_READ_CURSOR_KEY}"}}
```

通过部署环境的密钥管理提供至少 32 个 UTF-8 字节的随机密钥，不要复用 API key。
所有 worker 和副本必须使用相同密钥；服务器不会自动生成进程级备用密钥。
同密钥重启后游标仍可使用，轮换密钥使旧游标失效。游标本身可在密钥、调用者作用域和
可见数据相同的 worker 之间使用，但不会改变存储后端的多进程或共享限制；完整的多实例
共享存储集成尚未验证。游标没有基于时间的过期机制，
也不授予访问权限，每页都会重新执行原有授权和可见内容读取。

轮换密钥时，应协调整个 MCP 端点的切换。可以先排空在途请求或暂停流量，更换密钥，
确认所有提供服务的 worker 和副本都使用新密钥后再恢复流量；也可以将流量原子切换到
已使用新密钥的一组副本。不要在同一个端点后同时使用新旧密钥的副本，否则一个副本
签发的游标可能被另一个副本拒绝。每个服务器只使用一个有效密钥，没有旧密钥宽限期。

用旧密钥签发的游标会收到 `INVALID_ARGUMENT`。客户端在轮换后遇到游标被拒绝时，
应丢弃该次读取已收集的页面，用原来的 URI 和预算重新发起不带 `cursor` 的读取。
不要重试旧游标，也不要将新一轮读取的页面拼接到旧页面上。

返回单个 JSON 文本块，包含 `uri`、`content`、`version`、`has_more`、`next_cursor`，
不重复返回 structuredContent。续读时传相同的 `uri`、`max_tokens` 和返回的 `cursor`。
直接拼接 JSON 解码后的 `content` 可还原完整可见文本，包括 CRLF 和超长行的片段。
结束时 `has_more=false`、`next_cursor=null`。

预算使用 OpenViking 的 token 估算器计算完整序列化 JSON，包含转义和元数据，
不包含 JSON-RPC 外层，也不等同于任意模型的 tokenizer。每页另外受 1 MiB UTF-8
JSON 上限约束；预算过小时明确报错，不返回无法前进的空页。版本是生成该页的同一份
可见字符串的内容指纹；文本变化返回 `FAILED_PRECONDITION`，需不带游标重新开始。
它检测内容变化，不提供历史存储版本。每页仍在原读取限制内读取并计算完整可见文件的
指纹，不承诺减少存储 I/O 或提供文件系统原子快照。文件删除、权限撤销沿用原错误。

分页模式不接受批量 `uris`、非默认 `offset`/`limit`、`raw=true`、媒体、Live Context、委托读取或
ACL bypass。游标绑定规范 URI、调用者范围和预算，更换这些参数需重新开始。

### 删除前确认

`rm` 调用后立即执行。Agent 应先向用户展示完整 URI 和删除范围，确认后再调用。只有用户明确同意删除整个目录及其内容时，才能传 `recursive=true`。用户取消时不要调用。若结果不明确，用 `list` 核对，不要自动重试。

`mv` 仅支持资源和记忆目录的子路径。把资源移入记忆目录时，已有的 Watch 订阅不会迁移。

### 升级后迁移 MCP 调用

升级开源服务端后，刷新客户端的工具列表。网关会为每个会话保存工具列表，并将服务端的工具清单缓存 5 分钟。使用网关时，请等缓存刷新后新建会话。

- 开源版用 `rm` 替代 `forget`，保留 `uri` 和 `recursive` 参数，并新增 `mv`。部分旧版或商业版仍提供 `forget`，请以 `tools/list` 为准。
- 旧网关配置的 `disabled_tools` 包含 `forget` 时，升级后同时禁用 `rm` 和 `mv`。新配置可分别禁用 `rm` 和 `mv`，其中 `rm` 也会禁用旧服务端的 `forget`。

另有 11 个工具已从开源版 `/mcp` 移除。

- `list_watches` 改用 `ov task watch ls`。
- `cancel_watch` 改用 `ov task watch rm <task-or-uri>`。传入任务 ID 或目标 URI 即可取消定时任务，已导入的资源会保留。
- `health` 改用 `ov health` 或 `GET /health`。
- `list_users` 和 `list_groups` 改用[账户 API](../api/08-admin.md)。查询用户时显式传入 `include_credentials=false` 以排除凭据。查询用户组需要 ROOT 或 ADMIN 权限。
- `rule_search` 改用 Python HTTP SDK 的 `client.rule_search(task_context=...)` 或 [`POST /api/v1/rules/search`](../api/26-rules.md)。请沿用当前用户已授权的连接。缺少授权时，应明确说明无法核查规则，不能用 `find` 或 `search` 代替。
- `get_acl` 改用 `ov acl get <uri>` 或 [`GET /api/v1/acl?uri={uri}`](../api/12-acl.md)。查看共享资源的完整 ACL 仍需该资源的 `manage` 权限，账号 ADMIN 默认拥有此权限。
- `set_acl` 改用 `ov acl set` 或 [`PUT /api/v1/acl`](../api/12-acl.md)。HTTP 请求体中的 `acl_mode` 和 `entries` 与 `uri` 同级。
- `privacy_tree` 改用 `ov privacy tree --references`。默认会列出所有分类，包括 `auto`。
- `privacy_resolve` 改用 `ov privacy resolve`。本地命令需要凭据时，优先用 `ov privacy run` 的 `--env` 参数注入，避免明文进入对话。
- `privacy_upsert` 改用 `ov privacy upsert` 的 `--field` 参数或 [`PATCH /api/v1/privacy-configs/{category}/{target_key}`](../api/10-privacy.md) 合并字段。响应可能包含明文凭据，请勿写入日志或对话。

未安装 CLI 时，支持封存的宿主可以继续使用原引用。查看引用或改存为具名凭据需要宿主调用 [Privacy HTTP 接口](../gateway/14-seal-secrets.md#new-tokens)，仅靠 MCP 无法管理凭据。

### 资源权限

`write` 和 `add_resource` 仍接受可选的 `acl` 参数。设置 ACL 时，调用者须对已有目标拥有 `manage` 权限，或对新目标从父目录继承该权限。
省略 `acl` 时，已有目标保留原权限，新目标继承父目录权限。

工具执行失败会标记 MCP `isError=true`，业务错误文本保留 `PERMISSION_DENIED` 等错误码；
支持结构化输出的工具还返回 `error.code/message/details`，同时保留原有 `result` 文本。
批量读取或搜索部分失败时保留成功结果，并在失败项中显示原因。

### 添加本地文件资源(单步上传)

`add_resource` 工具同时接受**远程 URL** 和**本地文件路径**。两者的处理路径不同:

- **远程 URL**(`http(s)://`、`git@`、`ssh://`、`git://`):一次调用即完成,server 直接拉取并入库。
- **本地文件路径**:返回**上传指令**(纯文本)。agent 把文件以 `multipart/form-data`(字段名 `file`)POST 到响应里给出的 `temp_upload` URL。该 URL 内嵌一次性 token(默认 10 分钟过期)作为鉴权凭证,无需 API Key。Server 随后自动提交导入并返回受理结果，后台处理可以继续进行；agent **无需**再次调用 `add_resource`。

在 `api_key` 鉴权模式下，token 保留发起 MCP 调用时的角色，API Key 和 OAuth 调用均适用。上传时会检查用户是否仍存在、是否正在删除，以及角色是否已降级；不满足条件时拒绝上传。角色后来被提升也不会扩大旧 token 的权限。trusted 模式的 token 仍按 USER 身份处理。

客户端只要能读取源文件并发出 multipart HTTP 请求，就能上传，无需预装 `ov` CLI。沙箱也需要提供这两项能力，仅传入无法读取的本地路径不能完成文件传输。token 上传复用认证版的 `temp_upload` 路由(API Key 优先,否则走一次性 `?token=`)及其 `TempUploadStore` 持久化,所以 `local` / `shared` 上传模式行为一致。注意:一次性 token 保存在进程内,因此多 worker 部署下 `add_resource` 调用与后续的上传 POST 必须落到同一个 worker(或以单 worker 运行),token 才能被解析。

#### 必须配置 `OPENVIKING_PUBLIC_BASE_URL` 的场景

`add_resource`、`add_skill` 返回的上传 URL 和 `download` 返回的下载 URL,server 端都按以下顺序解析:

1. 环境变量 `OPENVIKING_PUBLIC_BASE_URL`
2. `ov.conf` 中的 `server.public_base_url`
3. 请求头 `X-Forwarded-Host` / `X-Forwarded-Proto`(由反代链转发)
4. 请求头 `Host`(直连场景)
5. 监听地址兜底 `http://{host}:{port}`

只要 server 部署在反向代理(nginx / cloud LB / k8s ingress)后,**强烈建议显式配置 `OPENVIKING_PUBLIC_BASE_URL`**。后两层是兜底推断,在以下情况会失败:

- 反代/MCP proxy 不转发 `X-Forwarded-*` 头
- server 监听 `0.0.0.0`(fallback URL 含 `0.0.0.0`,agent 无法连接)
- 多层代理存在 host 重写

未配置该变量且 fallback 推断生效时,工具响应末尾会自动附带提示,告知用户在 server 端设置该环境变量。Docker Compose 部署示例:

```yaml
services:
  openviking:
    # 推荐优先使用 ghcr.io；如果访问有问题，可改用 openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest
    image: ghcr.io/volcengine/openviking:latest
    environment:
      OPENVIKING_PUBLIC_BASE_URL: "https://ov.your-domain.com"
```

### 下载原始文件

`read` 返回文本，小体积的图片和音频返回 MCP 原生内容，其余常见二进制文件（如 PDF、Office 文档、压缩包、视频）会被拦截并提示改用下载接口。要拿到任意文件的原始字节（例如 PDF、压缩包、视频或大图），用文件的 `uri` 调用 `download`。工具先确认文件存在且调用方有读权限，再返回一条 `curl -fL -o <本地路径> <url>` 命令。URL 指向 `GET /api/v1/content/download`，内嵌一次性 token（默认 10 分钟过期，与上传共用 `upload_signed_ttl_seconds`），无需 API Key。

token 绑定调用方身份和这一个文件，带 token 的请求会忽略 `uri` 查询参数。取文件时会再次校验权限，所以签发链接后撤销访问权限，下载同样会失败。角色处理与上传一致：在 `api_key` 模式下，用户已不存在、身份正在删除或角色已降级时，下载会被拒绝。下载失败或链接已用过时，重新调用 `download` 获取新链接。带 API Key 的请求仍走原有路径，`ov get` 不受影响。

下载 URL 与上文的上传 URL 使用同一套 base URL 解析规则。部署在反向代理后时，请配置 `OPENVIKING_PUBLIC_BASE_URL`，并确保代理把 `/api/v1/*` 转发到 server，而不只是 `/mcp`。

## 故障排除

### 连接被拒绝

**可能原因：** `openviking-server` 未运行，或运行在不同端口上。

**解决方案：** 验证服务器是否正在运行：

```bash
curl http://localhost:1933/health
# 预期返回：{"status": "ok"}
```

### 认证错误

**可能原因：** 客户端的 API Key 无效、已过期，或不适用于租户数据访问。

**解决方案：** 确认客户端使用目标 account 的有效 user/admin key；`api_key` 模式下，root key 只用于管理接口。参见[认证指南](04-authentication.md)。

## 参考

- [MCP 规范](https://modelcontextprotocol.io/)
- [OpenViking 配置](01-configuration.md)
- [OpenViking 部署](03-deployment.md)

客户端配置参考：[Claude Code MCP](https://code.claude.com/docs/en/mcp)、[OpenCode MCP servers](https://opencode.ai/docs/mcp-servers/)。
