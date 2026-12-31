## 步骤1：安装

1. 安装 OpenViking 插件（需要 OpenClaw 2026.8.1 或更高版本）：

   ```bash
   openclaw plugins install clawhub:@openviking/openclaw-plugin
   ```

2. 运行配置向导，服务地址填 `{{OPENVIKING_BASE_URL}}`，API Key 填当前页面提供的 key：

   ```bash
   openclaw openviking setup
   ```

   也可以一步完成配置，key 放在 `OPENVIKING_API_KEY` 中：

   ```bash
   openclaw openviking setup --base-url {{OPENVIKING_BASE_URL}} --api-key "$OPENVIKING_API_KEY"
   ```

   PowerShell 中把 `"$OPENVIKING_API_KEY"` 写成 `$env:OPENVIKING_API_KEY`。

3. 配置 `peer_role`：`peer_role` 决定对话关联谁的上下文，并非权限角色。默认值 `sender` 按消息发送者区分，`assistant` 按 Agent 区分，`none` 不区分。如需调整，可执行以下命令：

   ```bash
   openclaw openviking setup --reconfigure
   ```

4. 重启 Gateway 使配置生效：

   ```bash
   openclaw gateway restart
   ```

## 步骤2：验证

1. 在终端执行如下命令检查接入状态：

   ```bash
   openclaw openviking status
   ```

2. 返回如下结果即表示接入成功：

   ```text
   🦣 OpenViking Plugin Status

     Status: Configured
     mode:      remote
     baseUrl:   `https://api.vikingdb.cn-beijing.volces.com/openviking`
     apiKey:    set
     peer_role: sender
     accountId: not set
     userId:    not set
     slot:      active

     ✓ Server reachable (version: v0.x.xx.x)
   ```

## 故障排查

| 问题 | 处理 |
|---|---|
| 插件未生效 | 重跑安装，再执行 `openclaw gateway restart` |
| 401 / 403 | 检查鉴权凭据 |
| 升级后找不到旧工具或 `/ov-search` 等命令 | 改用 `openviking__search`、`openviking__remember` 等 `openviking__*` 工具，详见[升级说明](https://docs.openviking.net/zh/agents/openclaw#升级说明) |

## 参考

- 手动配置文档：[OpenClaw](https://docs.openviking.net/zh/agents/openclaw)
- 源码：[examples/openclaw-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin)
