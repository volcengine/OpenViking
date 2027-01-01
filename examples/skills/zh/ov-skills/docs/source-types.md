# 支持的技能来源类型

## 本地目录

目录根部必须包含 `SKILL.md`，目录中的所有文件都会随包作为附件上传。CLI 会将目录打成 ZIP 包后上传，因此该路径必须存在于运行 `ov` 的机器上。

```
./my-skill/
  ├── SKILL.md
  ├── helper.py
  └── templates/
      └── template.txt
```

```bash
ov skills add ./my-skill
```

## 本地 SKILL.md 文件

只提供一个 `SKILL.md` 文件时，不会包含附件。

```bash
ov skills add ./my-skill/SKILL.md
```

## Git 仓库 URL

支持以 `https://`、`http://`、`git@`、`ssh://` 或 `git://` 开头的 URL。服务端会克隆仓库，并安装每个含有 `SKILL.md` 的目录。如果发现多个技能，`ov skills add` 会要求确认；可先用 `--list` 查看，再用 `--skill` 选择。

```bash
ov skills add https://github.com/org/skills-repo.git
ov skills add git@github.com:org/skills-repo.git
```

## GitHub tree URL

GitHub tree URL 支持从单一仓库（monorepo）中单独安装指定技能。

### 单个技能的路径

URL 路径直接指向某个技能目录：

```bash
ov skills add https://github.com/anthropics/skills/tree/main/skills/algorithmic-art
```

这会安装 `algorithmic-art` 技能。

### 从技能集合中选择

URL 指向包含多个技能的父目录。`--skill` 匹配技能目录名（多个名称用逗号分隔，用 `"*"` 表示全部）：

```bash
ov skills add https://github.com/anthropics/skills/tree/main/skills --skill brand-guidelines
```

### 含斜杠的分支名

只要技能路径位于 `skills/...` 下，就支持名称中含 `/` 的分支：

```bash
ov skills add https://github.com/org/repo/tree/feature/new-ui/skills/my-skill
```

### 预览可用技能

使用 `--list` 查看来源中有哪些技能，不执行安装：

```bash
ov skills add https://github.com/anthropics/skills/tree/main/skills --list
```

## 原始文本

可以将 SKILL.md 文本本身作为来源参数：如果输入既不是现有本地路径，也不是 Git URL，就会作为 SKILL.md 内容发送。把文本放在 `--` 之后，避免开头的 `---` 被解析为选项；其他选项都放在 `--` 之前：

```bash
ov skills add -- "$(cat <<'EOF'
---
name: inline-skill
description: Created inline
---
# Inline Skill
Content here.
EOF
)"
```

## 来源元数据

安装技能时，来源会记录在 `.source.json` 中（隐藏文件，不出现在 `--files` 的结果中）：

| 来源类型 | 记录字段 |
|---|---|
| Git | `type=git`, `source`, `clone_url`, `ref_name`, `subdir`, `skill_name` |
| 本地 | `type=local`、`source`、`path`、`skill_name` |
| API / 原始文本 | `type=api`、`source`（`inline_content` 或 `temp_upload`）、`operation`、`skill_name` |

只有 Git 来源的元数据能让 `ov skills update` 自动刷新技能。本地路径和原始文本安装的技能需要重新提供来源，见 `examples/commands.md` 中的“不同来源的更新行为”。
