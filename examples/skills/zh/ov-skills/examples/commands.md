# `ov skills` 常用命令

`list`、`find` 和 `show` 接受 `-p`/`--uri <root>`；`add`、`update` 和 `remove` 接受 `-p`/`--parent-auto-create <root>`。根目录可以是 `viking://~/skills`（个人）或 `viking://agent/skills`（账号内共享）。所有命令都接受全局选项 `-o json` 来输出 JSON。

## 列举技能

```bash
# 列出已安装的所有技能（个人和共享根目录）
ov skills list

# 仅列出账号内共享的技能
ov skills list -p viking://agent/skills

# 限制条目数（默认 1000）
ov skills list -n 50

# 以 JSON 格式列出
ov skills list -o json
```

## 查找技能

```bash
# 在已安装技能中执行语义检索
ov skills find "video generation"

# 搜索并只返回摘要（L0）
ov skills find "video generation" --level 0

# 指定结果数量上限（默认 10）和分数阈值
ov skills find "API design" -n 5 --threshold 0.3

# 仅搜索个人技能
ov skills find "API design" -p viking://~/skills
```

## 添加技能

### 来自本地目录

```bash
# 添加技能目录（必须包含 SKILL.md）
ov skills add ./skills/my-skill

# 添加后等待处理完成
ov skills add ./skills/my-skill --wait

# 将技能设为账号内共享，而非个人私有
ov skills add ./skills/my-skill -p viking://agent/skills

# 列出目录中可用的技能，但不安装
ov skills add ./skills --list

# 安装目录中的指定技能（--skill 匹配技能目录名，即 --list 输出中的 `path`）
ov skills add ./skills --skill my-skill,another-skill --yes

# 安装目录中的全部技能
ov skills add ./skills --skill "*" --yes
```

### 来自本地 SKILL.md 文件

```bash
ov skills add ./skills/my-skill/SKILL.md
```

### 来自 Git 仓库

```bash
ov skills add https://github.com/org/repo.git
```

### 来自 GitHub tree URL

```bash
# 从 GitHub tree 安装单个技能
ov skills add https://github.com/anthropics/skills/tree/main/skills/algorithmic-art

# 从技能集合中安装指定技能
ov skills add https://github.com/anthropics/skills/tree/main/skills --skill brand-guidelines

# 列出 GitHub tree 中可用的技能，但不安装
ov skills add https://github.com/anthropics/skills/tree/main/skills --list
```

### 来自原始文本

将 SKILL.md 文本本身作为来源，放在 `--` 之后，以免开头的 `---` 被解析为选项。其他选项均放在 `--` 之前。

```bash
ov skills add --wait -- "$(cat <<'MD'
---
name: my-inline-skill
description: A skill defined inline
---
# My Skill
Skill content here.
MD
)"
```

## 查看技能

```bash
# 查看完整技能内容（默认：L0 + L1 + L2）
ov skills show video-generate

# 仅显示摘要（L0）
ov skills show video-generate --level 0

# 仅显示概览（L1）
ov skills show video-generate --level 1

# 仅显示完整 SKILL.md（L2）
ov skills show video-generate --level 2

# 查看附件
ov skills show video-generate --files

# 查看来源信息
ov skills show video-generate --source

# 组合使用选项
ov skills show video-generate --files --source

# 以 JSON 格式查看共享副本
ov skills show video-generate -p viking://agent/skills --format json
```

## 更新技能

```bash
# 更新指定技能（要求确认）
ov skills update video-generate

# 不弹出确认提示地更新多个技能
ov skills update video-generate image-generate --yes

# 更新所有已安装技能（要求确认）
ov skills update

# 不弹出确认提示地更新全部技能
ov skills update --yes

# 等待处理完成
ov skills update video-generate --wait --yes

# 更新共享副本
ov skills update video-generate -p viking://agent/skills --yes
```

### 不同来源的更新行为

| 来源类型 | 更新行为 |
|---|---|
| Git | 重新克隆所记录的仓库并重新处理 |
| 本地路径 / API / 原始文本 | 不会从记录的来源自动刷新。指定技能名更新时，交互终端会提示输入本地路径或 Git URL；没有交互终端则失败。不指定技能名执行 `ov skills update` 时，这些技能会归入 `skipped` |

## 移除技能

```bash
# 移除指定技能（要求确认）
ov skills remove video-generate

# 不弹出确认提示地移除
ov skills remove video-generate --yes

# 移除共享副本
ov skills remove video-generate -p viking://agent/skills --yes

# 交互选择（不传名称；需要终端）
ov skills remove

# 移除全部技能（破坏性操作，先确认）
ov skills remove --all
```

## 校验技能

```bash
# 校验技能目录
ov skills validate ./skills/my-skill

# 校验单个 SKILL.md 文件
ov skills validate ./skills/my-skill/SKILL.md

# 严格校验（名称与目录不匹配等警告视为错误）
ov skills validate ./skills/my-skill --strict
```

### 校验规则

| 检查项 | 严格模式 | 普通模式 |
|---|---|---|
| 缺少 `name` | 错误 | 错误 |
| 缺少 `description` | 错误 | 错误 |
| YAML 前置元数据无效 | 错误 | 错误 |
| 名称与目录不匹配 | 错误 | 警告 |
| 名称超过 64 个字符 | 错误 | 警告 |
| 名称含非法字符 | 错误 | 警告 |
| 描述超过 1024 个字符 | 错误 | 警告 |
| 正文超过 500 行 | 警告 | — |
