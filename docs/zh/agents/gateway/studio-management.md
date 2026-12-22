---
description: 在 Studio 中管理 OpenViking 网关：权限解锁、上游与路由故障转移、上下文配置、网关密钥、概览指标与请求日志。
---

# 在 Studio 中管理 OpenViking 网关

用 OpenViking API Key 登录 Studio（本地 dev 免密钥）→ 侧边栏 **OpenViking 网关**（独立网关访问自身 `/studio/`）。同一账号内，**上游**与**上下文配置**共享，**密钥**与**请求日志**归属各自用户（管理员/`root` 可看整账号）。

> 设为 `management_api: false` 后将关闭 Studio 管理能力。

## Studio 标签页、权限与生效时机 {#studio-overview}

| 标签页 | 作用 | 可见范围 |
| --- | --- | --- |
| **概览** | 请求量、首次缓存命中率、估算费用、OpenViking 状态与降级统计 | 本人（管理员/`root`：整账号） |
| **上游** | 添加、排序、测试与导入模型端点 | 账号共享 |
| **上下文配置** | 召回、保存、压缩、OpenViking 工具、覆盖与封存策略 | 账号共享 |
| **密钥** | 签发/吊销网关密钥，清理单用户网关数据 | 本人（管理员/`root`：整账号） |
| **请求日志** | 最近 1,000 条请求明细、错误与重新同步 | 本人（管理员/`root`：整账号） |
| **接入** | 网关地址与各客户端复制即用配置 | 通用 |

### 编辑权限与管理密钥解锁 {#who-can-change-what}

- **未设管理密钥**：账号内登录用户均可编辑上游与配置；普通用户给自己签发密钥，管理员可给本账号成员签发。
- **已设管理密钥（`ovgm_…`）**：查看无需解锁，**所有修改（含管理员与 `root`）须先点「输入网关管理密钥」解锁**（仅在当前浏览器标签页有效；不赋予额外签发密钥权限）。

### 快速开始清单与快速模式 {#get-started-checklist}

首个请求前，**概览**页提供四步向导与一键**快速模式**（复用可用上游或导入 VLM 配置 → 建默认配置 → 签发密钥）。

### 修改何时生效 {#when-changes-take-effect}

| 修改项 | 生效时机 |
| --- | --- |
| 上游参数（密钥、模型、窗口、启用、允许工具）与**封存密钥**开关 | 立即生效（含进行中对话） |
| 上游排序、其他上下文配置项 | 仅新对话生效（保护提示词缓存） |
| 网关密钥 | 不可修改——重签新密钥并吊销旧密钥 |

## 上游 {#upstreams}

单上游固定一种协议（Anthropic Messages / Chat Completions / Responses / Gemini Interactions），客户端用到几种协议就建几个上游。

### 添加与配置上游 {#add-an-upstream}

| 预设 | 默认 Base URL | 特殊行为 |
| --- | --- | --- |
| **通用** | 手填（Gemini Interactions 为 `https://generativelanguage.googleapis.com`） | 可选鉴权头（Bearer / `api-key` / `x-api-key` / `x-goog-api-key`），Gemini Interactions 默认用 `x-goog-api-key` |
| **Anthropic** | `https://api.anthropic.com` | 同时发 `x-api-key` 与 Bearer |
| **OpenAI** | `https://api.openai.com/v1` | 标准 Bearer |
| **DeepSeek** | `https://api.deepseek.com`（Anthropic `…/anthropic`） | 默认开**补全推理内容回传** |
| **火山 / BytePlus 方舟** | `…/api/v3`（Anthropic `…/api/compatible`） | 按对话发固定 `prompt_cache_key` |

