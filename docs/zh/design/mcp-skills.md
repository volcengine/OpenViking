# OpenViking Skills over MCP 设计与实施计划

## 目标与边界

让支持 SEP-2640 的客户端在连接 OpenViking 后发现并按需读取技能，同时继续使用已有
`find`、`search`、`read`、`list` 工具管理上下文。OpenViking 管理数据与权限，客户端负责
技能激活、内容验证、执行授权和会话管理。兼容性面向通用 MCP 客户端；pi 是验证对象之一。
初版不修改客户端，不执行技能，不增加数据库或索引。

协议依据：`modelcontextprotocol/ext-skills` 的 Beta 规范，固定调研提交
`c040fe23ec084fbb540390f994a50c8c75e72f7b`，基础协议 `2026-07-28`。

## 现状与设计

现有 `/mcp` 使用 Python MCP SDK 1.x，提供工具但不能解析新扩展方法。初版在相同入口、
相同身份中间件后增加独立适配层：带新协议 metadata 的请求走适配层，其余请求仍由原 SDK
处理。不升级依赖，不将 `stateless_http=True` 误当作新协议支持。

适配层提供 `server/discover`、`skills/list`、`skills/get`、`resources/read`、
`resources/list`、`resources/templates/list`、`resources/directory/read`、`tools/list`、
`tools/call`。工具列表、参数校验、执行与错误结果继续交给现有 SDK 注册表；不复制工具实现。
不声明 sampling、elicitation、订阅、远程脚本执行等能力。新旧协议共用 `/mcp`。

基础使用指引放在 MCP `instructions`，由旧协议 `initialize` 和新协议 `server/discover`
共用；参数、适用场景和具体操作由现有工具描述负责。字段返回不保证宿主将全文注入模型。
`find`、`read`、`list` 的描述各自说明技能读取流程和 `viking://` 的远程语义，即使宿主忽略
server instructions，工具入口仍可用。无需先加载一个“教会使用服务器”的技能。
较长教程留在文档和已有 Agent Plugins 技能。
不新增提示词方法、使用指引资源或虚拟技能。

技能目录服务负责发布实际安装的技能，协议模块只处理 JSON-RPC 和 HTTP：

| 技能来源 | URI | 数据来源 |
| --- | --- | --- |
| 当前用户技能 | `viking://user/{user_id}/skills/{name}/SKILL.md` | 现有 FSService 与命名空间权限 |
| 账号共享技能 | `viking://agent/skills/{name}/SKILL.md` | 现有 FSService 与账号隔离 |

用户和共享技能同名时保留两个条目，由客户端按来源区分。目录可分页；cursor 绑定账号、用户、
请求类型和目标 URI，每次读取仍校验权限。未出现在列表中的有效技能也可按 URI 获取。
目录增删时分页不是事务快照，客户端应重新枚举；每个技能的清单在存储树锁内生成。

`find(context_type="skill")` 保持原来的语义召回和 `SKILL.md` URI，不另建检索引擎。
使用指引不占用技能目录，也不进入用户向量索引。
权限沿用现有命名空间策略：私有技能属于当前用户，共享技能属于当前账号。
当前细粒度 ACL 仅支持 `viking://resources`；本次不扩大它在技能命名空间中的适用范围。

## 跨客户端兼容策略与验收

通用最低路径为已有工具：`find(context_type="skill")` 返回定义 URI，`read` 读取工作流，
`list` 浏览同目录，再读取需要的引用文件。已知 URI 时可以直接读取。
这提供内容访问，不将普通工具读取宣称为宿主的原生技能注册或完整性验证。
Skills 扩展则由宿主协商新协议、读取清单并校验文件；只有这条路径声明标准扩展支持。
既有 `read` 行为保持不变，不能用于替代扩展原始字节接口的 digest 校验。

指引采用两层分发：简短 server instructions 提供全局入口，工具描述提供独立可理解的操作
说明。对于延迟工具发现，只要宿主最终暴露所需工具定义，就能获得对应指引；服务器不能
保证宿主会主动搜索工具、选择技能，或展示全部描述。不增加绑定品牌的自动加载 metadata。

以下为截至 2026-12-03 的验收矩阵；“产品文档支持”不等于本地联调已通过：

