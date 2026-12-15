---
description: 在 Studio 中全面管理 OpenViking 网关：权限解锁、上游与路由故障转移、上下文配置、网关密钥、概览指标与请求日志。
---

# 在 Studio 中管理 OpenViking 网关

用你的 OpenViking API Key 打开 Studio（本地 dev 模式免密钥），在侧边栏选择 **OpenViking 网关**；独立部署的网关在自身的 `/studio/` 下提供仅含网关与连接页面的 Studio。同一 OpenViking 账号内，**上游**和**上下文配置**由账号共享，**密钥**和**请求日志**归属各自用户（账号管理员和 `root` 可查看整个账号）。

> **注意**：配置 `management_api: false` 后，网关管理能力关闭，独立网关不再提供 Studio，嵌入部署的 Studio 网关页因 `/gateway/admin/access` 返回 `404` 而无法管理。

## Studio 标签页、权限与生效时机 {#studio-overview}

| 标签页 | 用途 | 可见范围 |
| --- | --- | --- |
| **概览** | 请求量、缓存命中率、估算费用、OpenViking 状态、降级请求；首个请求前展示**快速开始**清单。 | 本人（管理员/root：整账号） |
| **上游** | 添加、编辑、排序、测试和导入模型服务端点。 | 账号内共享 |
| **上下文配置** | 配置召回、保存、长对话压缩、OpenViking 工具、客户端覆盖与密钥封存。 | 账号内共享 |
| **密钥** | 签发和吊销网关密钥；管理员/root 可删除指定用户的网关数据。 | 本人（管理员/root：整账号） |
| **请求日志** | 最近 1,000 条请求记录，含记忆、Token、保存状态、异常详情与重新同步。 | 本人（管理员/root：整账号） |
| **接入** | 网关地址与各客户端可直接复制的配置片段。 | 所有人相同 |

### 编辑权限与管理密钥解锁 {#who-can-change-what}

