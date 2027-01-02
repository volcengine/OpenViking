---
description: 为账号启用资源 ACL、管理用户与用户组对 viking://resources/ 的权限，并安全完成团队内与跨团队知识共享。
---

# 访问控制与知识共享

访问控制列表（ACL）用于控制同一账号内哪些用户或用户组可以读取、写入或管理共享资料（`viking://resources/...`）。个人记忆、私有资料与 Peer 目录始终保持用户隔离边界，不支持配置共享资料 ACL；如需分享其中经验，由所有者整理后发布到已授权的共享目录。

权限继承与目录移动语义见[多租户与访问控制概念](../concepts/multi-tenant-and-access.md)，完整 HTTP/SDK 接口见[管理与 ACL API](../reference/api/acl.md)。

## 共享方式选择

| 场景 | 推荐方式 |
| --- | --- |
| 同一账号内共享资料 | 发布到 `viking://resources/...`，通过 ACL 授权 `user:<id>` 或 `group:<id>` |
| 同一账号内共享个人经验 | 所有者从个人记忆整理为可读文档，发布到 `viking://resources/...` |
| 跨账号交付知识 | 来源方交付已确认内容或导出包；目标方使用自身凭据导入并设置目标 ACL |
| 多人持续共建团队记忆 | 由应用/Agent 工作流编排筛选、发布与更新（不支持自动合并不同用户的私有记忆） |

## 前置条件

先完成[租户、用户与 Peer 隔离](tenancy-and-peers.md)（需先启用[身份认证配置](../operate/security/authentication.md)），准备好团队管理员（`acme-admin`）和普通用户（`acme-alice`、`acme-bob`）的 CLI 连接。账号管理员对共享资料保留隐式 `manage` 权限，验证 ACL 限制时请使用普通 `USER` 身份。

## 1. 开启账号 ACL

账号 ACL 检查默认**关闭**，单独写入权限条目不会自动开启开关。由账号 `ADMIN`（或 `ROOT`）通过 Admin API 开启：

```bash
export OV_URL="http://127.0.0.1:1933"
read -r -s ADMIN_KEY

curl -sS -X PATCH "$OV_URL/api/v1/admin/accounts/acme/configuration" \
  -H "X-API-Key: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"settings":{"acl":{"enabled":true}}}'
# 确认返回 result.settings.acl.enabled 为 true

unset ADMIN_KEY
```

## 2. 创建受限共享目录

默认情况下，`viking://resources/` 对当前账号全员授予 `manage`，子目录继承父目录权限。通过 `acl_mode: "restricted"` 截断继承并显式指定成员权限：

```bash
ov config switch acme-admin
ov mkdir viking://resources/team-knowledge \
  --acl '{"acl_mode":"restricted","entries":[{"principal":"user:alice","level":"manage"},{"principal":"user:bob","level":"read"}]}'
```

| 权限级别 | 允许的操作 |
| --- | --- |
| `read` | 读取、列目录与检索（`ls`、`read`、`find`、`search`） |
| `write` | 包含 `read`，以及写入、创建、删除或移动文件 |
| `manage` | 包含 `write`，以及管理 ACL、删除或移动目录 |

也可以用 Alice 的身份通过 **Python SDK** 创建目录。Alice 在父目录拥有 `manage`，要继续管理受限子目录，还需为自己保留一条直接授权。两种创建方式任选其一。

```python
uri = "viking://resources/team-knowledge"
grants = [
    {"principal": "user:alice", "level": "manage"},
    {"principal": "user:bob", "level": "read"},
]
client.mkdir(uri, acl={"acl_mode": "restricted", "entries": grants})
```

发布文件前，用 Alice 的身份检查目录。账号管理员隐式拥有 `manage`，仅用管理员身份访问无法确认 Alice 的权限。

```bash
ov config switch acme-alice
ov acl get viking://resources/team-knowledge
```

```python
report = client.acl_get(uri)
print(report["acl_mode"], report["effective_entries"])
```

确认 `acl_mode` 为 `restricted`，且 `effective_entries` 只有 `user:alice` 的 `manage` 和 `user:bob` 的 `read` 两条授权。索引更新可能需要几秒钟。若结果不符，先保持目录为空，确认授权后再发布。

## 3. 调整授权、撤销与用户组权限

对该目录拥有 `manage` 权限的成员（本例为 Alice）可增删或调整权限：

