---
description: 使用 ov compile memory 在 OpenViking 服务端进程内就地对已有记忆执行去重、合并、拆分与精简，并了解写入边界与安全保证。
---

# 记忆整理

随着长期会话积累，`memories/` 下可能出现同一对象的重复条目、分散在不同文件中的事实或冗余表达。**`ov compile memory`** 直接在 OpenViking 服务端进程内对**已有记忆**执行就地去重、合并、拆分与精简——**无需安装或启动 VikingBot / Compile Runtime**。

> 与 Skill 编译不同，`ov compile create` 不支持 `skill="memory"`——记忆整理始终是一次性就地执行，且不接受 `--from`。

## 运行记忆整理

```bash
# 整理当前用户 memories 根目录下全部已启用类型（--to 默认 viking://~/memories）
ov compile memory \
  --instruction "整理已有记忆，保留独立事实，不要合并不同对象"

# 限定到单个记忆类型目录（如 entities、preferences）并显式指出别名
ov compile memory \
  --to viking://user/<user_id>/memories/entities \
  --instruction "阿珍就是陈静娴，请合并并保留所有独立事实"
```

提交后返回后台任务 ID，通过 `ov task status <task_id>` 轮询完成状态。

## 升级后按主题整理偏好 {#upgrade-preferences}

旧版会在 `preferences/` 下再建一层人名目录。同一个人的偏好可能散落在账号名和昵称下。新版内置模板沿用当前用户或 Peer 的空间，直接按主题保存，方便你在一个文件里查看和修改同一类偏好。

**通常无需执行命令。** 升级后首次成功提交并完成含偏好的长期记忆抽取时，后台会为本次启用的个人空间和涉及的项目空间分别运行 `preferences_flatten_v2`。未使用的项目等下次使用时再整理。日常抽取只写根目录主题文件。提交完成时，后台任务可能仍在运行。

系统在写入前保存快照。模型结合当前用户 ID、旧卡归属和原文判断每张卡属于谁。代码保留目标原文，追加本人旧卡内容并跳过整段完全相同的文字。不同措辞可能重复。发现新旧偏好冲突时应保留旧卡供核对。明确只描述他人的旧卡会单独删除，其关联不会转到本人卡。混合多人、归属冲突和依据不足的卡会留在原处。

用 `ov task list --task-type compile` 找到任务，再用 `ov task status '<task_id>' -o json` 查看 `migration_id`、`snapshot_oid` 和待核对路径 `review`。整理完成或标记为待核对后，该版本不会再次自动运行。写入前失败可在后续提交重试，总共最多三次。写入中断或验证失败时，请核对受影响文件与快照。

例如，当前用户是 `alice`，下表列出预期变化。路径均相对 `preferences/`。

| 文件 | 整理前 | 预期结果 |
| --- | --- | --- |
| `alice/editor.md` | 用 Vim，按 `jj` 退出插入模式 | 内容完整合入下方文件后删除旧卡 |
| `editor.md` | 使用 Dracula 深色主题 | 保留主题设置，补入 Vim 和 `jj` 快捷键。文件不存在时新建 |
| `bob/editor.md` | Bob 使用 Emacs | 确认整张卡属于 Bob 后单独删除 |
| `guest/editor.md` | 使用 Sublime Text，未说明是谁 | 保留，列入待核对路径 |

### 手动整理剩余文件（可选）

确认旧卡的归属后，可以单独运行以下命令。手动整理使用你提供的指令。以下示例要求保留他人文件。

**先核对范围并保存快照。** 用偏好所属用户的身份运行。整理项目偏好时，把 `target` 换成对应的 `viking://user/<user_id>/peers/<peer_id>/memories/preferences`。省略 `--to` 会扩大整理范围。

> 整理会直接修改文件。先检查同名卡片。如果 `alice/editor.md` 实际记录的是 Bob 的习惯，请先纠正归属。模型看不到原始对话，可能把这条偏好误记到 Alice 名下。

