---
description: 使用视图，Agent 上下文既可收窄至个人空间的部分目录，也可扩展至跨账号、跨用户的目录集合。
---

# 视图

**视图（View）** 将 OpenViking 的多个源目录挂载到同一个 `viking://` 下，组织为一个虚拟目录树。视图只影响 Agent 对 OpenViking 的可见范围，并不会迁移真实的数据，其管理的接口见[视图 API](../reference/api/views.md)。客户端选中视图后，请求只能够访问到或作用于视图的目录树。

## 使用场景

| 场景 | 做法 |
| --- | --- |
| 让 Agent 只处理某个项目 | 在视图中只挂载项目目录，例如 `viking://resources/project-a` |
| 给 Agent 只读参考资料 | 挂载资料目录并设置对应的访问权限为只读 |
| 用更简洁的路径组织资料 | 在挂载来源目录时，使用新的路径别名，例如 `viking://docs` |
| 引用同一团队其他用户或其他团队的资料 | 将对应的目录挂载到视图中 |

## 前置条件

- 服务端账号存储使用 SQLite（[服务端配置](../reference/config/server.md)中的 `storage.meta_store.provider` 为 `sqlite`）。其他的存储后端目前暂时拒绝视图的管理与访问（待支持）。
- 按[快速开始](../getting-started/quickstart.md)完成 CLI 连接。
- 若希望引用他人目录（挂载至视图），还需拿到来源用户的 API Key。

## 实操

### 编写视图定义

假设需要一个名为 `coding-view` 的视图，让 Agent 能够看到如下三个目录：

```
viking://
├── user/      ← 本人的 viking://user
├── docs/      ← 本账号的 viking://resources/our-docs，可读写
└── related/   ← alice_team 账号的 viking://resources/core-sdk，只读
```

那么，需要编写一个 YAML 文件来定义视图，即声明视图的名称、描述和挂载关系。上面的例子对应为如下的 `coding-view.yaml`：

```yaml
Name: coding-view
Description: 我的研发视图
Mounts:
  - From: viking://user
  - From: viking://resources/our-docs
    To: viking://docs
    Access: rw
  - From: viking://resources/core-sdk
    Account: alice_team
    To: viking://related
```

该 YAML 文件中，`Mounts` 列表的每一项把源目录 `From` 挂载到视图中的 `To`（若省略 `To` 则保留原路径）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `Name` | 是 | 视图名称，匹配 `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `Description` | 否 | 视图的描述说明 |
| `Mounts[].From` | 是 | 来源目录 |
| `Mounts[].To` | 否 | 视图中的路径（别名），默认与 `From` 相同 |
| `Mounts[].Account` | 否 | 来源账号，默认当前账号 |
| `Mounts[].Access` | 否 | `inherit`（沿用来源的权限）、`ro`（只读）或 `rw`（可读写），默认值见下方可挂载范围 |

视图定义规则：

- `From` 和 `To` 都不能是 `viking://`，四个根目录（`user`、`agent`、`resources`、`system`）需分别挂载。
- 各 `To` 不得重名，也不得互相包含。
- 同一来源可以挂到多个路径（即 `From` 可以重复）。
- `Access` 指定读写上限，但实际访问仍需要受到来源目录的权限限制。
- 不需要的可选字段直接省略，不能写成空值（`null`）。

视图的可挂载范围：

| `From` 的范围 | 可用的 `Access` | 创建视图时的要求 |
| --- | --- | --- |
| 本人的目录，以及本账号的 `viking://resources` 及其子目录 | `inherit`（默认）、`ro`、`rw` | 设为 `rw` 时，本人须对来源目录有写权限 |
| 本账号其他用户的私有目录，例如 `viking://user/<user_id>/...` | 仅 `ro`（默认） | 提供该用户的 API Key |
| 其他账号的 `viking://resources` 及其子目录 | 仅 `ro`（默认） | 提供源账号管理员的 API Key，且两个账号的 Embedding 模型须兼容 |

后两类来源只能读。显式写 `inherit` 会返回 `400 INVALID_ARGUMENT`，写 `rw` 会返回 `403 PERMISSION_DENIED`。

### 创建视图并管理

本例挂载了 `alice_team` 账号的目录，需要该账号管理员的 API Key，这里假设已保存在环境变量 `ALICE_ADMIN_API_KEY` 中。

```bash
ov view create -f coding-view.yaml --source-key env:ALICE_ADMIN_API_KEY
ov view list
ov view get coding-view
```

`--source-key` 按来源用户传入，即使挂载了同一用户的多个目录，也只需传一次。`env:` 后面填写环境变量名，密钥无需写入定义文件。也可以用 `--source-key -` 从标准输入读取一行。

修改 YAML 后，重新执行 `ov view create`，并带上所有需要的 API Key。同名视图会被整体替换，校验失败时保留原有定义。来源用户更换 API Key 后，访问相应目录会返回 `403`，用新的 API Key 重新创建视图即可恢复。

`ov view delete <view-name>` 只删除视图，不会删除挂载所对应的源数据。

### 使用视图

选中视图后，请求中的路径都按视图的目录树解析。CLI 用 `--view` 选择视图：

```bash
ov --view coding-view ls viking://
ov --view coding-view grep init_client -u viking://related
ov --view coding-view find "SDK 接入"
ov --view coding-view write viking://docs/plan.md --mode create --content "SDK 接入方案"
```

