# 选择部署路径

如果你只需要使用别人提供的服务地址和 API Key，直接[连接 CLI](../getting-started/05-cli-setup.md)或[接入 Agent](../agent-integrations/01-overview.md)。下面的路径面向需要选择服务方式或负责部署运维的人员。

| 部署目标 | 阅读顺序 | 完成标准 |
| --- | --- | --- |
| 使用火山引擎托管服务 | [开通云服务](../getting-started/02-quickstart.md#开通或启动服务) → [连接 CLI](../getting-started/05-cli-setup.md) | 取得 API Key，并通过 `ov health` 验证连接 |
| 本地体验 | [快速开始](../getting-started/02-quickstart.md) | 导入一份文档，检索并读取其中的内容 |
| 自建共享服务 | [自建服务](03-deployment.md) → [身份认证](04-authentication.md) → [公网访问](12-public-access.md) | 验证持久化、授权访问、未授权拒绝和首次数据处理 |
| 企业私有化交付 | [部署前检查](19-deployment-checklist.md) → [安装与验收](20-private-deployment.md) → [升级与排障](21-private-operations.md) | 按交付物清单与安装指南逐项验收 |

[火山引擎托管 OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_00-overview) 是火山引擎基于开源 OpenViking 内核提供的公有云托管服务，面向 AI Agent 提供结构化、可追溯的上下文数据库。你只需开通服务并获取 API Key，即可连接 CLI 或接入 Agent，无需自行部署服务端或配置模型。套餐、额度与可用区域见[官方服务说明](https://docs.volcengine.com/docs/84313/2374478)。

企业私有化路径依赖交付物、镜像和环境条件，先核对清单。

## 配置模型与访问控制

首次设置模型，使用[配置模型与服务](01-configuration.md)；查某个字段，使用[服务端配置字段](../configuration/01-server.md)。服务端 `ov.conf` 与客户端 `ovcli.conf` 的职责不同，客户端字段见[客户端配置](../configuration/02-client.md)。

开放远程访问前完成身份认证和反向代理配置。需要 OAuth 的 MCP 客户端继续阅读 [OAuth 2.1](11-oauth.md)。多用户共享时，理解[多租户身份](../concepts/11-multi-tenant.md)和 [ACL 继承](../concepts/15-acl.md)；需要静态数据加密时，按[加密指南](08-encryption.md)配置。

## 运行后如何检查

先从[观测与排障入口](05-observability.md)选择工具。单次请求看[操作遥测](07-operation-telemetry.md)，时间趋势看 [Prometheus / Grafana](11-grafana-prometheus.md)，指标含义查[指标口径](../concepts/12-metrics.md)。常见问题见[FAQ](../faq/faq.md)。

有存储或性能需求时，再选择[主备存储](13-multi-write-storage.md)、[RAGFS 缓存](14-ragfs-cache.md)、[cuVS](16-cuvs.md) 或 [PostgreSQL + pgvector](25-pgvector.md)。这些是按需配置项，不是首次部署的必经步骤。

需要在不使用 Redis 的情况下跨进程或主机共享路径锁时，参见
[PostgreSQL PathLock 配置](../configuration/01-server.md#postgresql-pathlock)。

对已经落账的语义和 embedding 故障进行持久化退避回补，参见
[后台索引修复](index-repair.md)。