```bash
target='viking://~/memories/preferences'
ov ls "$target" -r -s
ov snapshot commit -m 'Before preference consolidation' --paths "$target" -o json --compact=false
```

**确认快照成功并记下 `commit_oid`，再提交整理。** 如果你确认某个旧昵称属于自己，可以在指令中补充。

```bash
ov compile memory --to "$target" \
  --instruction "每份文件只读一次。将确认属于我的旧偏好从人名子目录合入当前目录的同主题文件。\
带 legacy_owner 或 user 的旧卡只能作为来源。目标必须是根目录下没有归属字段的主题文件，缺少就新建。\
保留双方所有独立偏好，完整合入后用目标替换旧卡。其他人或归属不明的卡片保持原样。" \
  -o json --compact=false
```

**核对实际变化。** 将下方占位符换成返回的 `task_id`，重复查询直到任务结束，再检查目录和正文。

```bash
ov task status '<task_id>' -o json --compact=false
ov ls "$target" -r -s
ov read "$target/editor.md"
ov read "$target/guest/editor.md"
```

即使状态为 `completed` 且 `result.errors` 为空，也要核对 `adds`、`updates` 和 `deletes`。检查原有偏好是否全部保留，确认没有误删归属不明确的卡。

如果合并方向或归属有误，先用 `ov snapshot restore '<commit_oid>' "$target" --dry-run` 预览[恢复范围](snapshots.md)，检查是否会覆盖快照后的其他修改。

## 范围与安全边界

- **作用范围**：`--to` 接受 `memories` 根目录（存在时包含 `profile.md`）或单个记忆类型目录（如 `.../memories/entities`）。静态指令 `soul.md`、已禁用/未注册类型以及 `peers/*/memories` 默认不纳入；整理 Peer 记忆需显式将 `--to` 指向该 Peer 的记忆根目录。
- **严格写入边界**：所有显式新建、更新、改名、删除、替换与显式链接都必须落在 `--to` 范围内，越界会在落盘前整批拒绝（为维护引用完整性自动更新相邻类型的 links/backlinks 仍被允许）。
- **保守合并与事实保留**：不凭空新增事实，仅合并明显同一身份的对象；模型无法自动推断的别名应通过 `--instruction` 显式说明。改名会先写新 URI、迁移 links/backlinks 再删除旧 URI（体现在 `adds` + `deletes`）；目标 URI 已存在时报冲突而不静默覆盖。
- **依赖原始消息的类型**：整理过程不读取原始对话消息，因此不能新建依赖消息的记忆类型（含内置 `events`、`trajectories`），但允许在存在合法替代时删除既有条目。

## 检查结果与部分成功处理

任务完成后返回每个记忆类型的文件 URI 变更清单（`adds`、`updates`、`deletes`）、计数、`trace_id` 与 `errors`：

```json
{
  "memory_type": "entities",
  "trace_id": "tr_01abc",
  "adds": [],
  "updates": ["viking://user/xiaomei/memories/entities/person/陈静娴.md"],
  "deletes": ["viking://user/xiaomei/memories/entities/person/阿珍.md"],
  "total_adds": 0,
  "total_updates": 1,
  "total_deletes": 1,
  "errors": []
}
```

> 部分成功时任务状态仍可能标记为 `completed`，失败项记录在 `errors` 数组中——调用方和自动化脚本务必同时检查 `errors`。

## 相关文档

- [上下文编译](context-compilation.md) — Skill 编译机制、命名配置与沙箱环境
- [知识编译场景](compile-workflows.md) — LLM Wiki、知识图谱、日报与知识蒸馏
- [记忆与会话](memory-and-sessions.md) — 会话记忆提取、User/Peer 作用域与 `memory_diff.json` 审计
- [快照与版本管理](snapshots.md) — 在大规模整理前提交快照以便比对和回滚
