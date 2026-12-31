---
name: ov-resources
description: 在 OpenViking 中添加、管理、浏览、搜索、修改或移除资源时使用。当用户明确要求管理资源、搜索上下文，提到 `ov add-resource`、`ov task watch`、`ov export`、`ov import`、`ov backup`、`ov restore`、`ov ls`、`ov tree`、`ov read`、`ov write`、`ov mkdir`、`ov rm`、`ov mv`、`ov find`、`ov search`、`ov grep`、`ov glob`，或智能体需要查看、搜索或整理 `viking://resources/` 命名空间时，加载本技能。
compatibility: 已通过 `~/.openviking/ovcli.conf` 配置 OpenViking CLI
version: 1.0.0
last_updated: 2026-06-08
---

# OpenViking（OV）资源管理

`ov` 的资源命令用于导入外部知识、操作文件系统、通过监视任务定时刷新资源，以及用 ovpack 导入、导出、备份和恢复数据。

## 目标

指导智能体正确调用资源和文件系统命令，不靠猜测选择参数、解释 URI 或判断处理状态。

## 何时使用

- 用户明确要求执行资源操作：`ov add-resource`、`ov task watch`、`ov export`、`ov import`、`ov backup`、`ov restore`。
- 用户要求浏览、读取、写入、创建、移动或删除 `viking://resources/` 下的文件。
- 用户要求搜索上下文：`ov find`、`ov search`、`ov grep`、`ov glob`。
- 智能体需要列出、查看或搜索资源树以获取上下文。

## 输入

| 名称 | 是否必需 | 说明 |
|---|---|---|
| `subcommand` | 是 | 资源命令：`add-resource`、`task watch`、`export`、`import`、`backup`、`restore`；文件系统命令：`ls`、`tree`、`read`、`write`、`mkdir`、`rm`、`mv`、`grep`、`glob`；搜索命令：`find`、`search` |
| `target` | 视命令而定 | 文件路径、URL、Viking URI 或查询字符串 |
| `flags` | 否 | 对应命令的选项，如 `--wait`、`--to`、`--parent`、`--recursive`、`--watch-interval` |

## 操作步骤

1. 确认用户意图，选择对应的 `ov <subcommand>`。
2. 确定操作目标（本地路径、URL 或 Viking URI）。
3. 选用合适的参数构造命令。
4. 执行命令并报告结果。

## 权限与注意事项

- 从外部 URL 执行 `ov add-resource` 可能下载不可信内容；若用户提供的 URL 不可信，先核实来源。
- `ov rm --recursive` 会递归删除内容；操作大型目录前先向用户确认。
- `ov export`、`ov import`、`ov backup` 和 `ov restore` 需要 ROOT 或 ADMIN 权限。
- `ov write` 会原地替换文件内容，不保留旧版本。

## 输出

- 将 CLI 的输出直接返回给用户。
- 如有错误，报告错误并说明建议的修复方式和相关参数。

## 验证

- `add-resource` 后，使用 `ov ls` 或 `ov tree` 确认新资源出现在预期 URI 下。
- `rm` 后，使用 `ov ls` 确认已删除的路径不再出现。
- `write` 后，使用 `ov read` 确认读到的是新内容。
- `ov import` 或 `ov restore` 后，使用 `ov tree` 确认导入的目录结构。

## 使用边界

- 只使用用户提供的路径或 URL，不要自行编造。
- 未经用户明确确认，不要对 `viking://resources/` 这类范围广的路径执行 `ov rm --recursive`。
- 不要将 `ov add-skill` 或 `ov skills` 当作资源命令；技能管理由 `ov-skills` 负责。
- 不要将 `ov add-memory` 当作资源命令；本技能不涉及记忆管理。

## 配套资料

- `docs/add-resource.md`：资源导入、来源类型和异步处理。
- `docs/filesystem.md`：文件系统命令参考（ls、tree、read、write、mkdir、rm、mv、grep、glob）。
- `docs/search.md`：语义搜索（`ov find`、`ov search`）及组合检索策略。
- `docs/watch-management.md`：监视任务的创建、暂停、恢复、触发、更新和移除。
- `docs/ovpack.md`：ovpack 的导出、导入、备份和恢复。
- `examples/commands.md`：按场景整理的常用命令示例。