| 对象 | 接入与验收重点 | 当前证据 |
| --- | --- | --- |
| Claude Code / Claude 产品 | 新协议与扩展能力协商、技能枚举、授权、正文与附件加载；核对版本及账号/会话限制 | [Claude Code 官方文档](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers)列出 public beta、v2.1.331+；原生联调待完成 |
| VS Code Copilot | 核对所用 harness、技能开关、新会话和按服务器授权；再验清单及引用文件 | [官方技能文档](https://code.visualstudio.com/docs/agent-customization/agent-skills#use-skills-from-an-mcp-server)当前要求 Copilot harness 与 `chat.agentHost.mcpSkills.enabled`；原生联调待完成 |
| pi coding agent | 普通工具路径、新旧协议连接、远程技能注册分别验收 | 独立 HTTP 通信已验证；原生注册跟踪 [#12651](https://github.com/earendil-works/pi/issues/12651) |
| Cursor、Codex、OpenCode 等其他 MCP 宿主 | 先验普通工具发现和技能文件读取；只有确认当前版本声明扩展能力，才安排原生技能验收 | 本轮未确认其远程扩展能力，也未逐一完成产品联调 |
| 官方 SDK 客户端 | 独立实现验证传输、工具发现、文件读取；新 SDK 再验扩展清单与摘要 | Python SDK 1.27 的旧协议路径单独验证；不据此推定支持扩展 |
| stdio 代理、MCP 网关 | 鉴权、分页、`Mcp-*` 头和 `_meta`、自定义 URI 透传；不能只验证 tools/list | 现有代理的扩展透传尚未验收，先保留普通工具路径 |

客户端接入配置遵循各自产品格式；不把 pi 的 `protocol` 字段当作通用配置。
若客户端的自动协商最终选择旧协议，它仍可调用原工具，但不会因连接成功而自动获得新扩展。
官方扩展矩阵、实现清单与产品文档可能不同步；优先记录当前产品文档、精确版本和实测结果，
不把“未列出”解释为“不支持”。

原生客户端验收使用同一组合成技能：完整 frontmatter、相对路径文本引用、二进制附件、
分页、用户与共享技能同名、内容更新后重新校验。另验证关闭技能功能或不使用 instructions
时仍能通过普通工具读取定义与引用。通过条件分为“协议互通”“工具内容访问”和“宿主原生
激活”，分别记录；SDK 或 pi 的成功不能代替其他宿主的原生激活验收。

## 发布内容与一致性

- `Skill` 条目包含完整 YAML frontmatter 和逐文件 `{uri,digest,size}` 清单。
- 发布存储原始字节，不执行 Live Context，不隐式还原隐私占位符。正文和附件的 digest
  与 `resources/read` 返回的 UTF-8 字节或 base64 解码字节一致。需要秘密时显式使用现有
  凭证解析能力。普通 `read` 工具的既有行为保持不变。
- 排除每层 `.abstract.md`、`.overview.md` 和内部 `.source.json`；它们不属于发布视图，
  在技能资源接口也不可读取。嵌套 `SKILL.md` 先作为附件，不自动发布为独立技能。
- 从实际正文解析 frontmatter，不使用 L0 摘要或丢失未知字段的结构化摘要。
- 不兼容的技能不在列表中发布，按 URI 获取返回明确错误；不自动改名或重写正文。
- 每个发布包最多 512 个文件、16 MiB；有界读取，超限不返回截断清单。遍历节点也有上限，
  对大量空目录等情况明确报错。
- 每个请求重查访问权限；无跨用户发布缓存。协议响应使用 `cacheScope: private` 和
  `Cache-Control: private, no-store`，TTL 为 0。

## 初版实施步骤与验收

1. 写入设计与中英文接口说明。
2. 提取 REST 和 MCP 共用的技能快照锁；为原始字节读取补齐已有底层的大小限制参数。
3. 实现技能发布目录，复用 FSService 的 list/stat/read_file_bytes 和 REST 的技能遍历。
   在统一 server instructions 和现有工具描述中提供可独立理解的使用指引。
4. 增加新协议适配层，复用 SDK 工具 handler，保留旧握手路径。
5. 从真实 `/mcp` 入口验证发现、清单、正文、附件、目录、检索/读取工具，以及错误处理。
6. 验证身份隔离、读取权限变化、路径越界、分页、更新后的哈希、隐私占位符和旧客户端握手。
7. 验证独立 SDK 的旧协议工具路径，不以 pi 作为唯一客户端证据。
8. 执行相关回归、Ruff 和类型检查；按上表分别记录实际完成情况和未运行的检查。

## 后续范围

- 按兼容矩阵优先联调 Claude Code、VS Code 的原生激活，再跟进 pi #12651；
  补充官方新版 SDK 和 MCP conformance 验证，逐项记录客户端版本、功能开关与结果。
- SDK 正式支持相同协议后评估移除薄适配层，领域目录服务继续复用。
- 评估安装时保留任意 frontmatter 字段，不把安装格式改造混入本次发布接口。
- 根据测量结果优化清单生成，缓存必须绑定权限身份和实际发布字节版本。

## 初版验证结果

已实现目录服务、协议适配、共用快照与遍历、统一 server instructions，以及中英文接入说明。

- `tests/unit/test_mcp_skills.py`：17 项通过，覆盖空目录、元数据、文本/二进制附件、目录及
  技能目录分页、跨用户/账号隔离、读取权限变化、路径校验、512 文件与 16 MiB 边界、
  旧握手和认证前置检查。
- `test_mcp_tool_error_results.py`、`test_skill_search_contract.py`、
  `test_find_skills_entrypoint.py`：12 项相关回归通过。
- 使用本地 pi 提交 `21c0fea6` 的 `pi-mcp`，对临时 localhost HTTP 服务实际完成新协议发现、
  技能枚举、正文/附件校验、目录/资源读取、工具调用，以及旧协议自动连接与调用。
  这验证独立客户端的协议通信，不代表 pi 已支持原生远程技能激活。
- 官方 Python MCP SDK 1.27 `ClientSession` 对同一临时 HTTP 服务完成旧协议握手、
  tools/list、SKILL.md 读取、目录浏览和引用文件读取，流程不使用 server instructions。
  同一路径已纳入现有旧协议回归用例，通过实际 ASGI 入口运行；未使用真实模型验证自动选技能。
- Ruff、格式检查、字节码编译和三个新增模块的 mypy 检查通过。将三个原模块一并检查时
  有 58 处错误；使用 HEAD 文件作 shadow-file 对照，错误消息集合无新增。
- 基于上游的分支通过文档一致性检查：158 个英文页面、158 个中文页面、804 个严格 JSON
  代码块与 3,238 个本地链接。

本机为 Termux CPython 3.13，验证使用磁盘测试后端，并临时隔离未使用的 OTLP gRPC 导出器
和现有本地代码解析器替身。目录和协议适配执行实际代码；存储后端为测试替身，权限变化用例
在现有文件访问检查边界注入拒绝结果，验证后续请求不会绕过检查。
原生 RAGFS、真实模型检索、隐私匹配器和官方 conformance 全套尚未覆盖；生产依赖环境与
正式客户端原生激活联调仍属于后续验收，具体缺口见跨客户端验收矩阵。
