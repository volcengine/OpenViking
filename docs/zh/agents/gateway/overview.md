---
description: 通过 OpenViking 上下文 API，让任意使用 API Key 的模型客户端拥有 OpenViking 记忆、内置记忆工具、对话保存与密钥封存能力。
---

# OpenViking 上下文 API

OpenViking 上下文 API 是一个模型 API 代理：把客户端的 Base URL 指向网关、API Key 换成网关密钥，无需装插件或改代码，即可自动获得 **记忆召回**、**内置 OpenViking 工具**、**对话沉淀** 与 **长对话压缩**。

> 原名 OpenViking 网关。只是改名：网关密钥、`openviking-gateway` 命令和 `gateway` 配置都不变。地址前缀已由 `/gateway` 改为 `/context`；`/gateway` 将在不久后删除，请改用 `/context`。

> 与负责聊天平台接入的 `vikingbot gateway` 是两个独立组件。演示见 [openviking.ai/gateway](https://openviking.ai/gateway)。

## 适合谁 {#who-it-is-for}

- **适用**：任意可改 Base URL 与 API Key 的客户端（聊天应用、SDK、低代码、Claude Code / Codex 等），以及需在 Studio 集中管上游和策略的团队。
- **不适用**：直连订阅登录的客户端（Codex 可经 [CLIProxyAPI](connect-clients.md#codex-cli) 代理 ChatGPT 订阅），以及由厂商云端发起模型调用的客户端（如 Cursor、TRAE）。
- **协议**：原生透传 **Anthropic Messages**、**OpenAI Chat Completions**、**OpenAI Responses**（需每轮带完整历史），不做协议转换。

## 关键术语 {#key-terms}

同一 OpenViking 账号内，**上游**与**上下文配置**由账号共享，**网关密钥**与**请求日志**归属各自用户。

| 术语 | 作用 |
| --- | --- |
| **上游** | 模型服务地址与凭据，单上游固定一种协议（[配置上游](studio-management.md#upstreams)）。 |
| **上下文配置** | 命名的召回、保存、压缩、工具与封存策略（[上下文配置](studio-management.md#context-profiles)）。 |
| **网关密钥（`ovgw_…`）** | 绑定 1 位 OpenViking 用户 + 1 份配置 + 一组上游（[网关密钥](studio-management.md#gateway-keys)）。 |
| **网关管理密钥（`ovgm_…`）** | 部署级密钥，修改上游与配置时必须提供（[管理密钥](operations.md#gateway-management-key)）。 |
| **OpenViking 工具** | 网关在回复中代执行的 `openviking_*` 工具（[内置工具](connect-clients.md#openviking-tools)）。 |

## 架构与单轮处理流程 {#how-it-works}

![OpenViking 上下文 API 的嵌入与独立两种架构](/gateway/architecture.zh.svg)

- **运行形态**：**嵌入** `openviking-server`（默认 `127.0.0.1:1933/context`）或通过 `openviking-gateway` **独立**运行（默认 `127.0.0.1:1935/context`），所有接口均在 `/context` 下。
- **存储与容错**：记忆正本在 OpenViking；网关配置与回放状态默认存本地 SQLite（多副本用 Redis）。OpenViking 不可达时模型调用照常转发（无记忆），恢复后自动补写漏存轮次。

![一轮对话经由 OpenViking 上下文 API 的处理流程：识别、原样回填、召回、转发、保存](/gateway/one-turn.zh.svg)

每轮请求固定经过 **识别对话 → 原样回填历史注入 → 新消息召回 → 转发上游 → 轮末保存会话** 五步。

### 召回与会话初始上下文 {#recall-and-opening-context}

- **单轮召回**：仅对新用户消息检索 OpenViking，在消息末尾附加 `<openviking-context source="gateway-recall">`（默认不对客户端显示；单消息预算 1,600 Token、单窗口预算 30,000 Token，同窗口不重复注入）。
- **会话初始上下文**：新对话开头加载一次 `<openviking-context source="gateway-session-start">`，含 `soul.md`（全文、不占预算）、`profile.md`、记忆/技能目录（开头预算 4,000 Token）与网关归属说明。

### 原样回填与提示词缓存 {#replay}

网关记录每轮注入的记忆与工具原文，后续请求逐字节回填到原位置——既保住**服务商提示词缓存前缀**（不改写系统提示词），也维持 **Claude 思考签名**有效。可在 Studio **概览**监控**首次调用缓存命中率**。

### 保存与提交对话 {#saving-conversations}

- **保存**：最终回复完成即写入 `gateway-…` 会话（剥离网关注入块与噪声；子 Agent/辅助/计数请求不保存）。失败轮次在下一轮自动补齐；仅[重新同步对话](studio-management.md#saving-status)开启新会话。
- **提交**：默认由网关按 **100,000 Token**（保留最近 10 条）或 **空闲 1,800 秒**自动提交提取记忆；也可开启 `openviking_auto_commit: true` 交由服务端提交（详见[保存对话与提交模式](studio-management.md#save-conversations)）。

### 使用须知 {#behaviors-to-expect}

- **召回超时**：默认 2 秒，超时直接无记忆转发。
- **配置隔离**：修改上下文配置仅对新对话生效（封存开关除外），避免破坏进行中对话的提示词缓存。
- **每人一把密钥**：共用密钥即共享记忆；[Peer 请求头](connect-clients.md#peer)仅区分对话对象，不构成权限隔离。
- **体积与透传**：请求体上限 `max_body_bytes`（默认 256 MiB，超限 413）；非模型路径（如 embeddings）直通转发。

## 网关还是 Agent 插件 {#gateway-or-plugin}

| 维度 | OpenViking 上下文 API | 原生 [Agent 插件](../overview.md) |
| --- | --- | --- |
| 客户端 | 任意可配 Base URL/Key 的客户端（不含 Cursor/TRAE） | 编程工具与框架（含 Cursor/TRAE、订阅登录） |
| 工具执行 | 网关代执行 `openviking_*`，无需逐次确认 | Agent 内执行，走宿主权限审批 |
| 项目隔离 | 按用户/密钥隔离 | 自动按本地仓库或会话身份标记 |
| 运维 | Studio 集中管理上游与策略，链路多一跳 | 按机器安装，不拦截模型主链路 |

### 两者同时使用时 {#when-both-are-in-use}

请求出现插件上下文块（如 `<openviking-context>`）或 `X-OpenViking-Plugin` 头时，网关对该对话自动退让为纯透传（仅接入 OpenViking MCP 时不退让，只隐藏重复网关工具）。发送 `X-OpenViking-Plugin` 可避免首轮召回为空时的双边重复采集。

## 快速上手 {#quickstart}

前提：已按[快速开始](../../getting-started/quickstart.md)配好 OpenViking 服务（独立部署见[独立部署](operations.md#standalone-deployment)）。

### 本地服务（dev 模式） {#local-server}

1. 执行 `openviking-server init` 开启同端口网关（或在 `ov.conf` 加入 `{"gateway": {"enabled": true}}`）并重启。
2. 打开 `http://127.0.0.1:1933/studio/` → **上下文 API**（自动导入 VLM 为上游并建 `default` 配置）。
3. 在**概览**点**一键生成密钥**，复制 `ovgw_…` 密钥（仅展示一次）。

### 远程服务（API Key 模式） {#remote-server}

1. `openviking-server init` 选远程绑定并开启网关，复制生成的 `ovgm_…` 管理密钥，重启服务。
2. 用 OpenViking API Key 登录 `https://ov.example.com/studio/` → **上下文 API**。
3. 点**输入网关管理密钥**并粘贴 → 在**上游**添加并测试模型端点 → **上下文配置**点推荐创建 → **密钥**签发 `ovgw_…` 密钥。

### 发送测试请求并验证记忆 {#verify-memory}

> 提示：测试提取时可新建**空闲提交时间**为 `30` 秒的配置（默认 1,800 秒）。

```bash
export GATEWAY_URL=http://127.0.0.1:1933/context
export GATEWAY_KEY='ovgw_...'

curl -s "$GATEWAY_URL/v1/chat/completions" \
  -H "Authorization: Bearer $GATEWAY_KEY" -H "Content-Type: application/json" \
  -H "X-OpenViking-Session: quickstart-1" \
  -d '{"model": "<model>", "messages": [{"role": "user", "content": "记住：我喜欢简短的回答。"}]}'
```

在 Studio 依次确认：**请求日志**有 `200` 且保存正常 → **会话**页出现 `gateway-…` → 空闲提交完成后换新 `X-OpenViking-Session` 提问“回答应该多长？”，**记忆**列出现 `+N`。

## 安全与数据 {#security-and-data}

每把网关密钥严格以绑定用户身份调用 OpenViking；`tenancy: key` 下不同密钥按独立分区隔离。

### 网关存储什么 {#what-the-gateway-stores}

| 存储（SQLite 或 Redis） | 保存内容 | 安全要求 |
| --- | --- | --- |
| `management` | 上游、配置、密钥哈希、请求日志、Responses 路由 | 含上游与 OpenViking Key，须启用[加密](operations.md#encryption) |
| `kernel` | 回放记忆原文、工具轮次、压缩摘要、保存游标与空闲提交定时 | 含记忆原文，须启用加密（Redis 另开 TLS + ACL） |

### 请求日志、服务商可见范围与访问控制 {#access-and-logs}

- **仅存元数据**：日志只记耗时、Token、状态与计数，**绝不**记录消息正文、记忆原文或密钥（`stdout` 输出为明文 JSON）。
- **剥离内部头**：转发上游前剥离 `X-OpenViking-*`、客户端凭据与 Cookie；`/context/uploads` 和 `/context/downloads` 含一次性令牌，反代日志须过滤查询串。
- **边界**：管理密钥仅能改上游和配置；账号管理员可替成员签发密钥；仅可信前置服务才开 `trusted_host_headers: true` 或 [`host_routing: true`](operations.md#host-routing)；用 [`upstream_egress: public`](operations.md#upstream-egress) 将上游限制为公网 HTTPS 地址。

### 保留期限、删除与备份 {#retention-and-backups}

- **默认保留**：对话状态与 OpenViking 密钥记录 `session_ttl_seconds`（1 天，活跃自动续期）；请求日志 30 天（`log_retention_days`）；Responses 路由 30 天（`response_ttl_seconds`）。
- **清理**：吊销密钥不删数据；删除网关数据用 Studio **密钥 → 删除用户网关数据** 或 `DELETE /context/admin/users/{user_id}/data`（不影响 OpenViking 记忆）。
- **备份**：`storage_path`（或 Redis AOF）须与 **加密根密钥** 一并备份；丢 `kernel` 仅一次缓存未命中，丢根密钥两库均不可读。

## 密钥封存 {#seal-secrets}

开启上下文配置中的**封存密钥**（默认关，需 **OpenViking 0.5.7+**），请求发往模型前将敏感凭据替换为 <code v-pre>{{ov_privacy:...}}</code> 引用，客户端工具调用返回前再还原真值。

![新输入的 Token 在发给模型前被封存为引用，在客户端工具调用时还原真值](/gateway/seal-journey.zh.svg)

### 开启方式与封存范围 {#what-gets-sealed}

在 **上下文配置** 开启 `seal_secrets`（按需开 `enroll_tool_secrets` 登记工具输出中的密钥）；即时生效，客户端不可覆盖（返回 400）。

| 位置 | 替换已登记密钥 | 自动登记新 Token |
| --- | --- | --- |
| 用户消息 | 全部轮次 | 仅最新一条用户消息 |
| 工具结果与附件 | 是 | 仅 `enroll_tool_secrets` 开启时 |
| 助手/系统/工具定义/网关注入块 | 发往上游前统一扫描替换 | 否 |
| 非 JSON、短于 6 字符、`never_mask`、带签名推理 | 原样保留 | 否 |

### 新 Token、工具调用与流式输出 {#new-tokens-and-tools}

- **自动登记**：新 Token 存入 Privacy `auto` 分类（单次上限 1,024 个），可用 `ov privacy upsert credential` 转为长期凭据或 `delete` + `never_mask` 撤销误报（见[隐私脱敏与凭据管理](../../features/privacy.md)）。
- **启封与流式**：仅客户端工具参数还原真值（助手正文、`openviking_*` 工具与 `ov privacy` 命令保持引用）；工具参数收齐后下发，普通正文正常流式输出。
- **日志与缓存**：仅记录封存/启封计数与耗时；内存缓存上限 64 MiB/进程，单次超时 10 秒。

### 异常拦截（Fail-Closed）与覆盖边界 {#sealing-errors}

密钥封存遵循 **异常拦截（Fail-Closed）**，无法封存即拒绝转发：
- `503 secret_seal_failed`：OpenViking < 0.5.7、不可达/超时（>10 秒）或超 1,024 新值。
- `400 secret_seal_invalid_request`：非法/压缩 JSON、旧 `functions` 或 `background: true`。
- `502 secret_unseal_failed`：工具参数引用解析失败。

> 边界：防日常意外外泄，不防恶意模型或不可信本机；无固定格式密码须先手动登记。

## 下一步 {#next-steps}

- [接入客户端与内置工具](connect-clients.md) · [在 Studio 中管理网关](studio-management.md) · [部署运维与排障](operations.md)
- [网关配置参考](../../reference/config/gateway.md) · [网关管理 API](../../reference/api/gateway.md)
