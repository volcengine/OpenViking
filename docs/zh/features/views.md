---
description: 使用视图指定 Agent 能看到哪些目录，既可以仅开放需要的部分，也可以挂载其他用户或团队的资料。
---

# 视图

**视图（View）** 用来指定 Agent 能看到哪些目录。你选出需要的目录，OpenViking 会将其组成一棵虚拟的目录树（不对真实数据做迁移）。选中视图后，Agent 只能访问这些目录，其读到的内容始终是最新内容。

适合用视图的情况：

- 让 Agent 专注于一个项目，看不到其他资料。
- 让 Agent 参考其他 User 或其他 Account 的资料，但不做修改。
- 把自己的某些目录设为只读，防止 Agent 误改。

## 前置条件

- 已按[快速开始](../getting-started/quickstart.md)连接 CLI。
- 服务端使用 SQLite 存储账号数据，即[服务端配置](../reference/config/server.md)中的 `storage.meta_store.provider` 为 `sqlite`。其他存储后端暂不支持视图。
- 服务端使用 `api_key` 或 `trusted` [认证模式](../operate/security/authentication.md)。其他模式暂不支持视图。

## 示例：为结账功能准备资料

Alice 在移动端团队，正在用编程 Agent 开发 App 的结账功能。她希望 Agent 能修改项目文档，同时参考同事 Bob 的设计稿以及后端团队的支付接口文档。为此，她创建了视图 `alice-view`：

```
viking://
└── resources/
    ├── checkout-app/       ← 自己团队的项目文档，可读写
    ├── payment-api/        ← 后端团队（账号 backend-team）的接口文档，只读
    └── checkout-design/    ← 同事 Bob（用户 bob，与 Alice 属于同一账号）的设计稿，只读
```

### 1. 编写定义

把要挂载到视图的目录写进 `alice-view.json`。`From` 是源目录，`To` 是它在视图中的路径：

```json
{
  "Name": "alice-view",
  "Description": "开发 App 结账功能",
  "Mounts": [
    {
      "From": "viking://resources/checkout-app",
      "To": "viking://resources/checkout-app",
      "Access": "rw"
    },
    {
      "From": "viking://resources/payment-api",
      "To": "viking://resources/payment-api",
      "Account": "backend-team"
    },
    {
      "From": "viking://user/bob/resources/checkout-design",
      "To": "viking://resources/checkout-design"
    }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `Name` | 是 | 视图名称，可使用字母、数字、`_`、`.` 和 `-` |
| `Description` | 否 | 视图说明 |
| `Mounts[].From` | 是 | 源目录 |
| `Mounts[].To` | 是 | 在视图中的路径，可以与 `From` 相同 |
| `Mounts[].Account` | 否 | 源目录所在的账号，默认为当前账号 |
| `Mounts[].Access` | 否 | `ro` 为只读，`rw` 为可读写。自己的目录默认沿用原有权限，他人的目录始终只读 |

### 2. 创建视图

挂载他人的目录需要对方授权。同一账号的用户提供自己的 API Key，其他账号则由其管理员提供。假设 Alice 已把两个 API Key 存入环境变量 `BACKEND_ADMIN_KEY` 和 `BOB_KEY`：

```bash
ov view create -f alice-view.json \
  --source-key-env BACKEND_ADMIN_KEY \
  --source-key-env BOB_KEY
```

API Key 只用于创建时验证授权，不会保存。对方以后更换 API Key，不影响已创建的视图。

> 定义有误时，错误信息会指出具体的位置，例如 `Mounts[1].To: ...` 表示第二个目录的 `To` 字段。

### 3. 使用视图

在命令中加上 `--view`，路径都按视图中的目录树解析：

```bash
ov --view alice-view ls viking://resources
ov --view alice-view find "如何发起退款" -u viking://
ov --view alice-view write viking://resources/checkout-app/refund-plan.md \
  --mode create --content "退款流程方案"
```

`ls` 只列出上面三个目录，`find` 只在这三个目录中检索，新文件则写入 Alice 团队的 `viking://resources/checkout-app`。访问其他路径或写入只读目录会返回 `403 PERMISSION_DENIED`。

