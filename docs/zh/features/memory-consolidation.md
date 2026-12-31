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
