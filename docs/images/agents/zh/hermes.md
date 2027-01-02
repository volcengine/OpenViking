# 为 Hermes 配置 OpenViking Managed Service

连接 Volcengine 或 BytePlus 托管的 OpenViking，无需安装服务端或配置本地模型。

Volcengine 用户在 [OpenViking 控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing)
开通[托管服务](https://www.volcengine.com/product/openviking-service)，然后从**用户管理**的 **API Key** 中创建密钥。

BytePlus 用户请准备好 OpenViking API Key。
详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

## 安装和配置

在要使用的 Hermes profile 中运行：

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
```

安装时接受依赖安装提示，自动召回和采集需要其中的 Node.js 桥接程序。
如果当前 Hermes 版本已内置 OpenViking，请跳过安装命令；内置版本不提供 Quick Local。

在向导中：

1. 选择 **Personal Agent** 可召回共享上下文和当前发送者的上下文，并保留现有历史设置。
   选择 **Shared Agent** 可在每个群组或话题内共享历史，召回同一 OpenViking 用户
   下所有发送者的上下文。Shared Agent 会要求确认。
2. 若提示已有 OpenViking MCP server，选择 **Replace OpenViking MCP server**；
   保留原配置会取消向导。若出现配置来源选项，选择 **Create new OpenViking profile**。
   也可以复用已保存的 `ovcli.conf`。
3. 选择 **OpenViking Managed Service**，再选择 **Volcengine** 或 **BytePlus**。
4. BytePlus 用户和 Volcengine 用户都只需输入 API Key，向导会提供服务地址。
5. 选择保存位置。**Keep in Hermes only** 保存到 Hermes 的 `.env`。
   **Mirror to OpenViking store** 保存到本地 `ovcli.conf.<name>` 并关联到 Hermes。
   两种方式都会将凭据保存在当前电脑。
6. 保存 OpenViking profile 时，填写名称，例如 `hermes`。这只是本地配置名称，
   不会创建用户或改变访问权限。

旧版插件连接 Volcengine 时使用 **OpenViking Service (VolcEngine Cloud)**，
连接 BytePlus 时使用 **Custom**。

然后启动新的 Hermes 会话：

```bash
hermes
```

外部插件还提供 **Quick Local**，可复用受支持的 Hermes LLM，安装本地服务和
embedding 模型。要求和已知问题见[插件指南](https://hermes-agent.nousresearch.com/docs/plugins/openviking)。

## 查看状态

```bash
hermes memory status
```

确认 provider 为 `openviking`，状态为 `available`。这只表示配置已保存，
不代表服务健康或上下文抽取成功。

## 升级

```bash
hermes plugins update openviking
hermes memory setup openviking
```

升级到 3.x 后需要重新运行一次向导，安装桥接程序并接入服务端工具，然后重启 Hermes。
提示词和 skill 中的 `viking_*` 工具名改为 `mcp__openviking__*`，例如
`mcp__openviking__search`。

## 故障排查

| 问题 | 处理 |
|------|------|
| 插件未安装 | 在该 profile 中运行 `hermes plugins install openviking --enable`。 |
| 使用了其他 provider | 重新运行 `hermes memory setup openviking`。 |
| 状态不是 available | 检查保存的连接设置和关联的 `ovcli.conf`。 |
| 没有 `mcp__openviking__*` 工具 | 重新运行 `hermes memory setup openviking`，再重启 Hermes 或运行 `/reload-mcp`。 |
| 没有自动召回或采集 | Node.js 或桥接程序缺失、版本不符，重新运行 `hermes memory setup openviking` 安装。 |

## 更多信息

- [Hermes 集成](https://docs.openviking.net/zh/agents/hermes)
- [插件指南](https://hermes-agent.nousresearch.com/docs/plugins/openviking)