除此之外，客户端还可以这样选择视图：

| 客户端 | 设置方式 |
| --- | --- |
| CLI 默认视图 | 在 [`ovcli.conf`](../reference/config/client.md) 中设置 `"view": "alice-view"`，单次命令仍可用 `--view` 换成其他视图 |
| HTTP 和 MCP | 添加请求头 `X-OpenViking-View: alice-view` |
| Python SDK | `client.with_options(view="alice-view")` |

### 4. 更新或删除视图

修改定义文件后重新执行 `ov view create`，会整体替换同名视图。如果创建失败，原视图保持不变。

```bash
ov view list
ov view get alice-view
ov view delete alice-view
```

删除视图不会删除源目录中的数据。

## 目录规则

**自己的目录**

- 可以挂载任意目录。`To` 与 `From` 相同时保留原路径。
- `resources` 中的目录可以换到 `resources` 下的其他路径。对于非 `resources` 下的目录，只能保留原路径（即 `From` 和 `To` 相同）。
- `From` 和 `To` 都写 `viking://`，代表自己的全部一级目录。

**他人的目录**

- 可以挂载同一账号其他用户的 `viking://user/<user_id>`，或其他账号的 `viking://resources`，也可以只挂载其中的子目录。
- 挂载他人的整个个人空间时，也会包含其中的 `privacy` 目录。如不需要，请只挂载要用的子目录。
- 只能放在 `viking://resources/` 或自己的 `viking://user/<user_id>/resources/` 下。
- 授权的用户被删除，或提供授权的管理员失去管理员身份后，访问该目录会返回 `403`。
- 来自其他账号时，两个账号的 Embedding 模型须兼容。

**挂载点**

换了路径的目录和他人的目录，按 `To` 当前的情况处理：

- `To` 是已有的目录：视图中只能看到挂载的内容，原目录被遮住。不使用视图时，原目录照常可见。
- `To` 是已有的文件：创建失败。
- `To` 不存在：该路径只出现在视图中，不会创建真实目录。

这类挂载点及包含它的上级目录，在视图中不能作为整体来操作，例如复制、导出、移动、删除和 Compile。

> 换了路径的目录和他人的目录，其摘要为空，但子目录及文件不受影响。


## 视图中可用的功能

OpenViking 原生的一项功能能否在视图中使用，取决于视图是否包含它需要的目录：

| 功能 | 视图需要包含 |
| --- | --- |
| 浏览、读取、检索 | 要访问的目录 |
| 写入、编辑文件 | 要修改的目录，且不是只读 |
| 其他文件操作，如新建目录、复制、移动、删除、导入和快照 | 自己的目录，保留原路径。会修改的目录不能是只读 |
| 会话和记忆提取 | 自己的个人空间 `viking://user/<user_id>`，且不是只读 |
| Compile | 全部一级目录。执行和保存时不能是只读 |

- 技能、规则等其他功能也是如此。缺少目录时会返回 `403`，错误信息会指出缺少哪个目录。
- `find`、`search` 没有指定目录时，只在默认检索范围中属于视图的部分查找。
- 如果不想限制 Agent，只是想多加一份别人的资料，可以通过如下方式声明：

```json
{
  "Name": "full-access-view",
  "Mounts": [
    {
      "From": "viking://",
      "To": "viking://"
    },
    {
      "From": "viking://resources/payment-api",
      "To": "viking://resources/payment-api",
      "Account": "backend-team"
    }
  ]
}
```

### 限制

- 账号管理、账号备份与恢复、VikingBot 等可能作用于整个账号或服务的接口暂不支持视图，请在未选视图时使用。
- 在视图中检索时，暂不能按标签筛选。
- 读取他人目录中的[实时上下文](./live-context.md)文件时，只返回文件内容，不会调用其中的工具。

## 相关文档

- [视图 API](../reference/api/views.md)
- [CLI 命令参考](../reference/cli/ov.md#ov-view)
- [访问控制与知识共享](access-control.md)
