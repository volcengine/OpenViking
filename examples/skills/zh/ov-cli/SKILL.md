---
name: ov-cli
description: "管理 Compile 配置、运行历史及变更文件，查询 Privacy 字段引用和凭证，管理 Watch 订阅、共享资源权限（ACL）或查看服务状态时，优先使用 OpenViking CLI（`ov`）。有关 CLI 的问题，以及宿主未提供的操作，也使用本技能。常规搜索、文件操作、记忆管理和任务跟踪优先使用已有的 MCP 工具。"
---

# OpenViking CLI

使用宿主提供的命令执行工具或 shell，以已配置的身份运行 `ov`。OpenViking 的 `find_mcp_tools` 只搜索已注册的外部工具。不要在命令、日志或对话中暴露 API 密钥和环境变量的值。需要结构化输出时使用 `ov -o json ...`。访问被拒绝时，不得切换身份绕过限制。

输入明确时，直接执行文档中的命令。遇到未知选项或语法错误时，查看对应子命令的帮助，例如 `ov snapshot log --help`。用 `ov --help` 查看其他命令组。

## 任务指南

只打开与当前任务有关的指南。以下路径均相对于本文件。

- [Compile](references/compile.md) — 用 `ov compile get <name>` 查看已保存的任务。要查看某次运行的变更，先执行 `ov compile runs list <name>`，再执行 `ov compile runs outputs <name> <task-id>`。创建、更新或启动任务前先阅读指南。
- [Privacy](references/privacy.md) — 用 `ov privacy list <category>` 列出目标。需要字段引用时，用 `ov privacy reference <category> <target-key> <field>` 获取引用，不要解析其值。切勿打开 `current.json`。字段查询、更新和凭证使用方法见指南。
- [ACL](references/acl.md) — 用 `ov acl get <uri>` 查看共享资源权限。更改权限用 `ov acl`，不要写入文件内容。
- **异步任务** — 用 `ov task list` 查找任务 ID，用 `ov task status <task-id>` 查看进度。用户要求取消时，执行 `ov task cancel <task-id>`，然后再次查询状态。状态为 `cancelling` 表示任务仍在停止中。
- **Watch** — 用 `ov task watch ls` 列出自动刷新订阅。用 `ov task watch pause <task-or-uri>` 暂停更新，或用 `ov task watch rm <task-or-uri>` 取消订阅。两种操作都会保留资源。
- **服务状态** — 执行 `ov -o json system status`，报告服务是否已经初始化。
