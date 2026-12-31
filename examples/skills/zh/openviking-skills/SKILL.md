---
name: openviking-skills
description: >
  查找、使用、创建、安装、共享、更新和迁移 OpenViking 中的智能体技能（viking://~/skills 和 viking://agent/skills）。
  当搜索结果或宿主注入本次会话的 <available-skills> 列表中出现适合任务的技能，或任务看起来可由已有技能完成时使用。
  用户要求根据文本、Git 仓库或本地文件夹编写、保存、安装或共享技能，希望技能能在所有宿主和机器上使用，
  或希望将本地技能（~/.claude/skills、~/.agents/skills、~/.cursor/skills）迁入 OpenViking 时，也应使用。
  例如：“upload my skills”“save this as a skill”“迁移本地 skill”“把 skill 存到 OpenViking”“新建一个 skill”。
  本技能介绍 add_skill 工具、如何运行技能的辅助文件，以及哪些本地技能必须留在本地。
---

# OpenViking 技能

OpenViking 像保存记忆一样将技能作为数据保存，因此连接到同一账号的所有宿主和机器都能取用。每个技能占一个目录，包含 `SKILL.md` 和可选的辅助文件（`scripts/`、`references/` 等）：

- `viking://~/skills/<name>/`：用户自己的技能（`viking://~` 会展开为 `viking://user/<user_id>`）。
- `viking://agent/skills/<name>/`：与整个账号共享的技能。

不同宿主可能为同一个工具加上不同前缀（如 `mcp__openviking__add_skill`、`openviking_add_skill`）。`viking://` URI 是数据库路径，绝不要传给本地文件工具或 shell 命令。

## 查找技能

1. `find(query="<what the task needs>", context_type="skill")` 会从两个根目录按与任务的相关性排序，每个技能返回一条结果，指向其 `SKILL.md`。此方法适用于所有宿主，先从这里开始。
2. 如果会话开始时有 `<available-skills>` 块，会先列出个人技能，再列出共享技能。并非每个宿主都会注入这个列表。它只是会话开始时的快照；技能太多时可能省略描述，或以“+N more”一行结尾，因此列表中没有某个名称，并不能证明该技能不存在。
3. `search(query=..., mode="context")` 会把相关技能编入上下文摘要；类型为 `skills` 的条目就是技能。
4. `tree(uri="viking://~/skills", level_limit=1, include_abstract=true)` 会列出带描述的完整目录；对 `viking://agent/skills` 同样适用。`list` 只显示名称。

## 使用技能

- 用 `read` 读取 `<skill uri>/SKILL.md`，按其中的步骤执行任务。技能的优先级不高于用户要求或当前对话。
- 个人技能与共享技能同名时，用个人技能。
- 如果文件头（frontmatter）列出了 `allowed-tools`，只使用其中的工具。
- 本地同名技能优先：宿主已经加载了它。

当 SKILL.md 依赖辅助文件时：

1. 用 `list(uri="<skill uri>", recursive=true)` 查看有哪些文件。
2. 用 `read` 读取任务需要的每个文件，按其相对路径写入 `~/.openviking/skills/<name>/`；对脚本执行 `chmod +x`。
3. 在该目录中运行它们。

跳过服务端生成的附属文件（`.abstract.md`、`.overview.md`、`.source.json`）。`read` 只返回文本：如果安装了 `ov` CLI，二进制文件用 `ov get <uri> <local path>` 获取，否则告知用户。

## 创建或修改技能

1. 起草完整的 SKILL.md：

   ```markdown
   ---
   name: pr-review
   description: 按团队检查清单审查拉取请求。用户要求审查、批准或检查 PR 时使用。
   ---

   # PR 审查

   1. ...
   ```

   - `name`：只用 ASCII 字母、数字、`-` 和 `_`，最多 64 个字符。它也是目录名。
   - `description`：语义搜索只索引这段文本。用用户会输入的措辞，说明技能做什么、何时使用。
   - 文件头只保留 `name`、`description`、`allowed-tools`、`tags` 和 `metadata`。其他信息（版本、作者等）必须放在 `metadata:` 下，否则会被丢弃。
2. 用 `read(uri="<root>/<name>/SKILL.md")` 在目标根目录检查名称。个人技能的 `<root>` 是 `viking://~/skills`，共享时是 `viking://agent/skills`。如果已存在，`add_skill` 会直接替换而不询问：先向用户展示哪些内容会改变，确认后才安装；也可以另选名称。
3. 调用 `add_skill(data="<the full SKILL.md text>")`。除非另设 `target_uri`，否则技能会存入个人技能目录。响应会给出新 URI，可以立即读取，几秒后即可搜到。

更新技能时，先用 `read` 读取其 SKILL.md，编辑文本，再通过 `add_skill` 将完整新文本装回原根目录。共享技能必须在用户确认变更适用于整个账号后，设置 `target_uri="viking://agent/skills"`；如果省略它，`add_skill` 会创建一个优先于共享技能的私有副本。不要用 `write` 或 `edit` 操作技能文件：个人技能子树会拒绝这类操作，共享根目录下这样写则绕过了安装流程。重新安装不会删除新版已不再提供的辅助文件。

## 从仓库或本地文件夹安装

