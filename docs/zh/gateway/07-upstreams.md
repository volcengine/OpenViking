---
description: 添加和配置 OpenViking 网关转发请求的模型服务地址。
---

# 管理网关上游

本页面向负责添加和修复上游（OpenViking 网关转发请求的模型服务接口）的人：先照步骤添加一个一次就能用的上游，再按 Studio 编辑页的顺序查阅每个字段。在 Studio 中：**上游**标签页。添加、修改和测试上游需要写权限，见[谁能修改什么](06-manage-in-studio.md#who-can-change-what)。

## 什么是上游 {#upstreams}

上游是网关转发请求的一个模型服务接口，只使用一种 API。网关不在 API 之间转换，所以客户端用到几种 API，就要添加几个上游，即使它们来自同一家服务商：

| 协议 | 使用者 |
| --- | --- |
| Anthropic Messages | Claude Code 和 Anthropic SDK |
| Chat Completions | 大多数聊天应用和 SDK |
| Responses | Codex CLI，前提是每个请求都携带完整历史（见[客户端要求](04-openviking-tools.md#client-requirements)） |

上游由整个账号共享，但一个[网关密钥](09-gateway-keys.md#gateway-keys)只能访问签发时选中的上游。

在编辑页选择服务商后，会自动填入它的默认 Base URL：

| 服务商 | 协议 | 默认 Base URL |
| --- | --- | --- |
| 通用 | 三种都有 | 无，自己填写 |
| Anthropic | Anthropic Messages | `https://api.anthropic.com` |
| OpenAI | Chat Completions、Responses | `https://api.openai.com/v1` |
| DeepSeek | 三种都有 | `https://api.deepseek.com`；Anthropic Messages 为 `https://api.deepseek.com/anthropic` |
| 火山方舟 | 三种都有 | Chat Completions 和 Responses 为 `https://ark.cn-beijing.volces.com/api/v3`；Anthropic Messages 为 `https://ark.cn-beijing.volces.com/api/compatible` |
| BytePlus 方舟（海外站） | 三种都有 | Chat Completions 和 Responses 为 `https://ark.ap-southeast.bytepluses.com/api/v3`；Anthropic Messages 为 `https://ark.ap-southeast.bytepluses.com/api/compatible` |

## 部署默认上游 {#deployment-default-upstreams}

运维可以在网关配置中设置 `default_upstreams`，供[直接使用 OpenViking API 密钥](09-gateway-keys.md#openviking-keys)的客户端使用，见[配置示例](13-configuration.md#gateway-fields)。

- 仅在账号没有存储上游时生效。账号一旦存储任何上游，就整组替换部署默认值，即使存储的上游全部已停用。
- 部署默认值不会复制到账号存储中，也不会在 Studio 中显示。签发的网关密钥继续使用它们选定的已存储上游。
- 保持对象的 key（例如 `ark-chat`）稳定：它就是冻结到对话中、供后续轮次路由使用的上游 ID。
- 托管凭证写成 `"api_key": "$ARK_API_KEY"`，Helm 部署通过 `extraEnv` 从 Secret 注入 `ARK_API_KEY`。网关加载文件时展开环境变量引用，不要把明文 API 密钥写进 ConfigMap。

启用 `upstream_egress: public` 后，模型接口必须使用 HTTPS。如果受信服务商的域名解析到内网地址，运维可以把该域名加入部署配置 `upstream_egress_exempt_hosts`。例如，`["ark.cn-beijing.volces.com"]` 允许网关连接方舟的内网地址，并照常校验 TLS 证书。此设置对整个网关部署生效。见[上游地址](11-security-and-data.md#upstream-egress)。

## 添加上游 {#add-an-upstream}

1. 在**上游**标签页点**添加上游**，打开**新建上游**编辑页。页面分为**接口**、**凭证**、**模型**和**路由**四部分。
2. 在**接口**中填写**名称**，选择**服务商**和客户端所用的**协议**。**Base URL** 下方的**请求将发往**应显示服务商接口的完整地址，例如 `https://api.openai.com/v1/chat/completions`。
3. 在**凭证**中保持**由网关保管 API Key**，粘贴服务商的 **API Key**。
4. 在**模型**中列出客户端会请求的模型名，留空则接受任意模型名。窗口小于默认值的模型，要在**上下文窗口**里加一项，见[设置模型的上下文窗口](05-long-conversations.md#context-window)。
5. 点**添加上游**。应看到提示**已添加“<名称>”**，列表里出现新上游。如果编辑页底部显示**还需填写或修正**，按提示修改对应字段。
6. 在新上游这一行点**测试**，再选择模型并点**运行测试**。应先看到**连接可用**，再看到**模型可用**；否则见[测试和删除](#test-and-delete)。
7. [签发一个网关密钥](09-gateway-keys.md#issue-a-key)并选中这个上游。已有的密钥只能访问签发时选中的上游。

## 接口 {#endpoint}

**接口**部分决定网关把请求发到哪里，以及[上游](#upstreams)使用哪种 API。新建的上游默认服务商为*通用*、协议为 *Chat Completions*。

| 字段 | 作用 |
| --- | --- |
| **名称** | 在 Studio 中和签发网关密钥时显示。 |
| **服务商** | 决定可选的协议，以及网关如何适配这家服务商的差异（见下文）。 |
| **协议** | 上游接受哪种 API。Anthropic 上游同时发送 `x-api-key` 和 `Authorization: Bearer`，Chat Completions 和 Responses 上游只发送 Bearer。 |
| **Base URL** | 服务商地址，网关在后面拼接接口路径（见[Base URL 的拼接规则](#base-url)）。 |
| **拼接协议接口路径** | 默认开启。只有 Base URL 已经是完整请求地址时才关闭（见[直接发往完整请求地址](#exact-endpoint)）。 |

### 各服务商的差异 {#provider-differences}

列表里没有的服务商、LiteLLM 和 new-api 这类兼容代理，以及 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 这类把订阅账号包装成 API 的反向代理，都选*通用*，见[自定义上游](#custom-upstreams)。

- *通用*、*Anthropic* 和 *OpenAI* 转发请求的方式相同。
- *DeepSeek*：请求带工具时，DeepSeek 要求历史中之前每条回复都带推理内容，而很多聊天应用不回传它。DeepSeek 上游默认开启[**补全推理内容回传**](#restore-reasoning)，所以请求保持思考模式也能用 OpenViking 工具。关闭这项后，只有请求关闭了思考模式（`"thinking": {"type": "disabled"}`）才提供 OpenViking 工具；标准 Responses 请求没有 `thinking` 字段，这时也得不到工具。记忆照常补充。
- *火山方舟*和 *BytePlus 方舟*行为相同：Chat Completions 和 Responses 的每段对话使用一个固定的 `prompt_cache_key`，方舟的前缀缓存就能跟着对话走。请求的模型、思考模式、采样参数、系统提示词或工具和对话的第一个请求不同时，方舟会重建缓存，请求被标为**缓存参数有变化**（见[降级请求的异常](12-troubleshooting.md#issues-on-degraded-requests)）。

### Base URL 的拼接规则 {#base-url}

Base URL 按服务商 SDK 文档填写，网关在后面拼接协议的接口路径：

| 协议 | 拼接的路径 | 说明 |
| --- | --- | --- |
| Chat Completions | `/chat/completions` | 只填域名时不会自动补 `/v1`，OpenAI 要写 `https://api.openai.com/v1`。 |
| Responses | `/responses` | 同 Chat Completions。 |
| Anthropic Messages | `/v1/messages` | Base URL 不能以 `/v1` 结尾，否则保存时被拒绝。 |

- 末尾的斜杠会被去掉。`/api/paas/v4` 这类带版本路径的地址可以直接使用。
- Base URL 可以带查询参数，例如 `?api-version=…`。客户端的查询参数接在后面，同名参数以 Base URL 里的为准。
- 客户端用方舟路径（`/gateway/api/v3/`、`/gateway/api/compatible/v1/`）发来的请求，按同样的规则拼接。
- 一个上游只有一个 Base URL。同一服务商的不同协议地址不同时，要分别建上游。

编辑页会实时预览最终的请求地址；OpenAI、方舟这类地址漏掉路径，或者 Anthropic 地址多了 `/v1` 时，会给出提示和一键修正。

一些没有预设的服务商的 Base URL，同样按上面的规则拼接：

| 服务 | 协议 | Base URL |
| --- | --- | --- |
| Azure OpenAI（v1 接口） | Chat Completions 或 Responses | `https://RES.openai.azure.com/openai/v1` |
| Microsoft Foundry 上的 Claude | Anthropic Messages | `https://RES.services.ai.azure.com/anthropic` |
| Gemini（OpenAI 兼容接口） | Chat Completions | `https://generativelanguage.googleapis.com/v1beta/openai` |
| 智谱 | Chat Completions | `https://open.bigmodel.cn/api/paas/v4` |
| 智谱 | Responses | `https://open.bigmodel.cn/api/v1` |
| 方舟 Coding Plan | Chat Completions、Responses | `…/api/coding/v3` |
| 方舟 Coding Plan | Anthropic Messages | `…/api/coding` |

### 直接发往完整请求地址 {#exact-endpoint}

如果 Base URL 已经是完整的请求地址，就关闭**拼接协议接口路径**。以 Azure OpenAI 部署为例：

- **协议**选 *Chat Completions*，**服务商**选*通用*
- **Base URL** 填 `https://RES.openai.azure.com/openai/deployments/DEPLOYMENT/chat/completions?api-version=2024-10-21`
- 关闭**拼接协议接口路径**
- **密钥发送方式**选 *api-key 请求头*

关闭后，网关把该协议的请求直接发往这个 URL，不再拼接协议路径。子路径接在后面：Anthropic 的 Token 计数发往 `…/count_tokens`。Embeddings、模型列表等其他接口不会路由到这样的上游，连接测试也会跳过它。

## 凭证 {#credentials}

**凭证**部分决定网关用什么凭证访问服务商。默认由网关保管服务商的 API Key，客户端只需要[网关密钥](09-gateway-keys.md#gateway-keys)。

- **API Key 由谁提供**：
  - **由网关保管 API Key**（默认）：网关发送上游的 API Key。
  - **每个客户端自带 API Key**：每个请求除了网关密钥，还要在 `X-OpenViking-Upstream-Key` 请求头里带上客户端自己的服务商 API Key，缺少时返回 401 "Upstream API key is missing"。网关按**密钥发送方式**转发这个 API Key，Base URL 含 `{api_key}` 时则填进地址；`X-OpenViking-*` 请求头本身从不转发。各客户端怎么加这个请求头，见[客户端自带服务商 API Key 时](03-connect-clients.md#bring-your-own-provider-key)。
- **密钥发送方式**（仅服务商为*通用*时）：`Authorization: Bearer`（默认）、`api-key` 请求头（Azure OpenAI）或 `x-api-key` 请求头。
- **密钥放在地址里**：服务商要求把密钥写在地址里时，在 Base URL 的路径或查询参数中写 `{api_key}`，例如 `?key={api_key}`。网关发送时填入 URL 编码后的密钥，并且不再发送鉴权请求头。不要把密钥本身写进地址：能查看上游的人都能看到 Base URL。
- **API Key**：加密保存，之后不再显示。留空表示保留已存的密钥。
- **额外请求头**加在发往这个上游的每个请求上，例如服务商的版本或组织请求头，并覆盖客户端发送的同名请求头。取值和 API Key 一样只写不读：留空表示保留已存的值，删除这一行就删除这个请求头。不能设置 `Host`、`Content-Length`、`Transfer-Encoding` 和 `Connection`。

> **修改 Base URL 会清除已存的 API Key 和请求头取值。** 每次改地址都要重新填写，已存的密钥不会被发往新地址。

### Coding Plan 和订阅密钥 {#coding-plan-keys}

服务商通常只允许 Coding Plan 这类订阅密钥用在自家的编程工具里，通过共享网关使用可能导致订阅被封禁。网关无法从密钥本身分辨它是不是订阅密钥，需要你自己勾选**这是 Coding Plan 或订阅密钥**来标记。

标记后，发往这个上游的请求一律被拒绝，返回 403 "Coding Plan upstreams are disabled; configure a model API key"，除非同时勾选**允许通过网关使用这个套餐**。请先确认套餐条款允许在服务商自己的工具之外使用，再勾选这一项。

Claude 订阅令牌（`sk-ant-oat…`）无论怎么勾选都会被拒绝，见[使用须知](01-how-it-works.md#what-to-expect)。

## 模型 {#models}

**模型**部分决定[上游](#upstreams)提供哪些模型名，以及它们在服务商那边叫什么。默认列表为空，表示接受任何模型名。

| 字段 | 作用 |
| --- | --- |
| **模型** | 这个上游提供的模型名。只有列出的名称和别名会出现在模型列表（`/gateway/v1/models`）里。 |
| **模型别名** | 把客户端使用的名称映射为发给上游的模型，例如把 Claude Code 请求的 Claude 模型名映射到服务商提供的模型。别名出现在模型列表中，请求日志显示客户端使用的名称。 |
| **上下文窗口** | 按模型记录窗口大小（token，至少 1,024），键是别名转换之后、实际发给上游的模型名。 |

长对话按上下文窗口的比例触发压缩，所以窗口小于默认值的模型都要列出来，见[设置模型的上下文窗口](05-long-conversations.md#context-window)。

### 拉取模型名 {#fetch-models}

在已保存上游的编辑页，点**模型**下的**拉取模型**，勾选要添加的模型 ID 并确认。选中的名称会并入表单里的模型列表，保留已有的手填名称；再点**保存**才会生效。返回空列表时，已有列表不变。

拉取需要写权限，使用已保存的 URL、凭证和请求头。表单有未保存改动时，Studio 会提醒使用的是已保存设置。新建但尚未保存的上游、**每个客户端自带 API Key**、没有存储 API Key，以及关闭**拼接协议接口路径**的完整地址上游，都不能拉取模型。

网关只请求一次服务商的模型列表，不继续翻页。服务商表示还有下一页时，Studio 会提示结果不完整；响应超过 1 MiB 时无法导入。服务商返回 404 或 405 时，请手动填写模型名。方舟、BytePlus 方舟、Coding Plan 等上游不一定提供这个接口。Coding Plan 上游在允许模型请求之前也能拉取名称，但这不会授权使用套餐。接口细节见 [API 契约](../api/25-gateway.md#fetch-upstream-models)。

## 价格 {#prices}

在**价格**中可按模型填写单价，单位为**每百万 token**。输入价和输出价必填；缓存读取价、缓存写入价可选，省略时各自按输入价计算。价格必须是有限的非负数，可以填零。**币种**是最多 16 个字符的自由标签，例如 `USD`、`CNY`。不同标签的金额分别显示，同一请求也不例外，网关不做汇率换算。

模型名优先填写上游响应中上报的名称，可从[请求日志 API](../api/25-gateway.md#log-records) 的 `upstream_calls[].model` 查看。服务商可能返回带日期的快照名。网关依次查找：记录中的响应模型名、客户端模型经该上游当前别名映射后的名称、客户端原始模型名。方舟或 BytePlus 的接入点 ID（`ep-…`）应以实际响应为准，不假定一定返回接入点 ID 或底层模型名。为别名目标配置价格，可以在返回的快照名没有价格时提供回退。

价格用于[概览和请求日志](10-overview-and-requests.md#estimated-cost)中的**估算**，每次读取记录时都使用当前设置。修改价格或别名也会改变旧请求的估算，日志不存金额。没有配置任何价格时，费用显示保持隐藏。部署配置 [`default_upstreams`](13-configuration.md#upstream-prices) 也接受相同的 `prices` 和 `currency` 字段，仅在账号没有已存上游时使用这些默认值。

只估算调用记录中鉴权方式为 `api_key` 的调用。记录为 `coding_plan` 或 `unknown` 的调用只显示 token，不计算费用；带 `ChatGPT-Account-ID` 请求头时，鉴权类型归为未知。网关无法发现 CPA 等中转内部隐藏的订阅鉴权，这类订阅上游应留空按 token 计价的价格。

### 估算怎么算 {#cost-calculation}

每条请求汇总主模型调用、OpenViking 工具后续调用和压缩摘要调用。每次调用使用自己上游的价格；较旧调用记录缺少上游 ID 时，回退到请求的上游 ID。公式为：

```text
未缓存输入 = 总输入 - 缓存读取 - 缓存写入
费用 =（未缓存输入 × 输入价 + 缓存读取 × 缓存读取价
        + 缓存写入 × 缓存写入价 + 输出 × 输出价）/ 1,000,000
```

计算前先统一服务商用量口径：Anthropic 输入不含缓存 token，OpenAI 输入已包含缓存 token。Anthropic 兼容中转若只报告 OpenAI 形态的 `prompt_tokens`，按已含缓存处理。

缺少模型价格、上游已删除或成功调用没有用量时，估算存在缺口。只要部分调用能够计价，就显示已知金额并标为**部分**。没有任何调用能计价时显示短横线。失败调用上报了用量就计入，没有用量则贡献为零，也不会让其他调用的估算变为部分。中断的流按实际已上报的用量估算。

逐次调用用量证据出现之前记录的请求不显示估算。

估算有以下局限：

- Chat 流式请求没有 `stream_options.include_usage` 时通常不返回用量。网关不会主动添加这一选项，缺口可从[用量覆盖率](10-overview-and-requests.md#estimated-cost)看出。
- Anthropic 一小时缓存写入按普通缓存写入价计算。不包含长上下文阶梯价、闲时折扣、服务档位、服务端工具费用和账号折扣。
- 中转若使用不同的缓存或输入计数口径，估算可能偏高或偏低。
- 概览只覆盖可用日志中最多 `request_log_limit` 条记录，不能作为完整的服务商账单。

### 先升级，再填价格 {#price-upgrade}

保存 `prices` 或 `currency` 前，先完成所有网关实例的升级。旧实例会拒绝这些未知上游字段，重新导入 VLM 时也可能把上游标为配置无效。在支持故障转移的版本中启用该功能前，也应遵循这个升级顺序。

## 路由 {#routing}

上游列表按网关的路由顺序显示。新对话开始时，网关选用列表里第一个由密钥绑定、已启用、使用所请求 API 且提供所请求模型的[上游](#upstreams)，因此顺序在同协议的上游之间起作用。对话一旦开始，只要原来的上游还能服务就一直用它；调整顺序只影响新对话。

有写权限时，可以拖动行首手柄，把焦点移到手柄后按上下方向键，或者在行菜单里选**上移**、**下移**。界面立即更新并自动保存。保存失败时，Studio 提示错误并重新加载列表；已经保存的行保留新位置。只读用户可以查看顺序，但看不到调整控件。停用的上游保留位置，也可以移动。

已启用且模型列表为空的上游接受任意模型名。如果下方还有已启用的同协议上游，Studio 会提示它可能接走下方上游的请求。提示按整个账号计算，某个密钥实际绑定的上游范围可能不同。

设置了 `accept_unlisted: true`（仅 API）的上游，也接受其模型列表里没有的模型，但只在密钥绑定的已启用上游都没有列出所请求的模型、也没有接受任意模型时才用。模型列表为空且 `accept_unlisted: true` 的上游只作兜底，不会排在列出该模型的上游之前。此时网关在接受未列出模型的上游中按同样的顺序选择，[故障切换](#failover)也只在它们之间进行。

其他接口（例如 embeddings）不补充记忆，会跨协议选用列表里第一个由密钥绑定、已启用、拼接接口路径且提供所请求模型的上游直接转发。模型列表接口由网关自己处理。

API 仍用 `priority` 表示顺序：数值越大越靠前，相同时按上游 ID 的 Unicode 码点升序排列。Studio 在移动行时设置这些值，编辑页没有数字输入框。新建上游默认为 `0`，排在已经通过 Studio 调整过顺序的上游下方。见[修改何时生效](06-manage-in-studio.md#when-changes-take-effect)。

编辑页的**路由**部分包含以下设置：

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| **失败时改用下一个上游** | 关闭 | 请求在向客户端发送响应之前失败时，允许离开这个上游，见[故障转移](#failover)。 |
| **启用** | 开启 | 停用的上游不接收请求，也不出现在模型列表里。 |
| **允许 OpenViking 工具** | 开启 | 决定能否通过这个上游提供 [OpenViking 工具](04-openviking-tools.md#choose-tools)。关闭后立即生效，已经带工具的对话也受影响。 |
| **补全推理内容回传** | 取决于服务商 | 把客户端丢掉的推理内容放回后续请求（见下文）。 |
| **最小可缓存长度** | 1,024 token | 仅火山方舟和 BytePlus 方舟：模型能缓存的最短提示词长度，只影响请求日志如何报告缓存资格。 |

停用一个上游后，原本使用它的对话会转到下一个候选上游，造成一次服务商缓存未命中，并丢掉之前的 Claude 思考块，这些请求被标为**上游已切换**（见[降级请求的异常](12-troubleshooting.md#issues-on-degraded-requests)）。想保留恢复的余地，就停用而不是删除。需要自动处理服务商故障时，见[故障转移](#failover)。

### 故障转移 {#failover}

**失败时改用下一个上游**（`failover`）默认关闭。应在发生故障后需要离开的上游上开启。所有开关都关闭时，路由、响应和日志保持原有行为：客户端收到选中上游的错误；连接失败返回 502 `upstream_unreachable`，超时返回 504 `upstream_timeout`。

开启后，在向客户端发送任何响应字节之前，网关可以把客户端的原始请求改发给另一个匹配的上游：

| 失败情况 | 是否触发故障转移 |
| --- | --- |
| 连不上上游，或收到响应之前连接断开 | 是：`upstream_unreachable` 或 `upstream_disconnected` |
| HTTP 402、429 或 5xx | 是：包括余额不足、额度耗尽、限流和服务商错误 |
| HTTP 403 | 仅错误码为 `AccountOverdueError`、`OperationDenied.ServiceOverdue` 或 `InvalidSubscription` 时 |
| HTTP 404 | 仅当没有上游列出所请求的模型、由[接受未列出模型](#routing)的上游处理时：这个上游没有该模型，另一个可能有 |
| 超时（`upstream_timeout`） | 从不转移：上游可能仍在生成 |
| 其他错误，包括其他 4xx 响应 | 否 |

网关在转发任何响应之前，根据 HTTP 状态码（403 还要看响应体中的错误码，404 还要看模型是否未被列出）或连接失败做出判断。一旦开始转发响应，就不再切换上游。连接断开时请求可能已经到达原上游，因此两次尝试都可能消耗服务商额度。

转移目标必须已启用、匹配 API 和模型、在客户端密钥可用的范围内，并且自己保存了 API Key。**每个客户端自带 API Key**的上游和被拦截的 Coding Plan 上游不能作为目标。网关不会把客户端的透传密钥发给另一个上游。`X-OpenViking-Upstream-URL` 的限制仍然生效。只有 Messages、Chat Completions 和 Responses 请求会转移。embeddings、文件上传等其他接口只转发一次。

网关按路由顺序选择剩余候选：`priority` 越大越优先，相同时按上游 ID 排序。每个目标使用自己的别名、厂商字段、上下文窗口和 OpenViking 工具设置。每次转移都检查被离开的上游：A → B 需要 A 开启开关，B → C 还需要 B 开启。同一条转移链不会重复尝试同一个上游。没有合格目标时，上游的 HTTP 错误响应原样返回客户端；连接失败则返回原有的网关错误。

对话仍固定在原上游。下一轮会再次先尝试它，因此故障持续期间每轮都会多一次失败调用。转移的轮次标为**上游已切换**（`upstream_changed`），造成一次服务商缓存未命中，并去掉之前的 Claude 思考内容。已经完成的召回和压缩结果会被复用，因此故障转移不会重复成功的记忆检索。没有会话头的首个请求例外：它会新建一个固定在目标上的会话，再检索一次。

压缩摘要调用遵循相同的触发条件，每次转移也分别检查当前上游的开关。摘要和主请求各自转移：摘要从 A 转到 B 后，主请求仍先尝试 A。摘要被以 400 拒绝时，原有的重试会从原上游重新开始；来自另一家服务商的签名思考内容可能导致这种拒绝。

OpenViking 工具循环内的后续调用、`/v1/responses/{id}` 操作，以及网关在调用上游前返回的错误，都不触发故障转移。故障转移后创建的响应会映射到实际创建它的上游，后续 `/v1/responses/{id}` 操作发给这个上游。来自另一家服务商的 `previous_response_id` 可能被目标拒绝，网关会返回该错误。

[请求日志](10-overview-and-requests.md#request-details)显示**已转移**、离开的上游，以及每次转移的状态码或连接错误。API 的 `upstream_calls` 列表为失败和成功的尝试分别保留一条记录。

**滚动升级：**先升级所有网关实例，再保存带有新字段 `failover` 的上游或开启开关。旧实例会拒绝这个字段，即使值为 `false`；通过旧实例重新导入 VLM 配置时，也可能把含有该字段的上游报告为配置无效。

### 按请求指定上游 {#upstream-url-header}

部署在网关前面的服务可以用 `X-OpenViking-Upstream-URL` 请求头为每个请求选择上游，客户端也可以发送这个请求头。它的值必须与密钥绑定的某个上游的 **Base URL** 相同（没有已存上游的 OpenViking 密钥，对应[部署默认上游](#deployment-default-upstreams)），只忽略末尾的 `/`。这个请求头把路由范围缩小到这些上游，再按常规的 API、模型和列表顺序从中选择，所以 Chat Completions 上游和 Responses 上游可以共用一个 Base URL。

- 没有绑定的上游使用这个 Base URL：请求返回 403 "Upstream URL is not allowed"。网关从不向未配置的地址发请求。
- 网关照常使用选中上游的凭证。**每个客户端自带 API Key** 时，API Key 来自 `X-OpenViking-Upstream-Key`；Coding Plan 上游未放行时仍会被拒绝。
- 对话改用另一个 Base URL 时转到那个上游，与停用原上游一样标为**上游已切换**。
- 不带这个请求头时，路由不变。与所有 `X-OpenViking-*` 请求头一样，它不会转发给服务商。

### 宿主下发的上游 {#host-delivered-upstreams}

`host_routing: true` 时，网关前面的服务可以在 `X-OpenViking-Upstreams` 请求头里随每个请求发送上游，不必保存在这里。它们在本次请求中取代已保存的上游和默认上游，本页的路由规则同样适用，`X-OpenViking-Upstream-URL` 则被忽略。见[宿主下发的上游和配置](../guides/22-gateway-operations.md#host-routing)。

### 补全推理内容回传 {#restore-reasoning}

客户端回传历史时，常常丢掉模型之前回复里的推理内容。**补全推理内容回传**在 DeepSeek、火山方舟和 BytePlus 方舟上默认开启，其他服务商默认关闭。

开启后，网关记下经它转发的每条回复的推理内容，在后续请求中放回原处：

- Chat Completions：补回 `reasoning_content`。
- Anthropic Messages：放回 thinking 块。
- Responses：把带明文内容的 reasoning 项放回对应条目之前。

补回的内容每次逐字节相同，服务商的提示词缓存照常命中，但计入输入 token。客户端自己回传了推理内容的回复保持不变。

有些请求即使开启也补不回推理内容：对话换了上游（**上游已切换**）、Claude 对话丢了记忆记录（**记忆记录缺失**），或者客户端把思考内容当作正文发回。DeepSeek 上游的这类请求同样得不到 OpenViking 工具。

### 所有请求都失败的上游 {#blocked-upstreams}

上游列表会用两个标记提示发往该上游的请求都会失败：

| 标记 | 原因 | 客户端收到 |
| --- | --- | --- |
| **缺少 API Key** | 由网关保管 API Key，却没有保存密钥，例如改过 Base URL 之后。 | 401 "Upstream API key is missing" |
| **请求被拒绝** | [Coding Plan 上游](#coding-plan-keys)未获准通过网关使用。 | 403 |

这样的上游照样参与路由：如果它在匹配的上游中排在最前，请求会直接失败，不会转到下面的上游。故障转移不会绕过这个检查：网关会在联系上游之前拒绝请求。这类上游也不会被选为转移目标。请修好它，或者停用它。

## 测试和删除 {#test-and-delete}

**测试**检查[上游](#upstreams)已保存的接口地址、密钥、模型和协议能否一起正常工作。测试的始终是已保存的设置，改动后要先保存。

1. 在上游列表或上游编辑页的页头点**测试**。网关先检查已保存配置的连接，应看到**连接可用**。完整请求地址没有模型列表可查，会跳过这一步。
2. 选择或输入模型名，点**运行测试**。网关使用已存的凭证发送一次很小的生成请求，应看到**模型可用**。服务商可能对这次请求计费。

模型测试在上游允许 OpenViking 工具时会带上这些工具，reasoning effort 使用模型默认值。各种结果的含义见[上游测试](../api/25-gateway.md#upstream-tests)。

以下情况不能测试：

- 没有写权限，这时**测试**按钮不显示；
- 上游设为**每个客户端自带 API Key**，网关没有可用于测试的密钥；
- 上游还没保存 API Key。

Coding Plan 上游在勾选**允许通过网关使用这个套餐**之前，仍会阻止模型测试。

**删除**会连同保存的 API Key 和请求头一起删掉上游。有密钥在用的上游不能删除：删除对话框会改为提供**停用**，也可以先吊销这些密钥。

## 导入 OpenViking 模型配置 {#import-openviking-model-settings}

导入把 OpenViking 服务端的 VLM 凭证转成当前账号的上游，省去重新填写，只在嵌入部署中可用。在上游页头点**从 OpenViking 导入**；上游列表还是空的时候，这个按钮叫**使用 OpenViking 的模型配置**。没有设置管理密钥时只有 root（包括本地 dev）能导入；设置了管理密钥时需要先[解锁编辑](06-manage-in-studio.md#unlock-editing)。

结果分三组显示：已导入、需要确认、未导入。

- **需要确认**：Base URL 路径中有一段名为 `coding` 或 `plan`（例如 `/api/coding/v3`）的上游会被标为 [Coding Plan](#coding-plan-keys)。确认服务商条款允许后，勾选**允许通过网关使用这个套餐**才能使用。
- **Azure OpenAI** 凭证（服务商 `azure`，或 LiteLLM 的 `azure/<deployment>`）会导入为完整请求地址的上游，带上配置的 `api_version`，密钥放在 `api-key` 请求头里发送。
- **未导入**：Codex OAuth 凭证、缺少 `api_base` 的 LiteLLM 凭证，以及不使用 OpenAI Chat Completions API 的 LiteLLM 路由。原因见[导入 VLM 配置](../api/25-gateway.md#import-vlm-settings)。

重复导入不会产生重复的上游：

| 按服务端配置刷新 | 保留你在网关里的修改 |
| --- | --- |
| 地址、API Key、请求头、协议、服务商、Coding Plan 标记、**拼接协议接口路径**、**密钥发送方式** | 名称、启用状态、列表位置、模型、别名、上下文窗口、**允许通过网关使用这个套餐**、**失败时改用下一个上游** |

如果你取消了某个导入上游的 Coding Plan 标记，下次导入时会重新标上，在你勾选**允许通过网关使用这个套餐**之前，这个上游的请求都会被拒绝。

## 自定义上游：代理与订阅额度 {#custom-upstreams}

任何兼容这三种 API 之一的服务都能添加为上游，不一定是模型服务商本身。两种常见用法：

- **计费、配额和负载均衡。** 网关不做这些。需要时在网关后面接一层 LiteLLM、new-api 这类服务，把它添加为上游。
- **使用订阅额度。** 客户端不能用订阅账号登录网关，但可以把 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 这类反向代理添加为上游。它把 ChatGPT（Codex）、Claude 等订阅账号包装成 API，例如 Codex 就能经网关使用 ChatGPT 订阅额度。Codex 的这种用法得到了 OpenAI 的认可：OpenAI Codex 负责人 Tibo 曾[公开介绍](https://x.com/thsottiaux/status/2076119366647894371)过用 CLIProxyAPI 接入 Codex 订阅的做法，具体步骤见[使用 ChatGPT 订阅](03-connect-clients.md#codex-chatgpt-subscription)。**其他订阅服务能否这样使用，请自行确认其使用条款。**

添加时服务商选*通用*，然后按[添加上游](#add-an-upstream)操作。

每个字段的 API 名称、默认值和取值范围见[上游设置](13-configuration.md#upstream-settings)。

## 下一步 {#next-steps}

- [签发网关密钥](09-gateway-keys.md#issue-a-key)，选中你的上游。
- [接入客户端](03-connect-clients.md#connect-clients)。
- [创建上下文配置](08-context-profiles.md#context-profiles)，设置召回和保存。
- 请求失败时，见[上游返回错误](12-troubleshooting.md#the-upstream-returned-an-error)。