关键规则：
- **路径拼接**：Chat 拼 `/chat/completions`、Responses 拼 `/responses`（不自动补 `/v1`）、Anthropic 拼 `/v1/messages`（拒绝以 `/v1` 结尾）、Gemini Interactions 按客户端所用版本拼 `/v1/interactions` 或 `/v1beta/interactions`（拒绝以 `/v1` 或 `/v1beta` 结尾）。已是完整地址（如旧 Azure 部署 URL）则关闭**拼接协议接口路径**。
- **凭据与安全**：API Key 与额外请求头只写不读；**改 Base URL 会清空已存密钥与请求头**。需放进 URL 的密钥写 `{api_key}` 占位符，切勿明文写入 URL。
- **Coding Plan / 订阅密钥**：须勾选标识并手动勾选**允许通过网关使用这个套餐**（否则返 `403 coding_plan_disabled`）；始终拒绝 Claude 订阅令牌（`sk-ant-oat…`）。

### 模型、别名与费用估算 {#models-and-prices}

- **模型 / 别名 / 窗口**：模型留空匹配任意模型（可点**拉取模型**）；别名把客户端模型名映射到上游 ID；窗口按映射后模型名填写（见[上下文窗口](connect-clients.md#context-window)）。
- **价格（可选，每百万 Token）**：填输入/输出价与可选缓存价（订阅中转留空）；读取时动态统计 `api_key` 主调用、工具续写与压缩摘要费用。

### 路由、故障转移与 X-OpenViking-Upstream-URL {#routing}

- **排序**：按列表从上到下（API `priority` 越大越优先）匹配首个已启用、已绑定、协议与模型一致的上游（空模型列表会承接其下方同协议全部模型）。
- **故障转移（`failover`，默认关）**：仅在**发往客户端任何字节之前**，遇连接失败/断连、`402`/`429`/`5xx` 或欠费类 `403` 时切往下一个存有密钥的上游（**绝不**在超时、其他 `4xx`、流式已开始、工具续写或[接续已存储的回复](connect-clients.md#responses-history)时转移；下轮仍优先原上游）。
- **按请求指定**：传 `X-OpenViking-Upstream-URL` 精确匹配已绑定上游 Base URL（未绑定返 `403 upstream_url_not_allowed`）。停用或缺失密钥的上游会报错拦截，请修复或关闭。

### 测试、从 OpenViking 导入与自定义上游 {#import-and-custom-upstreams}

- **测试与删除**：**测试**依次验连通与小额生成；被密钥绑定的上游不可删除。
- **从 OpenViking 导入**（仅嵌入）：同步 `ov.conf` 的 VLM 凭据，重复导入保留已有名称、顺序、模型与故障转移设置。
- **默认与自定义上游**：无已存上游时可用配置 `default_upstreams`（密钥写 `"$VAR"`）；LiteLLM、new-api、CLIProxyAPI 添加为*通用*上游。

## 上下文配置 {#context-profiles}

直接用 OpenViking API Key 时沿用账号 `default` 配置；被密钥引用的配置不可删除。**工具**与**长对话压缩**详见[接入客户端与内置工具](connect-clients.md#openviking-tools)。

### 召回记忆与召回摘要 {#recall-memory}

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| **用户画像 / `soul.md`** | 均开启 | 新对话注入（`soul.md` 不占预算；**开头预算** 4,000 Token） |
| **显示召回摘要** | 关闭 | 回复开头显示模型不可见的召回摘要行 |
| **单条 / 单窗口预算** | `1,600` / `30,000` Token | 窗口预算设为 `0` 即关闭召回；压缩后重置 |
| **相关度阈值 / 超时** | `0.35` / `2 秒` | 最低得分与单次检索等待上限 |
| **高级设置** | `8,000` 字符 / `all` Peer / 分类不限 | 检索截断、Peer 范围（`all` 或 `actor`）与六类条数上限 |

### 保存对话与提交模式 {#save-conversations}

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| **空闲提交时间** | `1,800` 秒 | 轮末静默满时长后提交全部剩余消息 |
| **提交阈值 / 保留最近消息** | `100,000` Token / `10` 条 | 达阈值时立即提交，保留最近 N 条活跃消息 |

- **网关托管提交（默认）**：兼容所有 Server，到期时间持久在网关存储中每分钟扫描（重启不丢）。
- **OpenViking 自动提交（`openviking_auto_commit: true`）**：委托服务端按 `auto_commit_policy` 提交（空闲提交需服务端开启 `memory.session_auto_commit.enabled: true`，最低 300 秒）。
- **记忆类型**：默认继承用户策略（网关提交传 `enable_working_memory=false`）；需限定类型可用 API / 请求头传 `capture_memory_types`。

### 客户端覆盖设置与密钥封存 {#client-overrides}

- **`client_overrides`（默认开）**：首请求可用 `X-OpenViking-Context` 覆盖配置（禁止改封存开关，工具与超时/预算上限只可收窄；关掉后传该头返 `403`）。
- **`seal_secrets` / `enroll_tool_secrets`**：默认关，即时生效，Fail-Closed（见[密钥封存](overview.md#seal-secrets)）。

## 网关密钥 {#gateway-keys}

### 签发、限制与吊销密钥 {#issue-a-key}

1. **密钥 → 签发密钥**：填名称、归属用户、上下文配置、至少一个上游与可选**允许的模型**（限定模型后须未压缩 JSON 且写明模型）。
2. 立即复制 `ovgw_…`（仅展示一次，网关只存哈希）。
3. **运维要点**：密钥不可编辑（重签后可无缝续接原对话）；服务端开密钥哈希时须手动粘贴用户 Key；原 OpenViking 密钥轮换或删用户后约 30 秒内自动失效关联网关密钥。

### 直接使用 OpenViking API Key {#openviking-keys}

开启 `openviking_keys: true` 后客户端可直接传用户/管理员 OpenViking Key（不接受 `root`），使用 `default` 配置与全部已启用上游；配合 `tenancy: key`（需关管理面并配默认上游/配置）可按单密钥完全隔离分区。

### 删除用户的网关数据 {#delete-user-data}

管理员或 `root` 在 **密钥 → … → 删除该用户的网关数据…** 可一键吊销其密钥并清理网关对话状态与日志（不影响 OpenViking 记忆）。

## 概览与请求日志 {#overview-and-requests}

读取存储中的元数据日志（默认留 30 天；设 `request_log_sink: "stdout"` 后新日志不再进 Studio）。

### 概览卡片、估算费用与缓存告警 {#overview-tab}

汇总最近 `request_log_limit` 条（默认 10,000）：请求数与召回耗时、**首次调用缓存命中率**（核心健康指标）、OpenViking 状态与保存失败对话数、估算费用，以及**长对话缓存告警**（连续 3 次 ≥ 32k Token 且 5 分钟内 0 命中）。

### 请求日志、筛选与请求类型 {#requests-tab}

展示最近 1,000 条（每 30 秒刷新），支持按状态/**异常**/**请求类型**筛选及按模型/对话/上游搜索。**记忆**列符号：`+3`（新召回）、`↺ 4`（回放历史）或失败。

| 请求类型 | 召回与回放 | 保存 |
| --- | --- | --- |
| **新消息** | 检索 + 回放 | 轮末保存 |
| **工具步骤** | 仅回放 | 整轮结束保存 |
| **辅助 / 子 Agent / Token 计数** | 仅回放 | 否（轮中压缩前历史除外） |
| **直接转发** | 无 | 否 |

### 保存状态与重新同步对话 {#saving-status}

**保存**列为**正常**、`已关闭` 或**保存失败**（悬停看原因码，下轮自动补齐）。若需把整段对话重新写入全新的 OpenViking 会话，展开日志行点 **重新同步对话…**（旧会话保留）。两者都要求客户端[回传完整历史](connect-clients.md#responses-history)。

## 下一步 {#next-steps}

- [部署运维与排障](operations.md) · [接入客户端与内置工具](connect-clients.md) · [网关配置参考](../../reference/config/gateway.md)
