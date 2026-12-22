---
description: 使用类 Unix 文件系统操作浏览、读写、移动、打标与重建索引 viking:// 目录树，并了解权限可见性与受管路径边界。
---

# 文件系统

OpenViking 将所有资源、记忆、技能、规则与会话统一组织在 `viking://` 虚拟文件系统中，提供类 Unix 的目录浏览、正文读写、移动复制、标签管理与路径匹配能力。

完整 HTTP/SDK 参数与 WebDAV 挂载接口见[文件系统与 WebDAV API](../reference/api/filesystem.md)和[内容 API](../reference/api/content.md)；URI 命名空间规范见 [Viking URI](../concepts/viking-uri.md)。

## 目录浏览与分层读取

Agent 与用户通常按 **目录结构 → 摘要/概览（L0/L1）→ 正文（L2）** 的顺序渐进式读取上下文：

```bash
# 列出目录子项，可按名称/修改时间排序或按标签过滤
ov ls viking://resources/ --sort-by name --include-tags

# 查看多级目录树（可附带 L0 摘要或仅列目录）
ov tree viking://resources/docs --level-limit 3 --include-abstract

# 查看元数据、有效权限 access 与向量记录计数
ov stat viking://resources/docs/api.md

# 按层级读取目录摘要、概览或文件正文
ov abstract viking://resources/docs/
ov overview viking://resources/docs/
ov read viking://resources/docs/api.md --offset 0 --limit 200
```

如需在多目录下按文件名或文本模式精确查找，可使用 `ov glob` 与 `ov grep`：

```bash
ov glob "**/*.md" -u viking://resources/docs
ov grep "rate_limit" -u viking://resources/docs --tags team=backend
```

## 创建、写入、复制与移动

文件系统变更操作在路径锁保护下写入 RAGFS，并按需触发异步语义队列与向量索引刷新（见[上下文提取](../concepts/extraction.md)）：

```bash
# 创建目录（可附初始 L0 描述与目录级 ACL）
ov mkdir viking://resources/project-x --description "Project X 设计与接口资料"

# 直接写入或追加文件正文，可选附带标签与同步等待索引完成
ov write viking://resources/project-x/notes.md \
  --content "# 发布说明\n\n本周完成权限收敛。" \
  --tags team=core,env=prod --wait

# 复制、移动/重命名与删除
ov cp viking://resources/project-x/notes.md viking://resources/archive/notes.md
ov mv viking://resources/project-x/notes.md viking://resources/project-x/release-notes.md
ov rm viking://resources/archive/notes.md --wait
```

写操作关键行为：
- **直接写已有 L0/L1**：通过 `write` 更新已有 `.abstract.md` 或 `.overview.md` 正文时，仅重建对应向量，不重跑语义生成；编辑 L0 会自动标记为 `maintenance: manual` 以防后续自动刷新覆盖（见[上下文模型](../concepts/context-model.md)）。
- **复制语义**：`cp` 连同已有向量记录一起复制并异步刷新目标父目录摘要；单文件复制覆盖同名目标，目录复制合并并保留目标独有文件。

## 标签管理与索引重建

除目录层级外，可以为文件或目录打上 `k=v` 显式标签，用于 `ls`、`tree`、`grep`、`glob`、`find` 和 `search` 过滤：

```bash
# 读取扩展属性或更新标签（支持 replace / append / clear）
ov attrs set-tags viking://resources/project-x --tags team=core,stage=beta --recursive
ov attrs get viking://resources/project-x

# 手动重建向量，或连同目录 L0/L1 语义一并重建
ov reindex viking://resources/project-x --mode vectors_only --wait
ov reindex viking://resources/project-x --mode semantic_and_vectors --wait
```

## 权限可见性与受管路径边界

- **有效权限 `access`**：`ls`、`tree` 和 `stat` 返回调用方对每个条目的有效权限（`denied`、`container`、`read`、`write`、`manage`）。在共享 `viking://resources/` 下，无权读取的直接子项仅以占位项返回（`access: "denied"`）；`container` 表示仅可穿过该目录到达获授权的后代子目录。
- **受管只读目录**：`viking://system` 对普通角色与账号 `ADMIN` 只读；托管 MCP 工具目录（`viking://~/tools`、`viking://agent/tools`）和标准 Skill 路径禁止用普通 `mkdir`、`rm`、`cp`、`mv` 修改，请分别使用 `ov mcps` 与 `ov skills` 管理。
- **可选 WebDAV 访问**：如需将 `viking://resources` 挂载到本地文件管理器，可按[文件系统与 WebDAV API](../reference/api/filesystem.md)中的 WebDAV 小节配置。

## 相关文档

- [Viking URI](../concepts/viking-uri.md) — 作用域划分、`~` 个人别名与目录规范
- [上下文提取](../concepts/extraction.md) — FS 写入如何触发语义队列与向量化
- [快照与版本管理](snapshots.md) — 对目录变更提交快照、比对差异与恢复
- [访问控制与知识共享](access-control.md) — 共享目录 ACL 与跨目录发布复制
- [文件系统与 WebDAV API](../reference/api/filesystem.md) — 完整 HTTP 与多语言 SDK 契约
