---
description: 用视图指定 Agent 能看到哪些目录：只开放需要的部分，也可以加入其他用户或团队的资料。
---

# 视图

**视图（View）** 用来指定 Agent 能看到哪些目录。你选出需要的目录，它们会组成一棵独立的 `viking://` 目录树，Agent 选中视图后只能访问这些目录。视图不会复制或移动数据，读到的始终是源目录中的最新内容。

适合用视图的情况：

- 让 Agent 专注于一个项目，看不到其他资料。
- 让 Agent 参考同事或其他团队的资料，但不能修改。
- 把自己的某些目录设为只读，防止 Agent 误改。

## 前置条件

- 已按[快速开始](../getting-started/quickstart.md)连接 CLI。
- 服务端使用 SQLite 存储账号数据，即[服务端配置](../reference/config/server.md)中的 `storage.meta_store.provider` 为 `sqlite`。其他存储后端暂不支持视图。

## 示例：为结账功能准备资料

Alice 在移动端团队，正在用编程 Agent 开发 App 的结账功能。她希望 Agent 能修改项目文档，同时参考后端团队的支付接口文档和同事 Bob 的设计稿。为此，她创建了视图 `checkout-view`：

```
viking://
└── resources/
    ├── checkout-app/       ← 自己团队的项目文档，可读写
    ├── payment-api/        ← 后端团队（账号 backend-team）的接口文档，只读
    └── checkout-design/    ← 同事 Bob（用户 bob）的设计稿，只读
```

### 1. 编写定义

把要加入视图的目录写进 `checkout-view.json`。`From` 是源目录，`To` 是它在视图中的路径：

```json
{
  "Name": "checkout-view",
  "Description": "开发 App 结账功能",
  "Mounts": [
    {
      "From": "viking://resources/checkout-app"
    },
    {
      "From": "viking://resources/payment-api",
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
| `Mounts[].To` | 否 | 在视图中的路径，默认与 `From` 相同 |
| `Mounts[].Account` | 否 | 源目录所在的账号，默认为当前账号 |
| `Mounts[].Access` | 否 | `ro` 为只读，`rw` 为可读写。自己的目录默认沿用原有权限，他人的目录始终只读 |

### 2. 创建视图

加入他人的目录需要对方授权。同一账号的用户提供自己的 API Key，其他账号由管理员提供。假设 Alice 已把两个 API Key 存入环境变量 `BACKEND_ADMIN_KEY` 和 `BOB_KEY`：

```bash
ov view create -f checkout-view.json \
  --source-key env:BACKEND_ADMIN_KEY \
  --source-key env:BOB_KEY
```

API Key 只用于创建时验证授权，不会保存。对方以后更换 API Key，不影响已创建的视图。

### 3. 使用视图

在命令中加上 `--view`，路径都按视图中的目录树解析：

```bash
ov --view checkout-view ls viking://resources
ov --view checkout-view find "如何发起退款" -u viking://
ov --view checkout-view write viking://resources/checkout-app/refund-plan.md \
  --mode create --content "退款流程方案"
```

`ls` 只列出上面三个目录，`find` 只在这三个目录中检索，新文件则写入 Alice 团队的 `viking://resources/checkout-app`。访问其他路径或写入只读目录会返回 `403 PERMISSION_DENIED`。

其他客户端可以这样选择视图：

| 客户端 | 设置方式 |
| --- | --- |
| CLI 默认视图 | 在 [`ovcli.conf`](../reference/config/client.md) 中设置 `"view": "checkout-view"`，单次命令仍可用 `--view` 换成其他视图 |
| HTTP 和 MCP | 添加请求头 `X-OpenViking-View: checkout-view` |
| Python SDK | `client.with_options(view="checkout-view")` |

### 4. 更新或删除视图

修改定义文件后重新执行 `ov view create`，会整体替换同名视图。如果创建失败，原视图保持不变。

```bash
ov view list
ov view get checkout-view
ov view delete checkout-view
```

删除视图不会删除源目录中的数据。

## 目录规则

**自己的目录**

- 可以加入任意目录。不写 `To` 时保留原路径。
- `resources` 中的目录可以换到 `resources` 下的其他路径，其他目录只能保留原路径。
- 不能用 `viking://` 代表全部目录，需要逐个列出 `viking://user`、`viking://resources` 等一级目录。

**他人的目录**

- 可以加入同一账号其他用户的 `viking://user/<user_id>`，或其他账号的 `viking://resources`，也可以只加入其中的子目录。
- 必须放在 `viking://resources/` 或自己的 `viking://user/<user_id>/resources/` 下，且不能与已有目录重名。
- 对方收回权限、用户被删除，或提供授权的管理员失去管理员身份后，访问该目录会返回 `403`。
- 来自其他账号时，两个账号的 Embedding 模型须兼容。

定义有误时，错误信息会指出具体的位置，例如 `Mounts[1].To: ...` 表示第二个目录的 `To` 字段。

## 视图中可用的功能

一项功能能否使用，取决于视图是否包含它需要的目录：

| 功能 | 视图需要包含 |
| --- | --- |
| 浏览、读取、检索 | 要访问的目录 |
| 写入、编辑文件 | 要修改的目录，且不是只读 |
| 其他文件操作，如新建目录、复制、移动、删除、导入和快照 | 自己的目录，保留原路径。会修改的目录不能是只读 |
| 会话和记忆提取 | 自己的整个个人空间 `viking://user/<user_id>`，且不是只读 |
| Compile | 全部一级目录，且不是只读 |

技能、规则等其他功能也是如此。缺少目录时会返回 `403`，错误信息会指出缺少哪个目录。

`find`、`search` 没有指定目录时，只在默认检索范围中属于视图的部分查找。要检索视图中的全部内容，请指定 `viking://`。

### 保留全部功能，再加入他人的目录

如果不想限制 Agent，只想多加一份资料，可以列出全部一级目录：

```json
{
  "Name": "full-access-view",
  "Mounts": [
    { "From": "viking://user" },
    { "From": "viking://agent" },
    { "From": "viking://resources" },
    { "From": "viking://system" },
    { "From": "viking://buckets" },
    { "From": "viking://resources/payment-api", "Account": "backend-team" }
  ]
}
```

### 限制

- 账号管理、账号备份与恢复、VikingBot 等作用于整个账号或服务的接口不支持视图，请在未选视图时使用。
- 在视图中检索时，不能按标签筛选。
- Compile 只处理自己的目录，不会读取视图中他人的目录。

## 相关文档

- [视图 API](../reference/api/views.md)
- [CLI 命令参考](../reference/cli/ov.md#ov-view)
- [访问控制与知识共享](access-control.md)
