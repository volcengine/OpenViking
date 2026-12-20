---
description: OpenViking 网关存储什么、谁能访问、服务商能看到什么，以及数据如何保留、删除和备份。
---

# OpenViking 网关安全与数据

本页写给审批网关部署的运维和安全评审人员，也写给想知道网关保存了自己哪些数据的用户。会话和记忆始终保存在 OpenViking 中，按 OpenViking 自己的规则管理；网关默认在本地 SQLite 中、也可以在配置的 Redis 后端中保存自身配置、让对话继续所需的状态，以及只含元数据的请求日志。下面每一节回答一个评审问题，都可以单独链接。

## 按用户隔离 {#isolation-by-user}

每把[网关密钥](../guides/15-gateway.md#key-terms)绑定一位 OpenViking 用户。网关用这位用户自己的 OpenViking 密钥检索记忆、保存对话和调用工具，所以能做的事不会超出用户本人的权限。各用户的对话状态互相隔离。设置 `tenancy: key` 后，即使账号和用户身份相同，不同 OpenViking 密钥也有独立分区；轮换密钥会进入新分区。

## 网关存储什么 {#what-the-gateway-stores}

默认数据保存在 `storage_path`（默认 `~/.openviking/gateway`）下的两个 SQLite 数据库里。两个存储后端都可以分别改用 [Redis](13-configuration.md#storage)：

| 文件 | 内容 |
| --- | --- |
| `management.sqlite3`（或 Redis management） | 上游、上下文配置、网关密钥、使用默认 `store` sink 时的请求日志，以及每个 Responses 响应由哪个上游创建 |
| `kernel.sqlite3`（或 Redis kernel） | 每段对话的状态：补充到消息中的记忆原文、OpenViking 工具的往返记录及其结果、摘要、开启**补全推理内容回传**时模型回复的推理内容，以及保存进度（对话写入的 OpenViking 会话 ID、上次写到的消息位置、每条用户消息所属 Peer 的哈希映射，以及等待中的空闲提交的到期时间和要使用的密钥记录 ID，不含对话文本） |

其中有些属于敏感数据：

- `management.sqlite3` 存有上游 API Key、请求头的值，以及网关密钥绑定的 OpenViking 密钥。网关密钥本身只存哈希和一段短前缀。
- `kernel.sqlite3` 逐字保存记忆原文，因为网关要靠它把之前几轮补充的内容[原样放回](01-how-it-works.md#replay)。它不保存待写入的对话文本：一轮由结束它的那个请求直接写入 OpenViking。
- 默认由网关执行[空闲提交](08-context-profiles.md#save-conversations)，使用保存这段对话最后一轮的那把密钥的存储记录里的 OpenViking 密钥。对话状态里只记这份记录的 ID，从不记密钥本身：执行提交的网关进程在提交时从这份记录里取密钥；到那时密钥已被吊销或记录已过期的，这次提交不再执行。开启 `openviking_auto_commit: true` 时网关不做空闲提交，所以直接使用的 OpenViking 密钥的记录里不存密钥：请求只在内存中使用它自己出示的密钥。

SQLite 文件只有运行网关的系统用户能读取；Redis 由网络和 ACL 配置控制访问。开启[加密](../guides/22-gateway-operations.md#encryption)后，存储的每个值也都会加密；加密关闭时，上面这些凭证以明文存储，由文件权限或 Redis 访问控制保护。所有副本必须从 Secret 挂载同一把加密根密钥；只读挂载缺少密钥条目时会拒绝启动。Redis 键名使用哈希，但索引可能包含原始账号、对象和会话标识，除值加密之外也应启用 TLS。

## 请求日志记什么 {#what-request-logs-record}

请求日志只记元数据，不记内容：

| 会记录 | 不会记录 |
| --- | --- |
| 请求类型、模型、状态、上游 | 消息文本 |
| 对话 ID 的哈希 | 召回的记忆 |
| token 数、记忆条数和耗时 | 工具参数和结果 |
| 逐次上游调用元数据：上游 ID、模型、鉴权方式、token 用量和状态 | 这些调用使用的凭证 |
| 保存状态和异常 | 任何密钥 |

网关不写 HTTP 访问日志，错误信息也不回显提交的值。默认的 `store` sink 使请求日志可在 Studio 中查看，见[请求日志](10-overview-and-requests.md#requests)。`stdout` sink 将相同元数据连同账号和用户标识输出为明文 JSON；存储加密不作用于 stdout。日志采集和访问由部署环境管理，见[观测](../guides/22-gateway-operations.md#monitoring)。

## 服务商能看到什么 {#what-providers-see}

每个[上游](../guides/15-gateway.md#key-terms)都收到完整的模型输入，包括网关补充的记忆和 OpenViking 工具的结果。只添加你放心交出这些数据的服务商。要让用户已登记的密钥只以引用形式发出，在上下文配置中打开[封存密钥](14-seal-secrets.md)。打开后，无法封存的请求会被拒绝，不会未经封存发出。

也有一些内容不会离开网关：`X-OpenViking-*` 请求头、客户端凭证和 Cookie 从不转发给上游，服务商响应中的 `X-OpenViking-*` 响应头也从不传给客户端。上游设为由每个客户端提供自己的服务商密钥时，这把密钥只作为该上游的凭证发给服务商。

## 访问控制 {#access-control}

通过网关获得访问权的途径有四种，每种都有需要了解的边界：

| 凭证 | 允许做什么 | 注意 |
| --- | --- | --- |
| [网关密钥](09-gateway-keys.md#gateway-keys)，放在 `Authorization: Bearer` 或 `x-api-key` 中 | 以绑定用户的身份发起模型请求：召回记忆、保存对话、调用 OpenViking 工具 | 随时可以在**密钥**页吊销 |
| [网关管理密钥](../guides/22-gateway-operations.md#gateway-management-key) | 只能修改上游和上下文配置 | 不授予读取记忆、日志或签发密钥的权限 |
| 账号管理员的签发权 | 给本账号的任何用户签发网关密钥 | 实际上等于能读取本账号所有用户的记忆 |
| 上传、下载链接里的一次性令牌 | 调用 `/gateway/uploads` 和 `/gateway/downloads`，这两个接口不需要网关密钥 | 令牌放在查询字符串里 |

其中两项需要特别留意：

- **签发密钥。** 拿到网关密钥就能以该用户的身份召回记忆、调用工具，所以签发权只交给可信的管理员。OpenViking 只存密钥哈希时，需要用户本人提供自己的 OpenViking 密钥。
- **上传和下载链接。** 每个链接由 OpenViking 签发的一次性令牌授权，网关只把它转发到 OpenViking 的上传或下载接口。不要让它们的查询字符串出现在代理日志里。

包括管理 API 在内的完整规则见[权限矩阵](../api/25-gateway.md#credentials-and-account-scope)；各角色在 Studio 中能做什么，见[谁能修改什么](06-manage-in-studio.md#who-can-change-what)。

### 来自宿主的请求头 {#headers-from-a-host}

`trusted_host_headers: true` 时，请求记录从请求头 `X-OpenViking-Resource-Id` 和 `X-OpenViking-Request-Source` 取得 `resource_id` 和 `request_source`。网关无法分辨这些请求头是谁设置的，能直接访问网关的客户端就可以往自己的记录里写入任意值。只有网络策略只允许网关前面的宿主访问网关时，才打开这个设置；并让宿主覆盖这些请求头，而不是透传客户端发来的值。`X-OpenViking-Request-Id` 对任何调用方都会采用，它只用于标识请求，不授予任何权限。

可信宿主可以设置 `X-OpenViking-Request-Metrics: 1`，在同名响应头接收 URL 安全的 Base64 编码 JSON。只有开启 `trusted_host_headers` 后才会返回。宿主应删除客户端传入的同名头，消费后在对外响应中删除该头。网关会过滤服务商返回的同名头。

`forwarded` 在主请求首次发送 HTTP 请求头时置为 true。连接失败或仅执行摘要时仍为 false。可信宿主可自建 `X-OpenViking-Metric-Attempt`，由两个 32 位小写十六进制随机串以点分隔，依次标识请求和代理尝试。覆盖外部同名头，校验响应中的 `metric_attempt`，对外移除内部头。

`main_send_us` 为首次主发送的 Unix 微秒时间。只有宿主与网关时钟已校准、标识匹配、时间落在请求内时，才能用它计算入口到主发送的耗时。`added_ms` 只覆盖网关内耗时。`summary_attempted` 表示尝试过摘要，`summary_ms` 包含网络等待。若指标要求扣除纯推理耗时且缺少该值，排除含摘要的样本。召回结果和会话字段缺失时按未知处理。

如需统计跨请求会话，请通过安全的运行环境为同一部署的所有副本提供至少 32 字节的随机 `OPENVIKING_GATEWAY_SESSION_HMAC_KEY`。网关用 HMAC 生成 `session_key`，不传递原始会话 ID。密钥缺失或长度不足时，可信响应头和异步补报都省略 `session_key`。已识别会话时仍可返回 `session_source`（`header`、`new`、`reply_match`），用于识别统计缺口。轮换密钥将改变关联标识。

## 保留期限 {#retention}

网关数据会自动过期。SQLite 每小时执行清理，Redis 使用键 TTL：

| 数据 | 保留时长 | 设置 |
| --- | --- | --- |
| 对话状态 | 最后一次使用后 1 天 | `session_ttl_seconds` |
| OpenViking 密钥记录及其用户记录 | 1 天，密钥使用期间自动续期 | `session_ttl_seconds` |
| 存储的请求日志 | 30 天 | `log_retention_days` |
| Responses 响应与上游的对应关系 | 30 天 | `response_ttl_seconds` |
| OpenViking 中的会话和记忆 | 遵循 OpenViking 自己的规则 | — |

对话状态过期后再继续的对话，对网关来说是一段新对话：之前补充的记忆、工具结果和摘要不会再放回，对话改用密钥当前的上下文配置和上游，完整历史会重新保存到一个新的 OpenViking 会话，OpenViking 可能把部分记忆提取两次。对话经常隔一天以上才继续时，调大 `session_ttl_seconds`。它还应当比**空闲提交时间**长：状态过期时仍在等待的空闲提交不再执行。

OpenViking 密钥记录在密钥使用期间会自动续期：剩余时间不到 `session_ttl_seconds` 的一半时，请求会把记录按完整时长重新保存。记录仍然过期，或被使用 `volatile-lru` 的 Redis 后端驱逐后，用户的下一个请求会向 OpenViking 确认密钥，并在同一 scope 中重建记录。网关只在用户自己的请求里用这份记录写入对话。默认由网关提交时，空闲提交在执行时从保存进度中记下的那份密钥记录里取 OpenViking 密钥；记录到那时已被吊销或过期的，这次提交不再执行。开启 `openviking_auto_commit: true` 时记录里不存密钥；之前存有密钥的记录在下次续期时去掉密钥，不再续期的则随记录一起过期。这些状态属于缓存，允许丢失。与吊销一样，现有的短时进程内缓存可能延迟观察到过期。

Redis 每个账号最多保留 `request_log_limit` 条请求日志，默认 10,000 条。读取时跳过早于 `log_retention_days` 的条目；这些条目仍留在存储中，直到被更新的条目挤出上限，或者该账号连续 `log_retention_days` 没有新日志。Redis 不需要每小时清理。SQLite 写入不按这个条数裁剪；该配置限制概览读取的记录数，过期清理仍按 `log_retention_days` 进行。费用根据可用记录和当前上游价格即时估算，不保存金额。Redis Responses 路由记录按 TTL 过期，删除用户时不扫描它们；被吊销的密钥无法访问这些记录。

这些设置的最小值和配置位置见[网关字段](13-configuration.md#gateway-fields)。 stdout 日志的保留和删除由日志采集器控制，与网关清理独立。

## Redis 对话状态 {#redis-conversation-state}

配置 `storage.kernel: redis` 后，对话状态按缓存保存，TTL 使用 `session_ttl_seconds`。写入会续期，只读记录不会续期。

驱逐会产生以下影响：

| 丢失的状态 | 影响 |
| --- | --- |
| 回放、召回记忆或恢复的推理 | 无法重放之前的决策，下一次请求发生缓存未命中。压缩摘要丢失后可能需要重新摘要，或使请求超过模型上下文限制。 |
| capture 文档（保存进度） | 这段对话下一轮结束时，网关把客户端发来的完整历史写入一个新的 OpenViking 会话；已经保存的内容留在原会话里，这些消息在 OpenViking 中会有两份，OpenViking 可能把部分记忆提取两次。 |
| observation 或 thinking 状态 | 召回账本归零，之前的推理可能无法识别。 |
| 另一请求等待期间的工具回执 | 返回超时或结果未知。网关不会重试该操作；重试写操作前应先检查实际状态。 |

Redis 异步主从切换可能丢失最近的写入；丢失的是保存进度时，下一轮会把已经保存过的消息再写入一次。应持久化 Redis，以保留对话状态（包括保存进度）和删除操作；恢复删除之前的快照会使已删除的数据重新可见。见 [Redis 内存策略](../guides/22-gateway-operations.md#redis-memory-policy)。

开启加密后，存储的值会加密。键名使用哈希，但索引成员包含原始 session ID，记录类型和版本仍是明文，应相应保护 Redis 的访问权限和备份。

## 删除数据 {#deleting-data}

吊销网关密钥、或者它绑定的 OpenViking 密钥失效，都不会删除用户数据。要删除，有三种途径：

| 谁 | 怎么做 | 删除什么 |
| --- | --- | --- |
| 账号管理员或 root | 在 Studio 中用**删除该用户的网关数据…**（[操作步骤](09-gateway-keys.md#delete-a-users-gateway-data)），或者调用 `DELETE /gateway/admin/users/{user_id}/data` | 单个用户：吊销其网关密钥，删除其对话状态和日志 |
| root | 调用 `DELETE /gateway/admin/account/data?account_id=<account>` | 整个账号的网关数据 |
| 嵌入部署，自动进行 | 在 OpenViking 中删除用户或账号 | 对应的网关数据 |

独立部署没有自动删除这一步，数据会一直保留，直到被显式删除或[过期](#retention)。设置 [`management_api: false`](13-configuration.md#gateway-fields) 后，删除 API 也不可用：在 OpenViking 中删除用户不会通知独立网关，对话状态只能等 `session_ttl_seconds` 到期后清理。请求日志和响应映射按各自的保留期限过期。按账号隔离的嵌入部署仍保留 Server 的自动删除钩子。按密钥隔离时，钩子无法根据 OpenViking 的账号和用户 ID 找到 `k_` 分区，其缓存数据按上述保留期限清理。

已存入 OpenViking 的记忆和会话不受这些操作影响。反过来，在 OpenViking 中删除一条记忆后，网关为进行中的对话保存的那份副本仍会被原样放回，直到对话过期；要立即清除，删除该用户的网关数据。

## 备份与恢复 {#backups}

以下内容要一起备份：

- Redis：启用 AOF，并把 Redis 持久化数据与加密根密钥一起备份。未启用持久化时，重启 Redis 会丢失管理配置和对话状态。
- SQLite：整个 `storage_path` 目录：两个数据库及其 `-wal`、`-shm` 文件。
- 开启加密时，还有 OpenViking 的加密根密钥（不是 root API 密钥），按[加密指南](../guides/08-encryption.md)的说明保管。

要得到一致的副本，先停止网关，或者在运行中使用 SQLite 的在线备份：

```bash
sqlite3 kernel.sqlite3 ".backup kernel.backup.sqlite3"
sqlite3 management.sqlite3 ".backup management.backup.sqlite3"
```

丢失不同内容的后果：

| 丢失 | 后果 | 怎么办 |
| --- | --- | --- |
| `kernel.sqlite3`（或 Redis kernel） | 之前补充的记忆无法放回。每段进行中的对话会有一次服务商缓存未命中，Claude 对话会丢掉一次之前的思考内容（[**记忆记录缺失**](12-troubleshooting.md#issues-on-degraded-requests)）；保存进度也一并丢失，每段对话下一轮结束时把完整历史写入新的 OpenViking 会话。 | 无需处理，进行中的对话在一次未命中之后就会恢复 |
| `management.sqlite3`（或 Redis management） | 上游、上下文配置、密钥和请求日志全部丢失。 | 恢复备份，或重新配置并签发新密钥；OpenViking 密钥记录会在后续请求中重建 |
| 加密根密钥（开启加密时） | 两个数据库中已加密的值都无法读取。 | 从空的 `storage_path`（SQLite），或换用 ACL 键模式仍能覆盖的新 `storage.key_prefix`（例如 `ovgw:2:`），或删除旧前缀下的所有键（Redis）后重新开始 |

## 下一步 {#next-steps}

- [加密](../guides/22-gateway-operations.md#encryption)：为已存的凭证和对话状态开启加密。
- [删除用户的网关数据](09-gateway-keys.md#delete-a-users-gateway-data)：在 Studio 中删除单个用户数据的步骤。
- [例行检查](../guides/22-gateway-operations.md#day-to-day-operations)：需要定期检查的事项，包括备份。
- [权限矩阵](../api/25-gateway.md#credentials-and-account-scope)：每项操作及其所需的凭证。

在可信宿主请求测量且尝试标识有效时，网关请求日志保留 `metric_attempt`、`forwarded`、`summary_attempted` 和实际主发送时间 `main_send_us`（若已发送）。宿主响应中的 `upstream_status` 仅在主转发取得与最终状态一致的模型服务状态时提供。缺少该字段的 401 需结合网关错误来源判断。调用方应验证尝试标识，并在外部响应中剥离内部测量头。

## 响应头丢失时恢复测量数据

默认关闭。仅在网关只接受可信宿主请求、已启用 `trusted_host_headers` 且宿主能按尝试校验并去重时使用。安装 `openviking[expiry]`，通过密钥管理注入 `OPENVIKING_GATEWAY_METRIC_REDIS_URL`。使用与宿主相同的逻辑 Redis 库，为网关分配独立账号，仅允许必要的连接命令和对 `ov:metrics:gateway:fact:v1:*` 的 `SET`。会话关联还需稳定的 `OPENVIKING_GATEWAY_SESSION_HMAC_KEY`（至少 32 字节）。

宿主应清除外部同名头，传入测量请求头、有效尝试 ID 和 `X-OpenViking-Metric-Recovery`。后者是与租户、请求及本次尝试绑定的 64 位小写十六进制标识。网关无法确认宿主是否收到响应，因而在每个符合条件的请求结束时异步写入一次。键名为上述前缀加标识，值为 JSON，包含 `scope` 和 `metrics`（与响应头相同编码的白名单测量）。不写入请求正文、凭证或原始会话 ID。

记录使用 `SET NX EX 900`，保留 15 分钟。容量规划需考虑峰值每秒请求数乘 900。队列已满、写入重试用尽或进程异常退出均可能导致测量丢失。宿主应校验标识和尝试 ID，保留实际客户端结果，将缺失数据标记为未知。