`ls viking://` 只返回 `viking://docs`、`viking://related` 和 `viking://user` 三个目录，访问视图之外的路径（例如 `viking://resources`）会返回 `403 PERMISSION_DENIED`。`grep` 和 `find` 返回的都是视图中的路径（例如 `viking://related/client.py`），可以直接在同一视图中读取。最后一条命令在本账号的 `viking://resources/our-docs` 下创建 `plan.md`。如果把目标换成 `viking://related/plan.md`，写入会返回 `403 PERMISSION_DENIED`。

除了在每条命令中加 `--view`，还可以为 CLI 设置默认视图，或在其他客户端中选择视图：

- **CLI 默认视图**：在 [`ovcli.conf`](../reference/config/client.md) 中设置 `"view": "coding-view"` 后，命令无需再写 `--view`，单次命令仍可用 `--view` 覆盖。删除该项或设为 `null` 即可清除默认选择。
- **HTTP 与 MCP**：在请求中加上 `X-OpenViking-View: coding-view`。
- **Python SDK**：用 `client.with_options(view="coding-view")` 创建选中视图的客户端，用 `client.with_options(view=None)` 创建未选视图的客户端。

以 HTTP 为例，在视图根目录检索：

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "X-API-Key: <api-key>" \
  -H "X-OpenViking-View: coding-view" \
  -H "Content-Type: application/json" \
  -d '{"query":"SDK 接入","target_uri":"viking://"}'
```

## 操作范围

### 在挂载的目录中操作

| 操作 | 如何选择目录 |
| --- | --- |
| 列目录、读文件、查看摘要、`write` 和 MCP `edit` | 可以使用视图中的新路径。写入还要求挂载允许写入，且本人对源目录有写权限 |
| [检索](../reference/api/retrieval.md) | `find` 和列表模式的 `search` 可跨目录检索。上下文检索（`mode="context"`）只检索本人按原路径挂载且未设为 `ro` 的目录。视图下不支持按标签筛选 |
| `grep` 和 `glob` | 选中视图时指定一个起点，可以是多个挂载共同的上级目录。`ov grep` 必须用 `-u` 指定非根路径。HTTP API、Python SDK 和 MCP 的 `grep` 及各入口的 `glob` 都可以从 `viking://` 开始 |
| 一次性导入资源（`watch_interval=0`）、`mkdir`、`cp`、`mv`、`rm`、批量写入和[目录级 OVPack](../reference/api/ovpack.md) | 涉及的目录都要由本人按原路径挂载，且未设为 `ro`。导出和下载目录包需要读权限，其余操作的目标需要写权限，`rm` 还需要 `manage` 权限。对改名挂载的路径执行这些操作会返回 `403 PERMISSION_DENIED` |

查看[任务](../reference/api/system-and-ops.md)进度、列出或取消任务时，服务端按当前视图检查任务涉及的路径。例如，导入时如果只指定了父目录，切换视图后也要按原路径挂载这个父目录，且不能设为 `ro`。

查找或调用 [MCP 工具](../reference/api/live-context-and-mcp.md)时，请按原路径挂载对应的 MCP Server 目录（`viking://~/tools/<server>` 或 `viking://agent/tools/<server>`），保留默认的 `Access: inherit`。读取实时上下文（Live Context）时，如果视图未包含文档绑定的 Server，读取会返回 `403`。使用 `raw=true` 或分页读取可以跳过工具调用。

### 需要挂载四个根目录的操作

使用下表中的功能时，视图需要**至少同时**包含本人空间的四个根目录（`user`、`agent`、`resources`、`system`）。每项只需要写 `From` 即可保留原路径和默认的 `Access: inherit`，但挂载子目录、改名或设为 `ro` 都不能代替原来的根目录。

```yaml
Name: my-workspace-view
Mounts:
  - From: viking://user
  - From: viking://agent
  - From: viking://resources
  - From: viking://system
  ...
```

| 接口 | 使用说明 |
| --- | --- |
| [规则 API](../reference/api/rules.md) | `POST /api/v1/compile` 和 `/api/v1/compile/` 下的接口需要四个根目录。检索适用规则的 `POST /api/v1/rules/search` 没有这项要求 |
| [资源与 Watch API](../reference/api/resources.md) | 管理 Watch 或导入资源时设置 `watch_interval > 0` 需要四个根目录 |
| [技能 API](../reference/api/skills.md) | 包括通过 HTTP 或 MCP 安装技能、调用 `POST /api/v1/skills/validate` 校验技能。`coding-view` 仍可读取可见的 `SKILL.md`、用 `find` 检索技能或用 `list_only=true` 预览技能 |
| [快照 API](../reference/api/snapshots.md) | `USER` 和 `ADMIN` 须指定路径，四个根目录之外可以另挂其他目录。仅本地 `ROOT` 可省略范围执行 `commit`、`log`、`restore` 或 `show`，此时视图中只能有这四个根目录。提交快照时仍会应用 `.ovgitignore` |

四个根目录之外的挂载仍受各自的路径和读写限制。

### 不支持视图的操作

以下操作需要使用未选视图的客户端，并满足相应接口的权限要求。

- 调用 [`/api/v1/admin` 下的接口](../reference/api/admin.md)。
- 以 `ADMIN` 或 `ROOT` 身份通过 `/api/v1/snapshot/ignore` 读取、覆盖或删除 `.ovgitignore`。
- 执行[账号备份与恢复](../reference/api/ovpack.md)，下载备份、查看清单或获取分卷。

## 相关文档

- [视图 API](../reference/api/views.md)
- [CLI 命令参考](../reference/cli/ov.md#ov-view)
- [访问控制与知识共享](access-control.md)
