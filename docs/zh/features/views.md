---
description: 为 Agent 组合一组可见目录（视图），按需改名、只读或订阅他人授权的目录，并了解各类操作在视图下的可用范围。
---

# 视图

**视图（View）** 是用户为自己命名的一组目录挂载。客户端选中视图后，请求只能看到挂载进来的目录：可以把目录换个路径展示、限制为只读，或者订阅同账号其他用户、其他账号授权的目录。视图只改变可见范围，不复制数据；每次访问仍按来源目录的实时权限检查。

接口契约见[视图 API](../reference/api/views.md)，CLI 命令见 [CLI 命令参考](../reference/cli/ov.md#ov-view)。

## 适用场景

| 场景 | 做法 |
| --- | --- |
| 让 Agent 只处理某个项目 | 只挂载项目目录，例如 `viking://resources/project-a` |
| 给 Agent 只读参考资料 | 挂载资料目录并设置 `Access: ro` |
| 用更短的路径组织资料 | 用 `To` 把来源目录挂到新的路径，例如 `viking://docs` |
| 引用同事或其他团队的资料 | 订阅对方授权的目录（只读） |
| 让 Agent 使用完整工作区 | 原路径挂载本人四个根目录，可再加同级共享目录 |

## 前置条件

- 服务端账号存储使用 SQLite（`account_store.provider = "sqlite"`）。其他后端会拒绝视图管理和视图选择，未选视图的请求不受影响。
- 按[快速开始](../getting-started/quickstart.md)完成 CLI 连接。订阅他人目录时，还需拿到来源用户的 API Key（见下文）。

## 1. 编写定义

将下例保存为 `desk.yaml`，把来源换成已有目录：

```yaml
Name: desk
Description: 研究资料
Mounts:
  - From: viking://user
  - From: viking://resources/research
    To: viking://docs
    Access: ro
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `Name` | 是 | 视图名称，匹配 `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `Description` | 否 | 说明文字 |
| `Mounts[].From` | 是 | 来源目录 |
| `Mounts[].To` | 否 | 视图中的路径，默认与 `From` 相同 |
| `Mounts[].Account` | 否 | 来源账号，默认当前账号 |
| `Mounts[].Access` | 否 | `inherit`（默认，沿用来源权限）、`ro`（只读）或 `rw`（创建时须有写权限） |

挂载规则：

- 不能直接挂载 `viking://`，四个根目录（`user`、`agent`、`resources`、`system`）需分别挂载。
- 各 `To` 不得重名，也不得互相包含；同一来源可以挂到多个路径。
- `Mounts: []` 是合法定义，选中后只看到空根目录。
- 定义也可以写成 JSON。

## 2. 创建并使用视图

```bash
ov view create -f desk.yaml
ov view list
ov view get desk

ov --view desk ls viking://docs
ov --view desk read viking://docs/notes.md
```

- 同名创建会原子替换整份定义。删除视图只移除定义，不影响来源数据：`ov view delete desk`。
- 长期使用时，在 [`ovcli.conf`](../reference/config/client.md) 中设置 `"view": "desk"`；单次命令用 `--view` 覆盖，移除该字段或设为 `null` 即清除选择。
- Python SDK 用 `client.with_options(view="desk")` 派生选中视图的客户端，`with_options(view=None)` 清除选择。HTTP 和 MCP 在每次业务请求中携带 `X-OpenViking-View: desk`。
- 选择不存在的视图返回 `400 INVALID_ARGUMENT`。管理视图本身时无需选择视图。

## 3. 订阅他人授权的目录

| 来源 | 定义写法 | 授权方式 | 限制 |
| --- | --- | --- | --- |
| 同账号其他用户的私有目录 | `From: viking://user/<user_id>/...` | 该用户的 API Key | 只读 |
| 其他账号的共享资料 | 填写 `Account`，`From` 位于 `viking://resources/...` | 来源账号管理员的 API Key | 只读；双方 Embedding 模型须兼容 |

来源凭据通过 `--source-key` 单独传入，不要写进定义。每个来源用户传一次：

```bash
read -r -s BOB_KEY && export BOB_KEY
ov view create -f team.yaml --source-key env:BOB_KEY
unset BOB_KEY
```

`--source-key -` 表示从标准输入读取一行。来源用户更换 API Key 后，用当前全部授权重新创建视图。

## 操作范围

选中视图后，各类操作按以下三种规则处理。未选视图的请求始终按原生规则执行。

### 按实际路径使用

日常读写按每个实际路径检查挂载和权限：

- `read`、`stat`、`ls`、`tree`、`abstract`、`overview` 可用于任意可见路径。
- `write` 与 MCP `edit` 还要求挂载不是 `ro`、不是外部来源，且来源目录当前可写。
- `grep` 和 `glob` 只接受一个起点，可从虚拟父目录跨挂载查询。`ov grep` 需用 `-u` 指定非根目录。HTTP API、Python SDK 和 MCP 的 `grep` 可以从 `viking://` 开始。四个入口的 `glob` 都支持根目录。
- `find` 与列表模式 `search` 按可见路径返回并排序；上下文检索（`mode="context"`）只在可见的原生目录中召回。视图下不支持按标签筛选。
- 一次性导入资源（`watch_interval=0`）、项目内 `mv`、批量写入、目录级 OVPack 导出导入与目录包下载都可用，前提是相关路径（含隐含目标）保持原路径和原身份，并满足该操作的原生权限：导出和下载只需读取，导入、移动和写入的目标需要写权限。显式 `ro` 挂载即使路径相同也不满足这一前提，上述操作都会被拒绝。
- 普通任务进度（`/api/v1/tasks`）按任务实际涉及的路径判断可见性。
- MCP 工具按原生挂载的 MCP Server 目录（`viking://~/tools/<server>` 或 `viking://agent/tools/<server>`）隔离：原生挂入对应 Server 目录即可通过 `list`/`find` 发现、显式或短名 `invoke` 调用并读取绑定该工具的 Live Context；默认 `list`/`find` 只返回可用 Server，未挂的根不拖累结果；未挂载的 Server（含 Live Context 触发）一律返回 `403` 且不触发上游调用。MCP Server 管理（增删、同步等）仍沿用原有根级权限。

### 需要完整原生工作区

Compile、Watch、Snapshot 与 Skill 专用接口作用于整个工作区，选中的视图必须按原路径挂载本人全部四个根目录。四根之外可以再加同级共享目录，但操作具体共享路径时仍按挂载和权限检查。

- 子目录、只读挂载、改名挂载或其他来源都不能代替任何一根。
- Skill 安装（HTTP 与 MCP）、只做文本校验的 `POST /api/v1/skills/validate`，以及 `watch_interval > 0` 的资源导入同样受限。
- 拒绝发生在创建任务、入队、消费上传文件和写入之前。

局部视图仍可读取可见的 `SKILL.md`、用通用 `find`/`search` 检索技能，或用 `list_only=true` 预览技能输入。

### 需要清除视图选择

`/api/v1/admin` 下的全部接口（含个人设置）、整账号备份与恢复，以及整账号或全量备份产物的下载、清单与分卷，只接受未选视图的请求。即使视图包含完整四根，或备份由未选视图的客户端创建，也会返回 `403 PERMISSION_DENIED`。管理员仍可在视图中操作普通资料。

## 验证与常见问题

| 现象 | 排查方式 |
| --- | --- |
| 创建或选择视图返回 `400 INVALID_ARGUMENT` | 检查账号存储是否为 SQLite、视图名称是否合法、挂载路径是否重名或嵌套 |
| 创建时返回 `403 PERMISSION_DENIED` | 订阅目录缺少来源授权、跨账号来源不在 `viking://resources`，或对外部来源使用了 `rw` |
| 视图中能读不能写 | 检查挂载是否为 `ro`，以及来源目录的实时写权限 |
| Compile、Watch、Skill 等接口返回 403 | 当前视图未按原路径挂载四个根目录；改用完整工作区视图 |
| 管理接口在视图中返回 403 | 使用未选视图的客户端：去掉 `ovcli.conf` 中的 `view`，或在 Python 中用 `with_options(view=None)` |

## 相关文档

- [视图 API](../reference/api/views.md)
- [CLI 命令参考](../reference/cli/ov.md)
- [客户端配置](../reference/config/client.md)
- [访问控制与知识共享](access-control.md)
- [租户、用户与 Peer 隔离](tenancy-and-peers.md)