能否编辑**上游**和**上下文配置**取决于部署是否设置了[网关管理密钥](operations.md#gateway-management-key)（`ovgm_…`）：

| Studio 操作 | 未设管理密钥 | 已设管理密钥 |
| --- | --- | --- |
| 查看上游/配置并在签发密钥时选用 | 账号内所有登录用户 | 所有登录用户（隐藏密钥和请求头） |
| 添加、修改、删除、测试上游/配置 | 账号内所有登录用户 | 必须先解锁（含管理员与 `root`） |
| 导入 OpenViking VLM 配置（仅嵌入） | 仅 `root`（及本地 dev 模式） | 必须先解锁 |
| 签发网关密钥 | 普通用户仅可为自己签发；账号管理员可为本账号用户签发；`root` 需先切换账号后签发 | 同左（管理密钥不额外赋予签发权限） |

标签页只读时，点击**输入网关管理密钥**，粘贴 `ovgm_…` 密钥后点**解锁**。解锁状态仅保留在当前浏览器标签页，点击**锁定**、关闭标签页或服务端更换密钥后恢复只读。完整权限矩阵见[网关管理 API](../../reference/api/gateway.md)。

### 快速开始清单与快速模式 {#get-started-checklist}

首个请求到达前，**概览**页展示四步**快速开始**清单（**添加上游**、**创建上下文配置**、**签发网关密钥**、**接入客户端**）与一键**快速模式**卡片（**一键生成密钥**）。快速模式会复用可用上游（已启用、由网关保管且已保存 API Key、至少列出一个模型/别名、非被拦截的 Coding Plan 上游）或自动导入 OpenViking VLM 配置，复用或创建“默认”配置并签发密钥。

### 修改何时生效 {#when-changes-take-effect}

上游与上下文配置保存后对所有引用它们的密钥生效，无需重新签发密钥：

| 修改内容 | 生效时机 |
| --- | --- |
| 除列表顺序外的上游设置（API Key、模型、上下文窗口、**启用**、**允许 OpenViking 工具**） | 立即生效，含进行中的对话。 |
| 上游列表顺序 | 仅新对话生效；进行中的对话只要原上游可用就保持固定。 |
| 上下文配置（**封存密钥**两个开关除外，后者立即生效） | 仅新对话生效，以防破坏提示词缓存。 |
| 网关密钥 | 不可编辑——需签发新密钥并吊销旧密钥。 |

## 上游 {#upstreams}

上游是网关转发请求的模型端点，每个上游只使用一种 API（**Anthropic Messages**、**Chat Completions** 或 **Responses**）。网关不做协议转换，客户端用到几种 API 就需建几个上游。

### 添加与配置上游 {#add-an-upstream}

在**上游 → 添加上游**依次填写**接口**、**凭据**、**模型**、**价格**与**路由**：

| 预设服务商 | 支持协议 | 默认 Base URL | 差异化行为 |
| --- | --- | --- | --- |
| **通用** | 三种 | 手动填写 | 支持配置**密钥发送方式**（`Authorization: Bearer`、`api-key`、`x-api-key`）。 |
| **Anthropic** | Anthropic Messages | `https://api.anthropic.com` | 同时发送 `x-api-key` 与 `Authorization: Bearer`。 |
| **OpenAI** | Chat Completions、Responses | `https://api.openai.com/v1` | 标准 Bearer 鉴权。 |
| **DeepSeek** | 三种 | `https://api.deepseek.com`（Anthropic 为 `…/anthropic`） | 默认开启**补全推理内容回传**，使思考模式与工具兼容。 |
| **火山方舟** / **BytePlus 方舟** | 三种 | `https://ark.cn-beijing.volces.com/api/v3` / `https://ark.ap-southeast.bytepluses.com/api/v3`（Anthropic 为 `…/api/compatible`） | 按对话发送固定 `prompt_cache_key`；若对话内变更模型/思考/采样/系统提示词/工具则标为**缓存参数有变化**。 |

**Base URL 拼接规则**：
- **Chat Completions** 拼接 `/chat/completions`，**Responses** 拼接 `/responses`（纯域名**不会**自动补 `/v1`，OpenAI 须写 `…/v1`）。
- **Anthropic Messages** 拼接 `/v1/messages`，以 `/v1` 结尾的地址保存会被拒绝。
- 末尾斜杠自动去除；查询参数（如 `?api-version=…`）予以保留并在同名冲突时优先。
- 常见非预设地址：Azure OpenAI v1（`https://RES.openai.azure.com/openai/v1`）、Microsoft Foundry Claude（`https://RES.services.ai.azure.com/anthropic`）、Gemini OpenAI 兼容（`https://generativelanguage.googleapis.com/v1beta/openai`）、智谱（`https://open.bigmodel.cn/api/paas/v4` Chat / `…/api/v1` Responses）、方舟 Coding Plan（`…/api/coding/v3` 或 `…/api/coding`）。
- **完整请求地址**：当 Base URL 已是完整接口 URL（如传统 Azure OpenAI `…/deployments/DEPLOYMENT/chat/completions?api-version=…` 配 `api-key` 头）时关闭**拼接协议接口路径**；此类上游不参与模型列表及其他非本协议路径路由。

**凭据与 Coding Plan 密钥**：
- **由网关保管 API Key**（默认）只写不读（编辑时留空保持原值）；**每个客户端自带 API Key** 要求每请求带 `X-OpenViking-Upstream-Key`。
- 若服务商要求密钥放进 URL，在 Base URL 中写 `{api_key}`（如 `?key={api_key}`），切勿明文写入 Base URL（所有可查看上游的用户都能看到 Base URL）。
- **额外请求头**只写不读并覆盖客户端同名头（禁止 `Host`、`Content-Length`、`Transfer-Encoding`、`Connection`）。**修改 Base URL 会清除已存的 API Key 和请求头取值。**
- 订阅套餐密钥须勾选**这是 Coding Plan 或订阅密钥**；勾选后请求默认返回 `403 coding_plan_disabled`，确认条款允许后同时勾选**允许通过网关使用这个套餐**方可放行。Claude 订阅令牌（`sk-ant-oat…`）始终被拒绝。

### 模型、别名与费用估算 {#models-and-prices}

- **模型**：留空表示接受任意模型名（不出现在 `/gateway/v1/models`）。对已保存、存有密钥且开启路径拼接的上游，可点**拉取模型**从服务商合并模型 ID（单页、最大 1 MiB，需点保存生效）。
- **模型别名**：将客户端模型名（如 Claude Code 模型名）映射到上游实际模型 ID。
- **上下文窗口**：按别名映射后的上游模型名填写 Token 窗口（≥ 1,024），见[设置模型的上下文窗口](connect-clients.md#context-window)。
- **价格**（可选，每百万 Token）：输入/输出价必填，缓存读写价可选（默认同输入价）；**币种**为最多 16 字符的自由标签（不做汇率换算）。查找顺序：`upstream_calls[].model` → 别名目标 → 客户端原模型名。读取时动态计算 `api_key` 鉴权的主调用、工具调用后的续写请求与压缩摘要费用（`未缓存输入 = 总输入 - 缓存读取 - 缓存写入`，自动归一化 Anthropic 与 OpenAI 缓存口径）。CLIProxyAPI 等订阅中转上游应留空价格。保存 `prices`、`currency` 或 `failover` 前须先升级所有网关副本。

### 路由、故障转移与 X-OpenViking-Upstream-URL {#routing}

拖动行首手柄（或点**上移**/**下移**）调整路由顺序（API 中对应 `priority`，越大越优先，相同时按上游 ID 排序）。新对话选用列表中首个绑定、已启用、匹配协议与模型的上游；模型列表为空的已启用上游会承接其下方同协议上游的所有模型请求。

**路由开关**：
- **启用**（默认开）：停用后进行中的对话切换至下一个候选上游（标为**上游已切换**，触发一次缓存未命中并丢弃旧 Claude 思考块）。
- **允许 OpenViking 工具**（默认开）：关闭后立即生效，含进行中的对话。
- **补全推理内容回传**（DeepSeek/方舟默认开）：记录并逐字节补回 `reasoning_content`/thinking 块/reasoning 项。
- **最小可缓存长度**（仅方舟/BytePlus 方舟，默认 1,024 Token）：仅影响日志中的缓存资格判定。
- **失败时改用下一个上游（`failover`）**（默认关）：在**向客户端发送任何响应字节前**遇到以下故障时自动转移至下一个存有密钥的合格上游：
  - 连接失败或收到响应前断连（`upstream_unreachable` / `upstream_disconnected`）；
  - HTTP `402`、`429` 或 `5xx`；
  - 错误码为 `AccountOverdueError`、`OperationDenied.ServiceOverdue` 或 `InvalidSubscription` 的 HTTP `403`。
  - **绝不**在 `upstream_timeout`、其他 `4xx`、流式已开始、工具循环后续调用、客户端自带密钥或被拦截上游、`/v1/responses/{id}` 上转移。对话仍固定在原上游，下一轮仍优先尝试原上游（转移轮次标为**已转移**/**上游已切换**）。启用 `failover` 前须先升级所有副本。

**按请求指定上游（`X-OpenViking-Upstream-URL`）**：传入已绑定上游的精确 **Base URL**（忽略末尾 `/`），将路由限定在匹配该 Base URL 的上游集合（直接用 OpenViking 密钥且无已存上游时匹配 `default_upstreams`）。未配置或未绑定的地址返回 `403 upstream_url_not_allowed`；对话中途切换 URL 会标为**上游已切换**。

**拦截状态上游**：标为**缺少 API Key**（`401`）或**请求被拒绝**（`403` Coding Plan）的上游仍参与路由并直接拒绝请求（不触发故障转移），请修复或停用。

### 测试、从 OpenViking 导入与自定义上游 {#import-and-custom-upstreams}

- **测试与删除**：**测试**使用已保存配置依次验证连通性（**连接可用**）并发起小额计费生成请求（**模型可用**；无写权限或无已存密钥时不显示）。被密钥绑定的上游无法删除，需先停用或吊销密钥。
- **从 OpenViking 导入**（仅嵌入部署）：将 `ov.conf` 中的 VLM 凭据导入为上游（路径含 `coding`/`plan` 的标为 Coding Plan 待确认；Azure OpenAI 导入为完整请求地址）。重复导入会刷新地址/凭据/协议/请求头，并保留名称、启用状态、顺序、模型、别名、上下文窗口、套餐放行和故障转移设置。
- **部署默认上游（`default_upstreams`）**：账号无已存上游时供直接使用 OpenViking API Key 的客户端路由（不在 Studio 显示；保持对象 ID 稳定；密钥用 `"api_key": "$VAR"` 从环境变量注入）。
- **自定义上游**：可将 LiteLLM、new-api（计费/配额/负载均衡）或 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)（Codex ChatGPT 订阅）添加为*通用*上游。

## 上下文配置 {#context-profiles}

上下文配置包含四个核心分区（**召回记忆**、**保存对话**、**长对话**、**OpenViking 工具**），以及**允许客户端覆盖设置**与**封存密钥**。直接使用 OpenViking API Key 的客户端沿用账号中 ID 为 `default` 的配置（无则用部署 `default_profile`）。在**上下文配置**页可使用**使用推荐设置创建**、**复制一份**和**恢复推荐设置**；被密钥引用的配置无法删除。

### 召回记忆与召回摘要 {#recall-memory}

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| **会话开头提供用户画像 / soul.md** | 均开启 | 新对话注入 `profile.md` 和 `soul.md`（soul 全文注入，不占预算）。 |
| **开头内容预算** | `4,000` Token | 限制画像与记忆/技能目录总量（技能 ≤ 25%；`0` 省略画像与目录）。 |
| **显示召回摘要** | 关闭 | 在回复开头插入模型不可见的摘要行（回放前剥离且不保存）。 |
| **检索范围** | 记忆、资源、技能 | 召回时检索的内容来源。 |
| **单条消息预算 / 单个上下文窗口预算** | `1,600` / `30,000` Token | 记忆注入上限（窗口预算设为 `0` 即关闭召回；单条最小 `64`）。每次压缩后重置窗口预算。 |
| **相关度阈值 / 超时时间** | `0.35` / `2 秒` | 最低得分（`0`–`1`）与单次检索最大等待时间。 |
| **高级设置**：**检索文本长度** / **Peer 范围** / **按分类限量** | `8,000` 字符 / 所有 Peer，当前优先 / 关闭 | 截断检索文本（< 3 字符跳过）、Peer 隔离（`all` 或 `actor`），以及六类条数上限（事件、实体、偏好、经验、资源、技能）。 |

开启**显示召回摘要**后的回复开头示例：

```text
> OpenViking context: soul, user profile, memory index, skill list, earlier sessions
> OpenViking recall: 4 items (3 memories, 1 resource) — booking_duplicate_handling, user_lang_pref, +2 more
```

### 保存对话与提交模式 {#save-conversations}

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| **空闲提交时间** | `1,800` 秒 | 最后一轮结束后静默满该时长，提交剩余全部消息。 |
| **提交阈值** | `100,000` Token | 轮末未提交内容达到该值时立即提交。 |
| **保留最近消息** | `10` 条 | 按**提交阈值**提交时保留在会话中的最近消息条数（空闲提交归档全部消息）。 |

- **默认（网关托管提交）**：兼容所有 OpenViking Server。空闲提交到期时间与密钥记录 ID 持久化在网关存储中，任意副本每分钟定时扫描处理（重启不丢；瞬时失败每分钟重试，遇到 HTTP 401/403/404 或密钥已吊销/过期则放弃）。
- **交由 OpenViking 自动提交（`openviking_auto_commit: true`）**：将三项设置写入会话 `auto_commit_policy`。空闲提交要求服务端开启 `memory.session_auto_commit.enabled: true`（0.4.x 为 `idle_enabled`），最低 300 秒；使用 `idle_backend: local` 时最多滞后一个 `check_interval_seconds`（默认 600 秒）。刚开启该设置时，先前已在等待的空闲提交仍由网关执行（这些会话需再保存一轮后才由 OpenViking 自动提交），但**仅在对应密钥记录仍存有密钥时执行**：该模式下直接使用的 OpenViking API Key 记录不存密钥，原有记录会在下次续期时去掉密钥，记录无密钥的提交不再执行。
- **记忆类型策略**：OpenViking 0.5.0+ 默认继承用户记忆策略（网关提交传 `enable_working_memory=false`）。如需按配置指定提取类型，可通过管理 API 或 `X-OpenViking-Context` 设置 `capture_memory_types`（如 `["preferences","events"]`，`[]` 表示只保存不提取），Studio 保存时保留原值。

**长对话**与 **OpenViking 工具**分区详解见[内置 OpenViking 工具](connect-clients.md#openviking-tools)与[长对话与压缩](connect-clients.md#long-conversations)。

### 客户端覆盖设置与密钥封存 {#client-overrides}

- **允许客户端覆盖设置**（`client_overrides`，默认开）：允许客户端在对话首个请求通过 `X-OpenViking-Context: {"recall":false,"max_tokens":800}` 按[网关配置参考](../../reference/config/gateway.md)的 API 字段名覆盖设置。禁止修改 `name`、`client_overrides`、`seal_secrets`、`enroll_tool_secrets`，工具权限只能收窄，且上限类字段（`tool_max_rounds`、`tool_timeout_seconds`、`tool_result_bytes`、`tool_total_seconds`、`tool_total_tokens`、`recall_timeout`）只能下调（更高值或 `null` 维持配置原上限）。关闭该开关后，携带该请求头会返回 `403 context_override_not_allowed`，字段非法或越界返回 `400 context_override_invalid`。需要锁定的配置请关闭该开关。
- **封存密钥**（`seal_secrets`）与**同时登记工具输出中的密钥**（`enroll_tool_secrets`）：默认关闭，即时生效且采用异常拦截（Fail-Closed）策略，详见[密钥封存](overview.md#seal-secrets)。

## 网关密钥 {#gateway-keys}

### 签发、限制与吊销密钥 {#issue-a-key}

1. 在**密钥**页点**签发密钥**。
2. 填写便于辨认的**名称**（如 `Alice · Claude Code`），选择**给谁用**、一份**上下文配置**和至少一个**上游**，按需填写**允许的模型**（客户端发送的模型名或别名；限定模型后每个请求必须声明模型且不能压缩请求体）。
3. 点**签发密钥**并立即复制完整 `ovgw_…` 密钥——仅展示这一次（网关只存哈希与前缀）。

密钥管理要点：
- **签发范围**：普通用户仅给自己签发；账号管理员可给本账号任意用户签发；`root` 须先在侧边栏切换账号（root 密钥本身不可绑定，本地 dev `default/default` 除外）。服务端开启密钥哈希（`encryption.api_key_hashing.enabled`）时，需手动粘贴目标用户的 API Key。
- **默认 Peer**：通过[网关管理 API](../../reference/api/gateway.md) 签发时可传 `default_peer_id`（Studio 暂未展示该字段）。
- **每人一把密钥**：共用密钥即共享绑定用户的记忆。
- **不可编辑与对话归属用户**：更改配置/上游/模型须签发新密钥并吊销旧密钥；同一用户的新密钥带相同会话 ID 可无缝续接原对话。
- **吊销与 OpenViking 密钥轮换**：吊销后立即失效并取消待执行的网关空闲提交，但历史状态和日志保留至删除或过期。用户的 OpenViking API Key 重新生成或用户被删除后，网关会在后续请求约 30 秒内检测到变更并自动删除绑定的网关密钥（OpenViking 暂时不可达不会删密钥）。

### 直接使用 OpenViking API Key {#openviking-keys}

部署开启 `openviking_keys: true`（默认关）后，客户端可直接传入非 `ovgw_` 开头的用户/管理员 OpenViking API Key（不接受 root 密钥），默认绑定账号 `default` 配置、全部已启用上游与全部模型；其密钥记录按 `session_ttl_seconds` 在使用期间自动续期，过期后于下次请求重新验证（开启 `openviking_auto_commit: true` 时记录不存密钥；吊销需在 OpenViking 中重新生成密钥）。

开启 `tenancy: key`（需同时配置 `management_api: false`、`default_upstreams` 与 `default_profile`）后，每把 OpenViking 密钥独占一个隔离分区（`"k_" + sha256("openviking\0" + key)`），轮换密钥即开启新分区。

### 删除用户的网关数据 {#delete-user-data}

账号管理员或 `root` 可在**密钥**页打开该用户任意密钥的 **…** 菜单 → **删除该用户的网关数据…**，一键吊销其所有网关密钥并删除网关侧对话状态与请求日志；已存入 OpenViking 的记忆和会话不受影响。

## 概览与请求日志 {#overview-and-requests}

**概览**与**请求日志**均读取存储中的元数据记录（默认保留 30 天）。配置 `request_log_sink: "stdout"` 后新记录仅输出到 stdout，不会出现在 Studio，详见[观测与日志轮转](operations.md#monitoring)。

### 概览卡片、估算费用与缓存告警 {#overview-tab}

**概览**汇总最近最多 `request_log_limit` 条记录（默认 10,000 条）：
- **请求数**与**召回的记忆条数**（条数及平均检索耗时）。
- **首次调用缓存命中率**（核心健康指标，应接近直连服务商水平）与**轮内缓存命中率**。
- **OpenViking**（**已连接**/**异常**/**启动中**、版本号与最近轮次保存失败的对话数）与**降级请求**（点**在请求日志中查看**直达异常筛选）。
- **估算费用**（上游配置价格后显示）：按币种与模型汇总（已加载样本覆盖本地零点时标为**今天**，否则为**最近 N 条请求**），以及**已上报用量**覆盖率（2xx 且 API Key 鉴权的主调用比例）。
- **长对话缓存告警**：某对话连续 3 次请求输入均 ≥ 32,000 Token、间隔 < 5 分钟且缓存命中为 `0` 时告警（压缩、切换上游/模型或工具开关变化会重置连续计数）。

### 请求日志、筛选与请求类型 {#requests-tab}

**请求日志**展示最近 1,000 条记录（首页每 30 秒自动刷新），涵盖密钥确认后的所有模型请求及网关自身拒绝。支持按**全部**、**新消息**、**工具步骤**、**异常**（降级、保存失败、HTTP ≥ 400、封存错误）或**请求类型**筛选，并按模型、对话 ID（浏览器本地哈希，需 HTTPS 或 localhost）、请求 ID、密钥名称/前缀或上游名搜索。

**记忆**列符号：`+3`（召回 3 条 + 耗时）、`↺ 4`（原样回填 4 条历史消息的记忆）或**召回失败**。展开单行可查看对话 ID、上游与故障转移链、Token 明细、估算费用、召回结果、上下文窗口与压缩、保存会话、OpenViking 工具与跳过原因、密钥封存计数，以及 `X-OpenViking-Context` 覆盖的字段名。

| 请求类型 | 召回与回放 | 是否保存 |
| --- | --- | --- |
| **新消息** | 检索一次 + 原样回填之前记忆 | 轮末回复结束后保存 |
| **工具步骤** | 原样回填之前记忆 | 结束整轮时一并保存 |
| **辅助请求** | 原样回填之前记忆（标题/摘要/压缩/自定义客户端规则） | 否（Claude Code/Codex 轮中压缩前的历史除外） |
| **子 Agent** | 原样回填之前记忆 | 否 |
| **Token 计数** | 原样回填之前记忆（`/gateway/v1/messages/count_tokens`） | 否 |
| **直接转发** | 无（非模型路径、有状态 Responses、压缩或无法解析请求体） | 否 |

### 保存状态与重新同步对话 {#saving-status}

**保存**列显示**正常**（`active`）、**已关闭**（`disabled`）或**保存失败**（`failed`，每轮尝试一次、超时 30 秒，历史不变时由下一轮补齐）。悬停或展开可见原因码：`openviking_http_401`、`openviking_unavailable`、`openviking_timeout`、`openviking_circuit_open`、`openviking_http_<status>`/`openviking_<CODE>`、`save_timeout`、`save_failed` 或 `manual_reset`。

若需在排障后将整段对话完整重新写入一个新的 OpenViking 会话，在**请求日志**展开一条使用未吊销密钥的记录 → **重新同步对话…** → **重新同步**。该对话下一轮结束时网关会将完整历史写入新会话（旧会话内容保留，部分记忆可能提取两次）。

## 下一步 {#next-steps}

- [部署运维与排障](operations.md)：部署、扩缩容、日志观测与 Studio 告警/错误排查。
- [接入客户端与内置工具](connect-clients.md)：配置各客户端、OpenViking 工具与长对话压缩。
- [网关配置参考](../../reference/config/gateway.md) 与 [网关管理 API](../../reference/api/gateway.md)。
