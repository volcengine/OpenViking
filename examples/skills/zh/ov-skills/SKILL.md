---
name: ov-skills
description: 通过 `ov skills` CLI 管理、安装、更新、移除或校验 OpenViking 技能。用户明确要求管理技能，提到 `ov skills`、`install skill`、`update skill`、`delete skill`、`validate skill`，或智能体需要查询 OpenViking 服务端有哪些可用技能时，加载本技能。
compatibility: OpenViking CLI 已通过 `~/.openviking/ovcli.conf` 完成配置
version: 1.1.0
last_updated: 2026-09-18
---

# OpenViking（OV）技能管理

`ov skills` 命令组用于管理 OpenViking 上的智能体技能：从本地目录、Git 仓库、GitHub URL 或原始文本安装技能；列举、搜索、查看、更新和移除技能；在本地校验技能格式。`ov add-skill` 与 `ov skills add` 是同一命令，接受相同的选项。

## 目标

指导智能体在技能管理的各个环节正确调用 `ov skills` 子命令，不猜测选项、来源类型或更新行为。

## 加载时机

- 用户明确要求管理技能，例如 `ov skills ...`、`install skill`、`update skill`、`delete skill`、`remove skill`。
- 用户要求校验 SKILL.md 或技能目录。
- 用户要求查找或搜索已安装的技能。
- 用户要求查看技能的内容、文件或来源。
- 智能体需要先了解有哪些可用技能，再从中选择。

## 输入

| 名称 | 是否必填 | 说明 |
|---|---|---|
| `subcommand` | 是 | 可选 `list`（别名 `ls`）、`find`、`add`、`show`、`update`、`remove`（别名 `rm`、`delete`）或 `validate` |
| `argument` | 视子命令而定 | `show`/`update`/`remove` 接受技能名；`find` 接受查询字符串；`add` 接受来源路径、URL 或 SKILL.md 原始文本；`validate` 接受本地路径 |
| `root` | 否 | 通过 `-p` 指定技能根 URI：`viking://~/skills`（个人）或 `viking://agent/skills`（账号内共享）。`add` 默认使用个人根目录；`list`/`find` 搜索两个根目录；`show`/`update`/`remove` 按名称查找时，先找个人副本，再找共享副本 |
| `level` | 否 | `show`/`find` 的 `-L`/`--level`：`0`（摘要）、`1`（概览）、`2`（完整 SKILL.md） |

## 操作流程

1. 确认用户想做什么，选择对应的 `ov skills <subcommand>`。
2. 使用 `add` 时，确定来源类型（本地目录、本地文件、Git URL、GitHub tree URL 或原始文本）。如果来源可能包含多个技能，先执行 `ov skills add <source> --list`，再用 `--skill` 指定要安装的技能。
3. 只使用 `examples/commands.md` 列出的选项组装命令。`-p` 在 `list`/`find`/`show` 中的长选项是 `--uri`，在 `add`/`update`/`remove` 中则是 `--parent-auto-create`。需要机器可读输出时，加全局选项 `-o json`。
4. 执行命令并报告结果。

## 权限与确认

- `ov skills add` 可能下载并安装外部代码；用户提供不受信任的 URL 时，先核实来源。
- `ov skills update` 和 `ov skills remove` 一律要求确认；若来源解析出多个技能，`ov skills add` 也会要求确认。没有终端时，命令会失败并提示 `requires confirmation. Pass --yes to skip the prompt.`。先在对话中取得用户确认，再加 `--yes` 重试。
- `ov skills remove --all` 是破坏性操作，执行前须向用户确认。
- `ov skills update` 会就地替换技能内容，不保留旧版本。

## 输出

- 直接向用户返回 CLI 输出：默认为表格；加 `-o json` 输出 JSON（`show` 也接受 `--format json`）。
- 如遇错误，报告错误并给出修复建议。

## 核验

- `add` 后，`list` 应包含新技能。若未传 `--wait`，处理可能仍在后台进行；用 `ov task status <task_id>` 查看。
- `remove` 后，`list` 中不应再有被移除的技能。
- `update` 后，`show <name> --level 2` 应显示更新后的 SKILL.md，`show <name> --source` 应显示记录的来源。

## 使用边界

- 使用用户提供的技能名或 URL，不要编造。
- 没有用户的明确确认，不得执行 `ov skills remove --all`。
- 不要在智能体的 shell 中不带技能名执行 `ov skills remove`，因为它会打开需要终端的交互选择器。
- 移除技能应使用 `ov skills remove`，而不是 `ov rm`。只有 `ov skills remove` 还会删除技能的隐私配置。

## 配套资料

- `docs/upgrade-guide.md` — 如何从通用文件系统命令迁移到 `ov skills`。
- `examples/commands.md` — 按场景列出的常用命令。
- `docs/source-types.md` — 支持的来源格式和 URL 写法详解。