- **Git**：调用 `add_skill(path="https://github.com/org/repo")`；安装单个目录可改用 `.../tree/<branch>/<dir>` URL。如果仓库中有多个技能，先用 `list_only=true` 列出，再传 `skills=["a", "b"]` 选择。若来源不是用户指定的，必须先询问用户，得到同意后才能安装。
- **本地文件夹或 zip**：`add_skill(path="/abs/path/to/skill")` 返回一次性上传 URL。压缩包中的所有文件都会随技能保存，因此打包时要排除版本控制数据和秘密信息：
  `cd <parent> && rm -f /tmp/<name>.zip && zip -r /tmp/<name>.zip <name> -x '*/.git/*' '*/.env*' '*/node_modules/*' '*/.DS_Store'`，
  然后执行 `curl -sS -F "file=@/tmp/<name>.zip" "<upload url>"`，再删除压缩包。响应会列出已安装技能的 URI，无需另行调用工具。如果技能只有 SKILL.md，可直接用 `data=` 提交。
- **`ov` CLI**：已安装时可用 `ov skills add <path or URL>`（`-l` 列出、`-s a,b` 选择、`-p viking://agent/skills` 共享、`-y` 跳过提示）。

## 与整个账号共享

向 `add_skill` 传入 `target_uri="viking://agent/skills"` 即可共享。只有用户要求团队或账号范围内共享时才这样做：整个账号的用户都能看到该技能。

## 删除技能

个人技能与共享技能可以同名。先运行 `ov skills show <name> -p <parent> --format json` 检查；如果没有 `root_uri`，或者它与预期 URI 不一致，立即停止。在指定位置找不到的技能可能被解析为另一个父目录下的同名安装实例。

向用户确认完整 URI，并确认同时删除其 Privacy 中与该技能名关联的值。然后运行 `ov skills remove <name> -p <parent>`。只有确认后才能使用 `--yes`。用 `rm` 或 `forget` 删除目录会遗留 Privacy 值。

要重命名技能，用 `add_skill` 以新名称安装，再移除旧技能。移动或复制目录并不会更改技能名称：技能自身的元数据仍使用旧名。

## 将本地技能迁入 OpenViking

仅在用户要求时执行此流程。用户未明确同意上传某个技能，就不要上传它。

1. **列出候选技能。** 读取下列位置的每个 `*/SKILL.md`：
   - Claude Code：`~/.claude/skills/`、`<repo>/.claude/skills/`
   - Codex：`~/.agents/skills/`、`<repo>/.agents/skills/`
   - Cursor：`~/.cursor/skills/`
   - pi：`~/.pi/agent/skills/`、`<repo>/.pi/skills/`
   - OpenCode：`~/.config/opencode/skills/`、`<repo>/.opencode/skills/`
2. **分类。** 满足下列任一条件的技能*依赖特定环境*，必须留在本地，不应提议上传：
   - 由插件或市场提供（真实路径包含 `/plugins/` 或 `/marketplaces/`），插件更新时会重新安装它；
   - 目录是符号链接，或解析后位于技能目录之外（如 lark-cli 等 CLI 安装程序为自己的技能创建的链接）；
   - 依赖本地二进制文件、CLI 或服务（例如 `metadata.<vendor>.requires.bins`，或步骤中会运行某厂商 CLI）；
   - 名称带有 `lark-`、`volcengine-`、`ve-`、`claude-` 或 `mcp-` 等厂商前缀（前缀只是线索，不是证据，要核查正文）；
   - 名称为 `openviking-skills` 或 `openviking-memory`。

   对其余技能，列出整个目录，包括隐藏文件（`find <dir> -type f`）；既检查 SKILL.md，也检查辅助文件。如果任何文件包含凭证、令牌、`.env` 文件、内部主机名或个人绝对路径，将该技能标记为“先清理”。同时标出 `name`、`description`、`allowed-tools`、`tags`、`metadata` 以外的文件头字段（例如 `disable-model-invocation`、`user-invocable`、`context`、`model`）：OpenViking 会丢弃这些字段，可能导致技能行为变化。其余技能可以迁移。
3. **确认。** 用表格列出名称、路径、判定、一句话理由和目标位置（除非用户希望共享，否则为 `viking://~/skills`）。用户可以更改任一判定；只上传用户批准的技能。
4. **上传。** 只有 SKILL.md 的技能用 `add_skill(data=...)`；带辅助文件的目录按上文打包上传，或在安装了 CLI 的情况下用 `ov skills add <dir>`（先用 `ov skills validate <dir>` 检查格式错误）。OpenViking 要求文件头含 `name` 和 `description`。如果本地技能缺少这些字段，在临时目录中修复副本（名称取文件夹名），绝不要修改用户的原文件。
5. **验证。** `tree(uri="viking://~/skills", level_limit=1, include_abstract=true)` 应列出每个上传的技能名称。随后用 `remember` 记录已迁移和已跳过的技能，避免下次会话重复询问。
6. **保留本地副本**，除非用户要求删除。同名本地技能只是在该宿主中优先使用。从此用 `add_skill` 创建新技能。

## 边界

- 绝不上传依赖特定环境的技能，绝不自行删除用户的本地技能文件。
- 绝不要将凭证写入 SKILL.md；共享根目录对整个账号可见。
- 如何搜索和写入记忆、资源，参见 `openviking-memory` 技能。
- 如果服务端没有 `add_skill` 工具（旧版 OpenViking），有 CLI 时使用 `ov skills add`；否则告知用户服务端需要升级。不要改用 `write`、`edit` 或 `add_resource`：在个人技能根目录下会被拒绝，在 `viking://agent/skills` 下写入的只是普通文件，不会经过安装流程。