```bash
ov config switch acme-alice

# 授予 Bob 写入权限
ov acl grant viking://resources/team-knowledge --principal user:bob --level write

# 降回只读
ov acl grant viking://resources/team-knowledge --principal user:bob --level read

# 撤销 Bob 的直接授权
ov acl revoke viking://resources/team-knowledge --principal user:bob
```

权限生效要点：

- 权限索引更新可能存在数秒延迟；撤销后若立即验证仍可读，可间隔 2 秒重查。
- `ov acl revoke` 仅移除当前节点上的直接授权条目；来自父目录或用户组的权限仍会生效，且不会删除用户已下载的副本。
- **用户组授权：** 协作规模较大时，管理员可通过[管理与 ACL API](../reference/api/admin.md)创建账号内用户组，并将目录授权给 `group:<group_id>`。成员变更从下一次请求生效，无需重签 API Key 或修改目录 ACL。

## 4. 账号内发布与共享知识

发布后的共享资料独立维护，不随个人记忆自动同步。若上一步撤销了 Bob 权限，先恢复其 `read` 权限，再按内容来源选择发布方式。

### 方式 A：服务端直接复制个人资料

若文档已在 Alice 个人资料目录（`viking://~/resources/...`），无需下载即可直接在服务端复制（需源路径 `read` 与目标路径 `write`/`manage` 权限）：

```bash
ov config switch acme-alice

# 复制单文件
ov mkdir viking://resources/team-knowledge/cape-review
ov cp viking://~/resources/cape-review/cape-review.md \
  viking://resources/team-knowledge/cape-review/cape-review.md -o json

# 或将整个目录复制到已存在的父目录
ov cp -r viking://~/resources/cape-review \
  viking://resources/team-knowledge/cape-review -o json
```

服务端复制会连同已有向量记录一起复制，并异步刷新目标父目录摘要（响应中的 `semantic_status` 为 `queued` 或 `failed` 并附 `semantic_error`）。复制生成独立副本，后续修改互不同步；单文件复制会覆盖同名目标，目录复制会合并并保留目标独有文件，详见[文件系统 API](../reference/api/filesystem.md)。

### 方式 B：整理个人记忆并导入本地草稿

1. **检索并整理（Alice）：**
   ```bash
   ov config switch acme-alice
   ov find "Cape 项目的评审约定" --uri viking://~/memories
   ov read "<记忆 URI>"
   ```
   核对后整理为独立 Markdown（`cape-review.md`），仅保留已确认事实及 Bob 有权访问的引用（勿把私有记忆 URI 直接暴露给外部读者）。
2. **导入到受控共享目录（Alice）：**
   ```bash
   ov add-resource ./cape-review.md \
     --to viking://resources/team-knowledge/cape-review --wait
   ov tree viking://resources/team-knowledge/cape-review
   ```
3. **验证检索与权限边界（Bob）：**
   ```bash
   ov config switch acme-bob
   ov find "Cape 项目评审应采用什么格式？" \
     --uri viking://resources/team-knowledge/cape-review
   ov read "<共享正文 URI>"
   ```
   确认 Bob 可检索并读取该文档，同时在只读权限下无法写入 `team-knowledge`，也无法访问 `viking://user/alice/...`。
4. **维护后续更新（Alice）：**
   服务端复制的资料可再次执行 `ov cp`；本地导入的资料可通过 `replace` 原地更新并保留目录 ACL：
   ```bash
   ov config switch acme-alice
   ov write "<共享正文 URI>" --from-file ./cape-review.md --mode replace --wait
   ```

## 5. 跨账号交付知识

ACL 严格限定在单个账号内，`acme` 无法直接授权 `beta` 的用户。跨团队交付步骤：

1. 通过团队约定渠道将确认后的文件（或通过 [OVPack 导入导出](ovpack.md) 生成的导出包）交给目标团队维护人。
2. 在 `beta` 中开启 ACL、创建受限目录，并由 `beta` 成员以自己的凭据导入：
   ```bash
   ov config switch beta-admin
   ov add-resource ./cape-review.md \
     --to viking://resources/team-knowledge/cape-review --wait
   ```

不同账号各自维护独立副本。若多个小组需长期共同维护同一份资料，建议放在同一个账号内，通过用户组与 ACL 划定边界。

## 相关文档

- [身份认证配置](../operate/security/authentication.md)
- [租户、用户与 Peer 隔离](tenancy-and-peers.md)
- [多租户与访问控制概念](../concepts/multi-tenant-and-access.md)
- [管理与 ACL API 参考](../reference/api/acl.md)
- [OVPack 导入导出](ovpack.md)
