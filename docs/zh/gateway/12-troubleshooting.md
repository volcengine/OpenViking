---
description: 根据现象、Studio 标签或错误码，找到 OpenViking 网关问题的原因和解决办法。
---

# OpenViking 网关排障

客户端报错、记忆没有补充或对话没有保存、Studio 标出异常时，都可以从这一页查起。先看三个地方：**概览**标签页上的 **OpenViking** 卡片、筛选为**异常**的**请求日志**标签页，以及 Server 日志（Docker Compose 部署用 `docker compose logs openviking`，独立网关看它自己的输出）。然后在下面的表格里找到对应现象；每一节都能单独阅读，并链接到相关设置。

## 常见现象 {#common-symptoms}

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 开启网关后 Server 随即停止 | 嵌入网关没有通过启动检查。 | [网关无法启动](#the-gateway-does-not-start) |
| Studio 显示一张卡片，看不到网关标签页 | 网关没有开启、OpenViking API 密钥缺失或无效，或者网关连不上 OpenViking。 | [Studio 显示设置卡片](#studio-shows-a-setup-card) |
| “上游”和“上下文配置”标签页只读 | 部署者设置了网关管理密钥。 | [解锁编辑](06-manage-in-studio.md#unlock-editing)；没人记得密钥时，见[忘记网关管理密钥](../guides/22-gateway-operations.md#lost-the-management-key) |
| **无法签发密钥** | 新网关密钥要绑定的 OpenViking API 密钥没有通过校验。 | [签发密钥失败](#issuing-a-key-fails) |
| 客户端收到的错误响应体里带有 `reason` | 网关自己拒绝了请求，大多发生在请求到达服务商之前。 | [客户端收到网关返回的错误](#clients-get-an-error-from-the-gateway) |
| 请求日志中某条请求的状态码为 400 及以上 | 服务商拒绝了请求或调用失败。 | [上游返回错误](#the-upstream-returned-an-error) |
| 某段对话没有召回，也没有保存 | 检测到 OpenViking 插件，网关把召回、保存和工具都让给了插件。 | 正常行为，避免同一份内容被补充、保存两次，见[两者同时使用时](../guides/15-gateway.md#when-both-are-in-use)。 |
| 请求不带记忆 | OpenViking 无法访问或超时、预算用完、没有相关内容等。 | [没有补充记忆](#no-memory-is-added) |
| 请求的**保存**列显示**保存失败** | 结束这一轮的请求没能把它写入 OpenViking：OpenViking 无法访问、超时，或拒绝了写入。 | 网关不重试；OpenViking 恢复后，这段对话的下一轮结束时会补上缺的内容。一直失败时，修复原因。见[OpenViking 中看不到对话](#conversations-do-not-appear-in-openviking)。 |
| 会话里有消息，却一直没有归档或提取出记忆 | 会话没有提交。默认由网关提交时：空闲提交时间还没到；提交一直失败（网关日志中有 `could not commit`，网关每分钟再试一次；被 OpenViking 以 401、403、404 拒绝的不再重试）；或者保存时用的密钥在空闲提交执行之前被吊销或过期，这次提交就不再执行。开启 `openviking_auto_commit` 时由 OpenViking 提交：对话达不到**提交阈值**，而 OpenViking Server 没有开启 `memory.session_auto_commit.enabled`。 | 见[会话出现了，记忆还没有](#conversations-do-not-appear-in-openviking)。 |
| 上下文配置开启了工具，对话里却没有 | 还没有能用工具的请求，加载工具清单失败（下一个能用工具的请求会重试），客户端没有回传完整历史，或者客户端自己接了 OpenViking 工具。 | 在请求日志里查看原因，见[什么时候不提供工具](04-openviking-tools.md#when-tools-are-not-offered)。客户端接了 OpenViking MCP 服务器时出现**客户端已接入 OpenViking 工具**（`tool_name_collision`）是正常的；`tools_unavailable` 在 OpenViking 恢复响应后会自行消失；其他原因修正后开始新对话。 |
| **首次调用缓存命中率**下降，或者概览提示缓存连续未命中 | 记忆无法原样放回、对话换了上游，或者客户端、中转服务改动了请求开头的内容。 | [首次调用缓存命中率下降](#the-first-call-cache-hit-rate-dropped) |
| 长对话被服务商以过长为由拒绝 | 网关不知道模型的实际窗口，压缩得太晚。 | [长对话超出上下文长度](#long-conversations-hit-the-context-limit) |
| 文件导入或下载链接失败 | 没有设置 `public_url` 或设置有误，或者代理没有转发文件相关路径。 | [文件导入或下载失败](#file-imports-or-downloads-fail) |
| 大量 `gateway-…` 会话里只有一句健康检查 | 检查方把健康检查当作普通请求发送，网关按对话处理并保存了它。 | [大量只有一条消息的检查会话](#probe-sessions) |
| 请求被标上了异常名称 | 网关没能完整处理这条请求。 | [降级请求的异常](#issues-on-degraded-requests) |

## 网关无法启动 {#the-gateway-does-not-start}

嵌入网关无法启动时，整个 OpenViking Server 都会停止。请在 Server 日志中找到启动错误（Compose 中用 `docker compose logs openviking`），再对照下表处理。

| 问题（日志原文） | 原因和处理 |
| --- | --- |
| v0.5 数据缺少旧密钥（`holds data encrypted by OpenViking Gateway 0.5`） | 存储目录里有 v0.5 网关加密的数据，但既没有 `OPENVIKING_GATEWAY_ENCRYPTION_KEY`，`storage_path` 下也没有 `encryption.key`。提供原来的密钥，见[迁移](../guides/22-gateway-operations.md#migration)第 5 步。 |
| 已移除的参数或字段（`unrecognized argument --…`、`Extra inputs are not permitted`） | 独立网关启动时用了已移除的 `openviking-gateway` 参数，或者 `gateway.conf` 里还留着它不接受的字段，例如 `enabled`。把这些设置移到 `gateway.conf` 或环境变量中，见[迁移](../guides/22-gateway-operations.md#migration)第 2 步。`ov.conf` 的 `gateway` 段里残留的旧字段只会打印 `Ignoring removed gateway settings`，不会阻止启动。 |
| 管理密钥太短（`management_key must resolve to at least 32 characters`） | [网关管理密钥](../guides/22-gateway-operations.md#gateway-management-key)至少要 32 个字符；用 `$VAR` 引用的环境变量没有设置时，也会报这个错。 |
| 加密设置（`Gateway data is encrypted; configure the encryption settings it was written with`，或加密配置错误） | Server 的 `encryption` 段（嵌入）或 `gateway.conf` 的 `encryption` 块（独立）缺失、不合法，或者加载不了加密根密钥。见[加密指南](../guides/08-encryption.md)。 |
| 存储格式不兼容（`Unsupported gateway schema`） | 存储目录由不兼容的网关版本写入（更旧的版本，或降级前更新的版本）。换一个空的 `storage_path`。 |
| 独立运行缺少 OpenViking 地址（`OpenViking Gateway needs an OpenViking server URL`） | 运行 `openviking-gateway init`，或者设置 `OPENVIKING_GATEWAY_OPENVIKING_URL`。 |
| 独立运行找不到配置文件（`Gateway config file not found`） | `--config` 或 `OPENVIKING_GATEWAY_CONFIG_FILE` 指定的文件不存在。改正路径，或者用 `openviking-gateway init --config <路径>` 生成它。 |
| 独立运行绑定非回环地址（`A publicly bound OpenViking Gateway requires a successful synchronous probe`） | 启动检查必须连上 OpenViking 并确认它使用 `api_key` 认证，否则网关退出。先启动 OpenViking（在容器中要等它就绪），或者绑定 `127.0.0.1`。 |
| OpenViking 处于 Trusted 模式（`OpenViking Gateway does not support trusted authentication`） | 仅独立运行：无论绑定什么地址，启动检查都拒绝 OpenViking 的 Trusted 模式。把 OpenViking Server 改为 `api_key` 认证（`server.auth_mode`），见[启动检查](../guides/22-gateway-operations.md#startup-checks)。 |

## Studio 显示设置卡片 {#studio-shows-a-setup-card}

Studio 无法为你加载网关时，会用一张设置卡片代替网关标签页。卡片标题说明了问题所在：

| 卡片 | 处理 |
| --- | --- |
| **这台 OpenViking 没有开启网关**（404） | 运行 `openviking-server init` → **Update gateway**，或者在 `ov.conf` 中设置 `gateway.enabled: true` 后重启，见[在 Server 中启用](../guides/22-gateway-operations.md#enable-it-in-the-server)。使用 API 密钥的服务端上，root 也可以直接在卡片上点**开启网关**。账号管理员和普通用户看到的卡片只提示联系部署者开启网关。 |
| **先连接 OpenViking**，或者 **OpenViking API 密钥无效**（401） | 点**打开连接设置**，填入当前的 OpenViking API 密钥。 |
| **网关不支持 Trusted 模式**（`trusted_mode_unsupported`） | 把 Server 改为 `api_key` 认证。 |
| **网关连不上 OpenViking**（`openviking_unreachable`） | 只出现在独立网关：检查 `openviking_url`（`gateway.conf` 或 `OPENVIKING_GATEWAY_OPENVIKING_URL`）和网络。 |
| **无法加载 OpenViking 网关** | 其他各种失败。卡片会显示网关返回的提示；点**重试**，再根据提示到本页对应的小节排查。 |

**上游**和**上下文配置**标签页只读不属于设置卡片：这是因为部署者设置了[网关管理密钥](../guides/22-gateway-operations.md#gateway-management-key)（`management_key_required`），而 账号管理员或 root 的 API 密钥并不能解锁编辑。点**输入网关管理密钥**，见[解锁编辑](06-manage-in-studio.md#unlock-editing)。服务端更换管理密钥后（`management_key_invalid`），Studio 会重新锁定；没人记得密钥时，见[忘记网关管理密钥](../guides/22-gateway-operations.md#lost-the-management-key)。

## 签发密钥失败 {#issuing-a-key-fails}

签发[网关密钥](09-gateway-keys.md#issue-a-key)之前，网关会先向 OpenViking 校验要绑定的 OpenViking API 密钥。校验不通过时，**签发网关密钥**对话框会显示原因，括号里是管理 API 返回的 `reason`。

| Studio 中的提示 | 原因和处理 |
| --- | --- |
| 服务端只保存了这个用户 API 密钥的哈希，无法自动读取。请粘贴该用户的用户 API 密钥。（`user_key_unreadable`） | OpenViking Server 只保存了密钥哈希（`encryption.api_key_hashing.enabled`）。在**粘贴用户 API 密钥**中填入该用户自己的密钥。 |
| 这是 Root API 密钥，请改用本账号中某个用户的用户 API 密钥。（`root_key_not_allowed`） | root API 密钥不能绑定到网关密钥，改用某个用户或账号管理员的 API 密钥。本地 dev 模式的 `default/default` 不受此限。 |
| root API 密钥不属于任何用户，请选择这把密钥对应的用户。（`user_required`） | 你以 root 身份登录 Studio，既没有选择用户，也没有粘贴密钥。选择用户，或者粘贴该用户的密钥。 |
| 这个 OpenViking API 密钥属于其他账号。（`other_account`） | 密钥所属的账号不是你在 Studio 中管理的账号。 |
| OpenViking 拒绝了这个密钥。（`openviking_http_401`、`openviking_http_403`） | 密钥不完整、已被重新生成，或者用户已被删除。使用该用户当前的密钥。 |
| OpenViking 无法识别这个密钥所属的用户（`openviking_identity_missing`） | OpenViking 没有返回这个密钥对应的用户。使用本账号中某个用户的密钥。 |
| 网关连不上 OpenViking，无法校验这个密钥。（`openviking_unavailable`、`openviking_timeout`） | 网关访问不到 OpenViking；独立网关检查 `openviking_url`。 |
| OpenViking 版本低于网关的要求。（`openviking_version_mismatch`） | 仅独立网关：OpenViking Server 低于 `min_server_version`（0.4.16），请升级。从源码安装、没有版本标签的服务可能报告 `0.1.dev123` 这样的开发版本号；请安装正式版本，或者把 `min_server_version` 改成与之匹配的值。 |
| 没有执行此操作的权限。（`forbidden`） | 粘贴的 OpenViking API 密钥不属于对话框中选中的用户，例如管理员粘贴了自己的密钥，而不是所选用户的。请粘贴所选用户自己的密钥，或者改选密钥所属的用户。普通用户粘贴的密钥不是自己的，也会报这个错。 |
| 这个用户已不在本账号中，请重新选择。（`unknown_user`） | 对话框打开期间，所选用户被移出了本账号。`unknown_policy` 和 `unknown_upstream` 同理，分别表示所选的上下文配置或上游已被删除。刷新后重新选择。 |

## 客户端收到网关返回的错误 {#clients-get-an-error-from-the-gateway}

网关在转发每个客户端请求之前，会先检查网关密钥、模型和是否有匹配的上游。网关自己产生的错误带有 JSON 响应体 `{"reason": ..., "detail": ..., "request_id": ...}`，全部原因见[模型路由的错误](../api/25-gateway.md#model-route-errors)。这些请求都会以同样的原因（`error_reason`）记入请求日志，只是默认的 store 输出无法保存密钥从未确认过的请求（见[请求日志](10-overview-and-requests.md#requests)）。服务商自己返回的错误见[上游返回错误](#the-upstream-returned-an-error)。

| 状态码和原因 | 原因和处理 |
| --- | --- |
| 401 `gateway_key_invalid` | 客户端没有发送网关密钥，发送了已吊销的密钥或服务商的 API Key，或者用户的 OpenViking API 密钥重新生成后，网关删除了这把密钥。检查客户端实际发送的密钥，必要时[重新签发](09-gateway-keys.md#issue-a-key)。 |
| 401 `openviking_key_invalid` | OpenViking 拒绝了客户端发送的 OpenViking API 密钥，例如密钥已重新生成。请使用用户当前的 OpenViking API 密钥。 |
| 402 `openviking_not_ordered`，403 `openviking_forbidden` | 网关检查密钥时，OpenViking 拒绝了这把 OpenViking 密钥（或网关密钥背后的 OpenViking 密钥），例如服务未下单；请求不会转发。请恢复服务订购或密钥权限。 |
| 429 `openviking_rate_limited`，503 `openviking_unavailable`，503 `openviking_timeout`，`openviking_error` | 使用 OpenViking 密钥的第一个请求无法确认：OpenViking 对检查限流、无法访问、5 秒内没有应答或返回了错误。稍后重试，并检查 OpenViking。网关已经认识的密钥不会因此被拒绝，它的请求会带着 `revocation_check_unavailable` 继续处理。 |
| 403 `oauth_credential_unsupported` | 客户端发送了 Claude 订阅令牌，例如 Claude Code 用订阅账号登录且没有设置 `ANTHROPIC_AUTH_TOKEN`；或者上游保存的就是订阅令牌。请改用 API Key。 |
| 403 `model_not_allowed` | 模型不在密钥[允许的模型](09-gateway-keys.md#allowed-models)范围内。签发一把允许这个模型的密钥。 |
| 400 `model_missing`、415 `compressed_body_unsupported` | 只出现在限定了模型的密钥上：请求体必须写明模型，且不能经过压缩编码。 |
| 404 `upstream_endpoint_mismatch` | 密钥绑定的上游关闭了**拼接协议接口路径**（见[直接发往完整请求地址](07-upstreams.md#exact-endpoint)），只接受该协议的接口地址，而客户端调用了别的路径，例如 `/v1/models`。 |
| 404 `no_matching_upstream` | 密钥绑定的已启用上游中，没有一个使用客户端调用的 API 并提供所请求的模型。检查上游的协议、模型和别名、是否启用，以及密钥绑定了哪些上游。 |
| 400 `peer_invalid` | 请求的 Peer 不是合法的 Peer ID，例如含有 `/` 或空格。见[按 Peer 区分记忆](03-connect-clients.md#peer)。 |
| 400 `context_override_invalid`、403 `context_override_not_allowed` | `X-OpenViking-Context` 不是合法的配置覆盖，或者密钥的上下文配置不接受覆盖。`detail` 会说明是哪一种。 |
| 503 `secret_seal_failed`、400 `secret_seal_invalid_request`、502 `secret_unseal_failed` | 密钥的上下文配置打开了**封存密钥**，而封存无法完成。503：OpenViking 版本过旧或不可达，或者封存调用失败。400：请求本身无法封存（文本过大、请求体经过压缩或无法解析、工具调用无法启封），`detail` 写明是哪一种。502：回复中的工具调用无法启封。未封存的内容没有发给模型。排除原因，或者关闭**封存密钥**，见[无法封存时](14-seal-secrets.md#when-sealing-cannot-be-done)。 |
| 403 `upstream_url_not_allowed` | `X-OpenViking-Upstream-URL` 与密钥绑定的任何上游的 Base URL 都不相同。见[按请求指定上游](07-upstreams.md#upstream-url-header)。 |
| 401 `upstream_key_missing` | 上游要求每个客户端在 `X-OpenViking-Upstream-Key` 中自带 API Key，或者由网关保管 API Key 的上游没有填写。见[凭证](07-upstreams.md#credentials)。 |
| 403 `coding_plan_disabled` | 上游被标记为 [Coding Plan 密钥](07-upstreams.md#coding-plan-keys)。改用模型 API Key，或者有意勾选**允许通过网关使用这个套餐**。 |
| 403 `policy_unavailable` | 密钥绑定的上下文配置已不存在。用现有的上下文配置重新签发密钥。 |
| 404 `response_unknown`、403 `response_upstream_disallowed` | 查询的 Responses 响应不是这把密钥创建的，或者创建它的上游已停用、不再绑定到这把密钥。 |
| 413 `body_too_large` | 请求体超过了 `max_body_bytes`（见[请求大小上限](05-long-conversations.md#side-effects)），或者超过了代理自己的上限。 |
| 426 | 对 Responses API 发起了 WebSocket 连接。这是预期行为，Codex 会改用 HTTP。 |
| 503 `gateway_overloaded` | 网关进程正在处理的模型请求已达 `max_inflight_requests`。请求没有发给服务商；按 `Retry-After` 稍后重试，或增加副本。见[扩展](../guides/22-gateway-operations.md#scaling)。 |
| 503 `store_unavailable` | 网关在鉴权或路由时状态存储出错。请求没有发给服务商；按 `Retry-After` 稍后重试。见 [Redis 不可用](#redis-unavailable)。 |
| 500 `internal_error` | 网关意外出错。调用栈在网关日志里；请求记录带有与响应相同的 `request_id`。 |
| 504 `upstream_timeout` | 服务商没有在 `upstream_timeout_seconds` 内开始回复，或者非流式回复中途这么久没有数据。检查服务商状态；对回答前思考很久的模型，可以调大 `upstream_timeout_seconds`。 |
| 502 `upstream_unreachable` | 网关连不上服务商：地址无法解析、没有服务接受连接，或者 TLS 失败。检查上游的 Base URL，并在上游上点**测试**（见[测试和删除](07-upstreams.md#test-and-delete)）。 |
| 502 `upstream_disconnected` | 服务商或通往它的代理在回复完成前关闭了连接。重试；如果一直出现，检查服务商和中间的代理。 |

"Hidden tool request timed out"（504 `tool_loop_timeout`）和其他 `tool_*` 原因发生在调用服务商之后，见[失败处理](04-openviking-tools.md#failure-handling)。

已经开始的流式回复不会因为时间长被切断，只有服务商超过 `upstream_timeout_seconds` 没有发送任何数据、断开连接，或者使用 OpenViking 工具的请求用完了工具**总时长**时才会中断。这时 HTTP 状态码已经是 200，所以网关用一条当前 API 的错误事件结束流：Chat Completions 和 Anthropic Messages 是类型为原因（例如 `upstream_timeout`）的 `error`，Responses 是 `response.failed`；消息开头是原因。使用 OpenViking 工具的请求收到的是工具循环的错误事件，用完**总时长**时为 "Hidden tool request timed out"。服务商停在一个事件的中间，或者停在回复的最后一个事件之后时，无法再追加事件，连接会直接断开。请求记录在 `stream_error` 中保留原因。服务商自己在流中发送的错误事件会原样转发，记录中标为 `stream_error: upstream_event`，并带上服务商的错误码。

## 上游返回错误 {#the-upstream-returned-an-error}

上游错误是服务商自己返回的错误。网关把它交给客户端时，**请求日志**标签页中那一行的 HTTP 状态码为 400 及以上，详情里写着**上游返回了 HTTP …，客户端收到了这个错误。**服务商的错误原样返回客户端。

开启[故障转移](07-upstreams.md#failover)后，客户端响应开始前符合条件的故障可以让请求转到另一个上游。这一行标为**已转移**，状态列显示最终响应；展开后可看到每次离开的上游和原因。如果仍然失败，检查最后一个上游的开关、目标保存的 API Key 和 Coding Plan 设置，以及故障是否符合触发条件。超时从不转移，已经开始的响应也不能切换上游。

常见原因有 API Key 填错或过期、服务商不认识这个模型名、触发限流或额度用完、对话超出了模型的上下文窗口，或者服务商故障。在[上游](07-upstreams.md#test-and-delete)上点**测试**，再和客户端收到的错误对照。上下文长度相关的错误见[长对话超出上下文长度](#long-conversations-hit-the-context-limit)。

## OpenViking 异常 {#openviking-is-degraded}

“概览”标签页上的 **OpenViking** 卡片显示网关最近一次检查 OpenViking 的结果。**已连接**表示正常，其他状态如下：

- **启动中**：网关还没完成第一次检查。嵌入网关每秒检查一次，直到 OpenViking 启动。稍后刷新即可。
- **异常**：最近一次检查失败，卡片会写明原因：

| 原因 | 处理 |
| --- | --- |
| OpenViking 无法访问或响应超时（`openviking_unavailable`） | OpenViking 没有运行或无法访问。独立网关检查 `openviking_url` 和网络。 |
| OpenViking 响应超时（`openviking_timeout`） | OpenViking 接受了连接，但在超时前没有应答。检查它的负载和服务端日志。 |
| OpenViking 返回了 HTTP …（`openviking_http_<status>`），或 OpenViking 报告了错误 …（`openviking_<CODE>`） | OpenViking 返回了错误。查看 OpenViking Server 的日志。 |
| `trusted_mode_unsupported` | OpenViking 使用 Trusted 模式。把它改为 `api_key` 认证。 |

OpenViking 异常期间，请求照常发给模型，只是不带记忆，结束的轮次保存失败；OpenViking 恢复后，每段对话的下一轮结束时补上缺的内容。请求会立即跳过召回、用户画像和对网关已知密钥的检查，原因与卡片上的相同，不再等待 OpenViking。网关会以逐渐拉长的间隔重新检查，最长间隔为 `health_interval_seconds`（默认 60 秒）。

健康检查比较粗：两次检查之间，每个请求仍会等每次 OpenViking 调用各自的超时（密钥检查 5 秒，召回为配置中的**超时时间**）。OpenViking 卡住而不是拒绝连接时，有两项设置可以限制等待：

- `openviking_budget_seconds` 给每个请求一个从到达时开始计算的截止时间，覆盖密钥检查、召回、用户画像和工具列表。时间用完后，请求不再等剩下的调用，按下文的原因继续处理。网关还没见过的密钥离开 OpenViking 无法确认，所以它的第一个请求在时间用完时收到 503 `openviking_timeout`。
- `openviking_breaker_failures` 在某个账号的 OpenViking 调用连续这么多次没有应答（超时、连接错误、HTTP 5xx 或 429）后，暂停调用。在 `openviking_breaker_seconds`（默认 30 秒）内，这个账号的请求立即跳过密钥检查、召回、用户画像和工具，不带记忆发给模型，原因为 `openviking_circuit_open`；之后由一次试探调用决定是否恢复。拒绝（401、402、403）和不存在的应答不计数。保存一轮和其他调用一样计数；暂停期间结束的轮次不写入，保存失败，原因为 `openviking_circuit_open`。[状态行](../guides/22-gateway-operations.md#status-line)以 `openviking.open_circuits` 报告暂停中的账号数。

两项默认都关闭；见[配置](13-configuration.md#gateway-fields)。

## 没有补充记忆 {#no-memory-is-added}

[召回](08-context-profiles.md#recall-memory)会在每条新的用户消息到达时检索 OpenViking，把找到的内容补充进去；没有补充时，请求日志会写明原因。先在**请求日志**标签页里找到这个请求。找不到，说明客户端没有经过网关，或者请求被网关拒绝了（见[客户端收到网关返回的错误](#clients-get-an-error-from-the-gateway)）。找到后展开它，查看详情中的**召回**：

| 召回结果 | 含义 | 处理 |
| --- | --- | --- |
| **没有找到相关内容**（`empty`） | 新用户通常如此。对话提交、OpenViking 提取之后才会有记忆。 | 继续使用即可；一直没有记忆时，见[OpenViking 中看不到对话](#conversations-do-not-appear-in-openviking)。 |
| **召回已关闭或预算已用完**（`disabled`） | 上下文配置关闭了召回，当前上下文窗口剩下的召回预算不足 64 token，或者消息短于 3 个字符。 | 召回被关闭时，在上下文配置中打开。 |
| **剩余预算不足，未补充记忆**（`budget`） | 这条消息的召回预算扣掉记忆块的包装后，留给检索结果的不足 64 token，所以没有检索。可能是这段对话快用完了**单个上下文窗口预算**（进入下一个上下文窗口后重新计算，例如压缩之后），也可能是**单条消息预算**设得太低，接近 64 token 的下限。 | **单条消息预算**接近下限时，调大它。 |
| **OpenViking 无法访问或响应超时**（`openviking_unavailable`）、**OpenViking 响应超时**（`openviking_timeout`）、**召回超时**（`recall_timeout`） | 检索没有完成。 | 查看 OpenViking 卡片（见[OpenViking 异常](#openviking-is-degraded)）。OpenViking 在运行但响应慢时，调长**超时时间**。 |
| **分配给 OpenViking 调用的时间已用完**（`openviking_budget_exhausted`） | 这个请求之前的 OpenViking 调用用完了 `openviking_budget_seconds`，检索没有运行或被截断。 | 查明 OpenViking 为什么慢；如果设得太紧，调大 `openviking_budget_seconds`。 |
| **OpenViking 对这个账号持续无响应，暂时跳过**（`openviking_circuit_open`） | 这个账号最近的调用都没有应答，网关暂时跳过了 OpenViking。 | 查看 OpenViking 卡片和服务端；试探调用成功后会自动恢复。 |
| **OpenViking 拒绝了这个密钥**（`openviking_http_401`） | 用户的 OpenViking 密钥已失效。 | 用当前的密钥签发新的网关密钥，见[用户的 OpenViking API 密钥变了](09-gateway-keys.md#when-the-openviking-key-changes)。 |
| **OpenViking 返回了 HTTP …**（`openviking_http_<status>`）或 **OpenViking 报告了错误 …**（`openviking_<CODE>`） | 检索在 OpenViking 内部失败。OpenViking Server 低于 `min_server_version` 时也可能这样失败。 | 查看 OpenViking Server 的日志。 |
| **检测到 OpenViking 插件**（`plugin_present`） | 网关发现了 OpenViking 插件，让出了这段对话。 | 正常行为，见[两者同时使用时](../guides/15-gateway.md#when-both-are-in-use)。 |
| **类型**不是**新消息** | 工具步骤、辅助请求和子 Agent 请求从不检索，它们放回之前的消息得到的记忆。 | 无需处理，见[请求类型](10-overview-and-requests.md#request-types)。 |

检索失败的消息之后也不会补上记忆；下一条消息会重新检索。

## OpenViking 中看不到对话 {#conversations-do-not-appear-in-openviking}

[保存](08-context-profiles.md#save-conversations)会在每一轮的回复结束时，把这一轮写进名为 `gateway-…` 的 OpenViking 会话，会话属于网关密钥背后的 OpenViking 用户。预期中的某一轮没有出现时，对照下表：

| 看到的情况 | 原因 | 处理 |
| --- | --- | --- |
| 缺少最新的一轮 | 这一轮还没有结束：回复把这一轮交给了客户端执行工具，这一轮在客户端的下一个请求里继续；或者回复没有正常结束，例如流式回复中断或客户端中途断开。 | 一轮结束时才会保存；没有正常结束的回复，由下一轮结束时随历史一起写入。 |
| **保存**列显示**已关闭** | 上下文配置不保存对话。 | 在上下文配置中打开保存；修改只对新对话生效（见[修改何时生效](06-manage-in-studio.md#when-changes-take-effect)）。 |
| **保存**列显示**保存失败**（`failed`） | 结束这一轮的请求写入 OpenViking 失败或超过 30 秒，展开的行会显示原因（见[保存状态](10-overview-and-requests.md#saving-status)）。网关不重试。 | 修复原因，例如让 OpenViking 恢复访问；原因为 `openviking_http_402` 或 `openviking_http_429` 时，检查 OpenViking 账号的订购或限流；原因为 `openviking_http_401` 时，用用户当前的 OpenViking 密钥签发新的网关密钥，见[用户的 OpenViking API 密钥变了](09-gateway-keys.md#when-the-openviking-key-changes)；原因为 `save_timeout` 或 `openviking_timeout` 时，检查 OpenViking 的负载。之后这段对话的下一轮结束时，网关会把缺的内容一起写入，前提是客户端原样发回了历史；没有下一轮时，失败的这一轮不会保存。 |
| 每一轮都失败，原因为 `openviking_http_400` | 修改 `capture_memory_types` 后，其中有 OpenViking 不认识或已停用的记忆类型，OpenViking 拒绝创建会话。 | 在配置中改正名称，再开始新的对话；进行中的对话保留原来的设置（见[保存对话](13-configuration.md#profile-saving)）。 |
| **检测到 OpenViking 插件**（`plugin_present`） | 检测到 OpenViking 插件的对话，网关不保存任何内容。 | 正常行为；同一个客户端在插件和网关之间二选一。 |
| 同一条用户消息出现两次，或者有两个版本的回答 | 客户端重新生成或编辑了回答、自己压缩了历史，网关从这一轮最新的用户消息开始继续写入同一个会话；之前写入的版本保留。一次写入的响应丢失时，下一轮也会把这些消息再写一次。 | 正常行为，见[对话什么时候保存](01-how-it-works.md#when-conversations-are-saved)。 |
| 会话里只有部分对话 | 有人用了**重新同步对话…**（`manual_reset`），或者网关丢失了这段对话的保存进度时，下一轮结束时完整历史写入新的 `gateway-…` 会话，之前的轮次留在旧会话里。对话也可能在更早版本的网关中换过会话（例如原因为 `history_changed`）。 | 到旧会话里找，见[保存状态](10-overview-and-requests.md#saving-status)。 |
| 完全看不到 `gateway-…` 会话 | 你查看时用的 OpenViking 用户，不是网关密钥背后的那个用户。 | 换成那个用户查看。 |
| 会话出现了，记忆还没有 | OpenViking 在提交之后才在后台提取记忆。默认由网关提交：待提交内容达到**提交阈值**的一轮结束时立即提交；否则要等最后一轮结束后的**空闲提交时间**（默认 1800 秒），网关在这期间重启只会让这次提交晚一两分钟。一直没有提交时，可能是提交失败，网关日志中会有 `could not commit` 警告及原因，网关每分钟再试一次，被 OpenViking 以 401、403、404 拒绝的不再重试；也可能是保存时用的密钥在空闲提交执行之前被吊销或过期，提交时找不到这份密钥记录，就不再执行。开启 `openviking_auto_commit` 时由 OpenViking 提交，空闲提交只在 Server 开启 `memory.session_auto_commit.enabled` 时发生，最早也要 300 秒；Server 使用本地扫描（`local` 后端）时，最多再晚一个 `check_interval_seconds`（默认 600 秒）。 | 等提交和提取完成。提交失败时，修复日志中的原因；密钥被吊销或过期时，这段对话的下一轮结束后会重新计时。开启 `openviking_auto_commit` 时，在 Server 的 `ov.conf` 中设置 `memory.session_auto_commit.enabled: true` 并重启 Server。见[保存对话](08-context-profiles.md#save-conversations)。 |

## 大量只有一条消息的检查会话 {#probe-sessions}

OpenViking 里堆满了 `gateway-…` 会话，每个里面只有一句很短的问答，例如 `Reply with one word: ok` → `ok`，说明有一次健康检查被当作普通请求经过了网关。每次检查都会被记成**新消息**、检索记忆、开一个会话，并像对话一样保存和提取，结果用户的记忆一无所获，token 和会话却不断累积。

先找出检查来源：在**请求日志**中筛选**新消息**，搜索检查文本，这些记录上的密钥和模型指向了检查方；每隔几秒或几分钟一次的请求，通常来自负载均衡、编排器或 Agent 平台，而不是某个人。然后按优先顺序处理：

1. 让检查方只在健康检查请求上携带 `X-OpenViking-Task: health`，网关就会按[辅助请求](10-overview-and-requests.md#request-types)处理，什么都不保存。见[让健康检查不写入记忆](03-connect-clients.md#health-probes)。
2. 如果检查文本是一段网关还不认识的固定提示，把它作为整条消息规则加进 `client_rules.auxiliary_patterns`（见[客户端规则](13-configuration.md#client-rules)）。
3. 如果这次检查根本不需要模型回答，把它指向一个便宜的上游或不经过网关的接口。

已经保存的会话不会自动消失；不需要的话可以在 OpenViking 中删除。

## 首次调用缓存命中率下降 {#the-first-call-cache-hit-rate-dropped}

“概览”标签页上的**首次调用缓存命中率**，是每条新用户消息的第一次模型调用中，命中服务商[提示词缓存](01-how-it-works.md#replay)的输入 token 所占的比例。正常情况下它接近不经过网关时服务商能达到的水平，所以先和这个水平比较，再看最近请求上标出的异常和概览上的提示：

| 看到的情况 | 原因 | 处理 |
| --- | --- | --- |
| **记忆记录缺失**（`missing_injection_record`） | 网关存储丢失、从旧备份恢复，或者记录已过期，之前补充的记忆无法放回。 | 无需处理，进行中的对话在一次未命中之后就会恢复。 |
| **上游已切换**（`upstream_changed`） | 原上游被停用、未绑定当前密钥、与 `X-OpenViking-Upstream-URL` 不符，或不再提供这个模型；也可能是上游故障后触发[故障转移](07-upstreams.md#failover)，这次请求改用了其他上游。 | 恢复原上游或密钥绑定。发生故障转移时，查看请求详情中的**已转移**信息并修复原上游；后续轮次仍先尝试它，因此失败和缓存未命中可能反复出现。 |
| **缓存参数有变化**（`ark_cache_parameters_changed`） | 在火山方舟或 BytePlus 方舟上，客户端在同一段对话里改变了模型、思考模式、采样参数、系统提示词或工具。 | 在同一段对话里保持这些参数不变。 |
| 没有标出异常 | 客户端本身可能每轮都在改动之前的消息或系统提示词，例如插入当前时间，网关无法修正。每次压缩、模型每次开启新的上下文窗口，也都会造成一次未命中，这是预期内的。 | 检查客户端的系统提示词里有没有每次都变的内容。 |
| **有 … 段长对话连续没有命中提示词缓存**，或者命中率一直是 0%，而服务商或中转服务后台的缓存记录有命中 | 上游没有把缓存用量传回网关，例如中转服务转换协议时丢掉了缓存字段。网关读取 `cache_read_input_tokens`、`prompt_tokens_details.cached_tokens`、`input_tokens_details.cached_tokens`、`prompt_cache_hit_tokens` 等常见字段。 | 让中转服务把缓存用量原样传回。 |
| 同上，或者提示**上游 … 最近没有返回过缓存命中**，而服务商后台也没有命中 | 根本没有用上缓存。 | 检查服务商是否支持提示词缓存、Anthropic 客户端是否设置了 `cache_control`，以及中转服务是否在多个账号或渠道之间轮换。 |

## 长对话超出上下文长度 {#long-conversations-hit-the-context-limit}

[压缩](05-long-conversations.md#long-conversations)会在长对话占满模型上下文窗口之前，用一份摘要替换较早的历史。服务商仍以对话过长为由拒绝请求时，通常是下面三种原因之一：

| 原因 | 处理 |
| --- | --- |
| 网关不知道模型的窗口大小：上游的**上下文窗口**里没有这个模型，上下文配置也没有设置**默认上下文窗口**，网关就按默认的 1,000,000 token 计算，对窗口更小的模型压缩得太晚。 | 补上模型的窗口大小，见[设置模型的上下文窗口](05-long-conversations.md#context-window)。 |
| 对话所用的上下文配置关闭了压缩。 | 打开压缩；修改上下文配置只对新对话生效（见[修改何时生效](06-manage-in-studio.md#when-changes-take-effect)）。 |
| 压缩失败。请求详情会显示**压缩失败**及下表中的某个原因。 | 见下表。 |

| 原因 | 说明和处理 |
| --- | --- |
| `summary_incomplete` | 摘要回复没有正常结束，通常是碰到了长度上限。调大**摘要长度上限**。 |
| `summary_http_<status>` | 已尝试符合条件的[故障转移](07-upstreams.md#failover)后，摘要请求仍被拒绝，可能来自上游，也可能是网关在发送前就拦下了（没有上游 API Key，或 Coding Plan 检查不通过）。检查上游的 API Key、模型和 Coding Plan 设置。状态码为 400 时，网关已经去掉额外的输出余量重试过一次。 |
| `summary_unavailable` | 上游无法访问、超时（`upstream_timeout_seconds`），或者返回的不是 JSON。 |
| `summary_tool_call`、`summary_empty` | 模型调用了工具，或者没有返回文本，而不是写出摘要。 |
| `cut_not_found` | 客户端最新的消息和网关存下的历史对不上，网关无法确定截断点。通常是暂时的。 |
| `summary_failed` | 意外的内部错误。在网关日志里查找 "OpenViking Gateway summary failed"。 |
| `still_over_threshold` | 摘要已经写好并保留，但用量仍达到**压缩时机**：系统提示词、工具和摘要本身就占满了大部分窗口。调小**摘要长度上限**，或者检查模型的上下文窗口设置。 |
| `backoff` | 这段对话不到 60 秒前压缩失败过，这次请求跳过了压缩。原因见之前那次请求。 |

除 `still_over_threshold` 外，其他原因下这次请求都发送了完整历史。无论哪种原因，网关都会等 60 秒再尝试压缩这段对话。这些请求在请求列表中都显示为降级（`compaction_failed`）。

## 文件导入或下载失败 {#file-imports-or-downloads-fail}

[导入文件](04-openviking-tools.md#import-files-and-skills)时，网关会在自己的[对外地址](../guides/22-gateway-operations.md#public-address)上给客户端生成上传和下载链接。对照看到的错误处理：

| 错误 | 处理 |
| --- | --- |
| "Set gateway.public_url for client uploads and downloads" | 把 `public_url` 设为客户端能访问的地址，或者把 `mcp_file_links` 设为 `direct`。 |
| 上传或下载链接无法访问或返回 404 | 确认 `public_url` 不是旧的 `:1935` 地址，也没有以 `/gateway` 结尾，并且代理像其他路径一样转发 `/gateway/uploads` 和 `/gateway/downloads`。`mcp_file_links` 设为 `direct` 时，改查 Server 的 `OPENVIKING_PUBLIC_BASE_URL`。 |
| 413 "Upload exceeds configured body limit" | 文件超过了 `max_body_bytes` 或代理的上限。 |
| 502 "OpenViking upload is unavailable" 或 "OpenViking download is unavailable" | 网关连不上 OpenViking Server。 |
| 模型没有导入工具 | OpenViking 服务没有提供该工具，上下文配置没有勾选，或者当前请求不能使用网关工具。检查工具清单和请求详情。 |

## 降级请求的异常 {#issues-on-degraded-requests}

降级请求是网关没能完整处理的请求，“请求日志”和“概览”标签页会把它标出来。Studio 显示异常名称，括号里是管理 API 中对应的值：

| 异常 | 发生了什么 | 怎么处理 |
| --- | --- | --- |
| 记忆不可用（`memory_store_failure`） | 网关无法读写自己的存储，或者该用户的网关数据刚被删除。请求不带记忆发给了模型；Claude 对话中之前的思考内容被去掉。 | 检查磁盘空间、权限和网关日志。刚[删除过该用户的网关数据](09-gateway-keys.md#delete-a-users-gateway-data)时出现属于正常。 |
| 准备超时（`prepare_timeout`） | 补充记忆的时间超过了 `prepare_timeout_seconds`，例如 OpenViking 或状态存储响应慢。请求不带记忆发给了模型；Claude 对话中之前的思考内容被去掉。 | 检查 OpenViking 和状态存储。Studio 按代码显示这个问题。 |
| 原样转发（`unsafe_json`） | 请求中有无法精确重新编码的数字或重复的键，网关逐字节原样转发，没有补充记忆。 | 通常只与某个客户端有关，网关这边无需调整。 |
| 上游已切换（`upstream_changed`） | 原上游无法再服务这个对话，或上游故障触发了[故障转移](07-upstreams.md#failover)。这次切换造成一次缓存未命中，并去掉之前的 Claude 思考内容。 | 恢复原上游或密钥绑定，或接受切换。故障转移保留原会话绑定，后续轮次仍会尝试原上游，直到它恢复或被停用。 |
| 记忆记录缺失（`missing_injection_record`） | Claude 对话中，之前补充的记忆已经没有记录，之前的思考内容被去掉一次。 | 存储丢失后，或者在很久以前的对话里出现，都在预期之内。反复出现时，开始新对话。 |
| 检测到 OpenViking 插件（`plugin_present`） | 检测到 OpenViking 插件，这段对话不再使用网关记忆。 | 使用插件时出现属于正常。同一个客户端在插件和网关之间二选一。 |
| 缓存参数有变化（`ark_cache_parameters_changed`） | 在火山方舟或 BytePlus 方舟上，影响缓存的参数与对话的第一个请求不同，提示词缓存很可能没有命中。 | 在同一段对话里保持模型、思考模式、采样参数、系统提示词和工具不变。 |
| 工具历史无法继续使用（`hidden_tool_history_unavailable`） | Claude 对话用过 OpenViking 工具，但当前请求不能使用这些工具，之前的思考内容已被去掉。 | 查看请求详情中的工具停用原因，恢复原设置，或者开始新对话。 |
| OpenViking 工具调用失败（`hidden_tool_loop_failed`） | 模型使用 OpenViking 工具时未能完成回答，客户端收到错误。 | 见[失败处理](04-openviking-tools.md#failure-handling)。 |
| 模型未返回回答（`hidden_reply_without_anchor`） | 模型在这次请求中使用了 OpenViking 工具，但没有返回可用于继续对话的内容。客户端仍收到了回复，但下一轮无法沿用这次工具调用的结果。 | 重试本次提问，或开始一段新对话。 |
| 回复未保存（`capture_parse_failure`） | 流式回复无法解析，这次请求没有保存这一轮，客户端不受影响。 | 无需处理。客户端在下一轮发回这条回复时，它随下一轮一起保存。 |
| 压缩失败（`compaction_failed`） | 对话已到压缩时机，但压缩失败，或因最近一次失败而跳过，通常发送了完整历史。 | 见[长对话超出上下文长度](#long-conversations-hit-the-context-limit)。 |
| 密钥未校验（`revocation_check_unavailable`） | OpenViking 无法确认这把网关密钥，请求在没有检查是否已吊销的情况下照常处理。 | 检查 OpenViking 是否可达、运行是否正常。 |

## Redis 不可用 {#redis-unavailable}

启动在 Redis PING 处失败时，检查 `storage.redis.endpoints`、TLS 信任链和密码环境变量；官方镜像之外需要安装 `openviking[expiry]`。运行时状态存储（Redis 或 SQLite）出故障期间，需要它来鉴权或路由的请求收到 503 `store_unavailable`，带 `Retry-After: 1` 和 `X-OpenViking-Upstream-Attempted: 0`；已经过了这一步的请求不带记忆发给模型（`memory_store_failure`）。请查看 stderr。OpenViking 拒绝的密钥仍然收到 401、402 或 403。每条 Redis 命令连同等待空闲连接的时间最长 `connect_timeout_ms + command_timeout_ms`，所以不再响应的 Redis 会让请求在这段时间内失败，而不是一直排队。运行时 Redis 故障期间 `/health` 仍返回健康，不代表 Redis 连接正常。ACL 和超时配置见[存储后端](13-configuration.md#storage)，持久化配置见 [Redis 内存策略](../guides/22-gateway-operations.md#redis-memory-policy)。

## 下一步 {#next-steps}

- [网关概览与请求日志](10-overview-and-requests.md#requests)：了解请求日志中每一列、每个标签和每种保存状态的含义。
- [观测](../guides/22-gateway-operations.md#monitoring)：用 `/health` 检查存活，通过管理 API 查看网关状态，在用户发现问题之前先察觉。
- [配置参考](13-configuration.md#gateway-fields)：查找本页提到的 `max_body_bytes`、`public_url`、`min_server_version` 等字段。
