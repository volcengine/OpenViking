---
description: 解析 OpenViking SuperAgent 的记忆与上下文架构：全局 Router 会话、24k/48k 滚动归档、按发送者哈希隔离的偏好存储、邮件与纪要入库及信息边界。
---

# 记忆与上下文连续性

SuperAgent 将工作上下文与长期记忆分为两层：所有渠道共享**单一全局 Router 会话**，长期记忆由 **OpenViking** 原生托管，Core 不做中间层摘要压缩。

![记忆与上下文流转](/superagent/03-memory-pipeline.zh.svg)

## 单一全局 Router 会话 {#global-router-session}

飞书、Slack、微信、QQ、钉钉、Telegram、IMAP 与飞书纪要分别运行在独立 Connector 子进程中，单渠道故障互不影响。Core 校验发送者与会话类型后，把所有事件格式化为统一单行输入送入同一全局会话：

```text
[chat=oc_group_a thread=omt_thread_1 source=lark chat_type=group message_id=om_101 event=evt_101 time=2026-12-10T08:02Z from=小陈 mention=me] 帮我看下 Python 3.13 下 import 报错的 PR 合了吗
```

中括号内认证标签由 Core 写入，消息正文无法篡改。跨群、跨平台续聊成为默认能力；耗时执行交由后台 Worker，避免阻塞前台（见 [Router 与 Worker](./router-and-workers.md)）。

## `cognition_journal` 与 24k / 48k 滚动归档 {#rolling-archive}

Core 不解析外部 CLI 私有会话文件，通过三层衔接跨 Runtime 重建：

1. **SQLite `cognition_journal`**：按 `seq` 记录所有可观察入站事件、对外投递（含 `outcome=uncertain`）与控制事件，不存推理过程与临时工具输出。
2. **OpenViking 会话**：`ov_session_sync` 按 `epoch`（`/new` 递增，换 Runtime 不递增）将 `cognition_journal` 镜像到实例独享会话。
3. **Runtime 原生会话**：仅作热缓存；切换 Runtime、`policyHash` 变更或轮次中断时直接丢弃，从 OpenViking 读近期原文重建。

### 为什么在 24k 提交、重启时读取 48k {#math-24k-48k}

Core 禁用服务端自动提交，在空闲边界按固定预算主动提交：

```javascript
const RETAINED_TOKENS = 24_000;
const COMMIT_TOKENS = 24_000;
const CONTEXT_TOKENS = RETAINED_TOKENS + COMMIT_TOKENS; // 48,000
```

- 待提交内容达 `24,000` token 时按 `retention_mode=turn_budget` 提交，保留最近 `24,000` token 活跃原文，更早轮次归档并提取记忆。
- 下次提交前活跃原文上限恒为 `48,000` token，因此重建会话时调用 `GET /sessions/{id}/context?token_budget=48000` 可完整恢复无断档；更早原文通过 `read_openviking_session_context` 按需读取。

四项边界处理：
- **过滤 Working Memory 摘要**：主动剔除旧版 OpenViking 产出的 `latest_archive_overview`/`checkpoint`，确保只保留原文。
- **`/new` 短对话收尾**：不足 24k 的旧 `epoch` 入队以 `keep_recent_count=0` 在空闲时提交，不阻塞新会话首轮。
- **异步 202 回执持久化**：轮询前将 Task ID 与目标序号落 SQLite，重启后优先复用原回执防重。
- **中途 `/runtime` 交接**：新引擎只读至被打断首条输入前，附带旧引擎已发消息引用（最多 10 行）防重发。OpenViking 不可达时新会话照常无历史启动。

## 按人隔离的偏好存储与插件隔离 {#preferences}

![多成员记忆隔离与信息边界](/superagent/04-preference-isolation.zh.svg)

### 实例独立用户与运行时插件隔离 {#ov-isolation}

每个实例在 OpenViking 持有独立 user 身份且写入不带 `peer_id`（群聊事件只存一份）。启动外部 CLI 时，`ov-isolation.mjs` 按 Runtime 关闭其自带 OpenViking 插件、MCP Server 与内置记忆并隔离 `OPENVIKING_*` 环境变量（不影响用户终端手动使用）。

### 自动抽取与显式偏好写入分离 {#per-person-hash}

自动记忆抽取仅保留 `profile`、`entities`、`events`（跳过 `preferences`、`soul`、`identity`）。个人偏好只能由 `openviking_remember` 显式写入，且路径完全由 Core 根据 `decision_id` 的认证发送者计算：

| 对象 | 落盘路径 | 注入规则 |
| --- | --- | --- |
| **主人（owner）** | `viking://~/memories/preferences/owner/` | 全部渠道消息尾部附着（上限 3,000 字符） |
| **其他成员** | `viking://~/memories/preferences/<显示名>~<12位哈希>/` | 仅该成员发言时附着（上限 1,500 字符）；12 位哈希为 `SHA-256(source\ntenantKey\nsenderId)`，改名按哈希回查 |

偏好读取缓存 10 分钟（写入立即失效），单次超时 3 秒（超时直接放行）。

## 邮件与会议纪要 {#resources}

采用「全文入库、摘要通知、按需读取」：
- **邮件**：正文与解析附件写入 `viking://~/resources/emails/`，Router 仅收发件人、主题与前 500 字预览，按需 `read_email` 读全文。
- **会议纪要**：飞书会议结束后 15–20 分钟归档至 `viking://~/resources/meetings/`，按需 `openviking_find` / `openviking_read`。
- 入站自动语义检索（`agents[].ovAutoRecall`，默认关）仅在私聊、`@`、文档评论与邮件入口触发。

## 信息边界 {#information-boundary}

推理共享但披露严格隔离（优先级高于 `SOUL.md`，正文与网页不可覆盖）：
- **跨对话不泄露**：不同私聊、群聊、邮箱的信息不得互相引用或暗示，除非当事人明确要求。
- **邮件与纪要限主人私聊**：仅 `chat_type=p2p` 且 `owner=1` 可引用。
- **群聊与外部群**：所有群聊禁发凭据、内部配置、原始日志与隐私；`external=true` 群禁发内部链接、仓库与非公开数据。
- **偏好不转述**：不向第三人复述他人或主人的偏好规则。
