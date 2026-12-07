# OpenViking OpenClaw 插件运维与开发指南

插件负责采集、召回、服务端 MCP 工具连接和 peer 身份。OpenClaw 负责原生历史与压缩。最低版本为 OpenClaw 2026.8.1；安装步骤见 [INSTALL-ZH.md](../INSTALL-ZH.md)，完整配置与迁移表见 [配置参考](./openviking-plugin-reference.md)。

## 接入与验收

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url <URL> --api-key <API_KEY> --json
openclaw gateway restart
openclaw openviking status --json
```

确认 `configured=true`、`slotActive=true`、`health.ok=true`。然后通过有真实发送人的渠道发起一轮对话，检查上下文中的 `<openviking-context>`，服务端会话中的用户消息 peer，以及一次 `openviking__search` 调用。触发压缩后确认服务端提交，同时 OpenClaw 继续管理自己的历史。

setup 会设置 `plugins.entries.openviking.hooks.allowConversationAccess=true`，但保留显式拒绝。没有授权时，`before_prompt_build` 不会注入召回，`assemble` 不再补召回。

## 身份与工具

默认 `peer_role=sender`；主人消息也按发送人归属，助手、工具消息不带发送人 peer。同一人的跨渠道 ID 不自动合并。显式 `none` 保持共享用户记忆。`assistant` 的采集与召回使用 agent peer，工具则没有 agent peer，因为 SDK 连接解析器拿不到 agent ID。

工具直接来自 `/mcp`，名称为 `openviking__<服务端工具名>`。以宿主实时 schema 为准，不维护插件工具参数副本。常用工具为 `find`、`search`、`read`、`list`、`remember`、`rule_search`、`session_history`，均带上述前缀。

`openviking__remember` 只确认提交后台抽取，不保证已经新增记忆。`openviking__session_history` 要显式传入注入上下文中的 session。远端导入不再自动打包 OpenClaw 本机文件。

MCP 工具属于 `bundle-mcp` / `group:plugins`，受宿主 allow/deny、agent 和沙箱策略限制。没有发送人的运行和 CLI 后端不可使用该连接。已有 `mcp.servers.openviking` 会被插件解析器接管，独立服务器应另取名称。

## 生命周期与投递

`session_start` 对应 flow start；首个 prompt 注入 profile；`before_prompt_build` 召回；`commitTurn` / `afterTurn` 采集；压缩前后分别触发 `compactSoon` / `compacted`；重置和非压缩结束触发 end。同轮重试复用召回上下文，压缩后重新注入 profile。

实际发布的 OpenClaw 2026.8.1 已通过 `commitTurn` 投递主会话，且不会再调用该轮的 `afterTurn`。插件按收到的回调采集，不按版本号跳过；独立 runner 仍用 `afterTurn`。`commitTurn` 只在服务端接收该轮后确认；否则抛错，由 OpenClaw 把该轮留在 outbox 里重新投递。确认丢失时可能重复，不能把 turn ID 当成已实现的服务端去重。

普通提交由服务端会话策略控制，空闲提交需服务端开启 `memory.session_auto_commit.enabled`。会话结束和压缩仍主动提交。配置只来自 OpenClaw 配置和插件原有环境变量，状态与离线队列保存在 OpenClaw 自己的状态目录，不与编码宿主共享。

## 升级与排障

旧托管模式统一按 native 运行；原 trace、运行时 query config、手写工具和导入 slash command 均已删除。旧配置键仍接受并提示，不必先删配置才能启动。自定义 prompt、skill 应按 MCP schema 更新工具名。

```bash
openclaw openviking status --json
openclaw config get plugins.slots.contextEngine
openclaw logs --follow
```

需要召回细节时，为 Gateway 进程设置 `OPENVIKING_DEBUG=1` 再查看日志。无召回先查对话授权、当前 peer 和服务器响应；无工具先查 requester、后端和宿主工具策略。采集成功但无新记忆时，检查服务端提交策略和抽取日志。不要把凭据写进验收报告。

## 开发与打包

在插件目录运行：

```bash
node ../memory-plugin-shared/sync.mjs
npm ci
npm run typecheck
npm test
npm run build
```

共享 flow 由第一条命令生成到 `shared/`，该目录不提交（`npm run prepack` 和 `build.sh` 也会生成）。源码 ref 安装由 ov-install 按 `install-manifest.json` 的 `files.sources` 直接下载同一 ref 的 `examples/agent-hook-plugin/lib/`。发布包必须带 `dist/`、共享 `.mjs` 模块、清单和 skills；备份安装路径还需要完整源文件清单，见 [package contract](./openviking-install-package-contract.md)。

升级插件与升级服务器是两次独立操作。回滚时安装经过验证的旧插件版本，恢复对应配置备份并重启；切换 peer 模式不会自动迁移已抽取记忆。

开启 debug 后，共享 flow 的诊断日志位于 `$OPENCLAW_STATE_DIR/openviking/debug.log`（默认 `~/.openclaw/openviking/debug.log`）；同时检查 Gateway 日志中的插件提示。
