---
name: ov-memory-doctor
description: >
  诊断并修复本机的 OpenViking 上下文集成：检查安装（插件是否启用、钩子、MCP 服务器、技能）、客户端配置（ovcli.conf / ov.conf / OPENVIKING_* 环境变量）及与 OpenViking 服务器的连接（可达性、401/403、/mcp）。凡是 OpenViking “不工作”时都适用：没有 <openviking-context> 块、召回为空、采集的消息未写入、OpenViking MCP 工具缺失或调用失败、出现 401/403、状态栏显示离线。刚安装或更新集成、切换服务器或密钥后，或用户询问集成状态时，也使用本技能。触发词：“memory not working”、“context not injected”、“check OpenViking”、“plugin status”、“记忆没生效”、“上下文没注入”、“插件状态”、“连不上 OpenViking”、“recall 为空”、“401”。
allowed-tools: Bash(node *ov-memory-doctor.mjs*)
---

# OpenViking 上下文集成诊断

本技能用于排查 Claude Code、Codex、Cursor、TRAE、TRAE CN、ZCode、Antigravity、Kimi Code、CodeBuddy Code、Qoder CLI、GitHub Copilot、MiniMax Code、OpenCode、pi 和 DeepSeek Harness 中的 OpenViking 上下文集成问题。用户机器上有三类故障容易悄无声息地发生：

- **安装**：检查宿主加载的插件（Claude Code、Codex、Antigravity、Kimi Code、CodeBuddy Code、Qoder CLI、OpenCode、pi、DeepSeek Harness），或安装器写入宿主配置的钩子与 MCP 服务器（Cursor、TRAE、ZCode、GitHub Copilot、MiniMax Code）；同时检查随附的运行时和技能。安装出错时，集成根本不会运行，也不会留下日志。
- **配置**：`~/.openviking/ovcli.conf`、`~/.openviking/ov.conf` 与 `OPENVIKING_*` 环境变量的取值优先级从高到低为：环境变量 → ovcli.conf → ov.conf → 默认值。文件格式错误等同于“没有配置”，集成会静默回退到 `http://127.0.0.1:1933` 且不使用密钥（Claude Code 则会自行禁用集成）；意外残留的环境变量也会静默覆盖文件配置。
- **连接**：自建服务器的 `/health` 即使收到错误密钥也会返回 200，看似连接正常，实际请求却全部返回 401。OpenViking Cloud 的网关连 `/health` 和 `/ready` 也要求认证，因此相同的探测不带密钥会返回 401，不能据此判断 URL 是否正确。

如果配置最终解析出的 URL 指向回环地址，服务器就在本机运行，诊断报告会增加 **Server health** 一节，检查是否有进程监听端口、`ov.conf` 中是否含有会导致服务器拒绝启动的插件专用配置项，以及 `GET /ready` 返回的各子系统自检结果。如果服务器在远端，服务端健康检查只探测 `/ready`。其余服务端问题使用 `openviking-server doctor` 检查，须在服务器自己的 Python 环境中运行。

## 步骤 1：运行诊断工具

根据当前会话所在的宿主，只运行对应的一条命令：

| 宿主 | 命令 |
|---|---|
| Claude Code、Codex、OpenCode、pi、DeepSeek Harness | `node <directory of this skill>/../../scripts/ov-memory-doctor.mjs` |
| Cursor | `node ~/.openviking/agent-integrations/cursor/scripts/ov-memory-doctor.mjs` |
| TRAE | `node ~/.openviking/agent-integrations/trae/scripts/ov-memory-doctor.mjs` |
| TRAE CN | `node ~/.openviking/agent-integrations/trae-cn/scripts/ov-memory-doctor.mjs` |
| ZCode | `node ~/.openviking/agent-integrations/zcode/scripts/ov-memory-doctor.mjs` |
| Antigravity | `node ~/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs` |
| GitHub Copilot | `node ~/.openviking/agent-integrations/copilot/scripts/ov-memory-doctor.mjs` |
| MiniMax Code | `node ~/.openviking/agent-integrations/mcode/scripts/ov-memory-doctor.mjs` |
| Kimi Code | `node "${KIMI_CODE_HOME:-$HOME/.kimi-code}/plugins/managed/openviking-memory/agent-integrations/kimicode/scripts/ov-memory-doctor.mjs"` |
| CodeBuddy Code | `node ~/.openviking/agent-integrations/codebuddy/marketplace/openviking-memory/agent-integrations/codebuddy/scripts/ov-memory-doctor.mjs` |
| Qoder CLI | `node ~/.openviking/agent-integrations/qoder/marketplace/openviking-memory/agent-integrations/qoder/scripts/ov-memory-doctor.mjs` |

在表格首行列出的宿主中，诊断工具与本技能随同一个插件分发；脚本位于本技能目录向上两级的 `scripts/` 下。在 Claude Code 和 Codex 中，脚本会通过环境识别宿主，并转交给该宿主专用的诊断工具（若识别成别的客户端，用 `claude-code` 或 `codex` 作为第一个参数）。如果设置了 `OPENVIKING_HOME`，原本位于 `~/.openviking` 下的副本改为放在该目录下。可选参数：`--json`（机器可读输出）、`--offline`（跳过网络探测）、`--timeout <ms>`（每次探测的超时，默认 5000 毫秒）、`--no-color`（关闭颜色）。

报告包括 Environment（环境）、Plugin install（插件安装）、Configuration（配置）、Workspace（工作区）、Connection（连接）、Server health（服务器健康状况）、Recent activity（近期活动）等部分。Summary（汇总）列出所有 ✗/⚠ 项及对应修复方法。先读完整份报告再动手：一个根因通常会在多处出现，例如密钥错误会同时导致 “api key rejected” 和 “system/status → 401”。

报告从不完整打印 API 密钥。三段式密钥显示为 `account=<a> user=<u> secret=abcd…wxyz`（前两段是经 base64url 编码的身份，解码后可看出密钥所声明的账号和用户）。其他格式显示为 `abcd…wxyz (N chars, unsupported format)`。向用户展示任何结果时都要保留这种遮蔽方式。

## 步骤 2：根据诊断结果定位原因

从上到下处理：先修复第一个 ✗，重新运行诊断后，再看下一项。只有 Claude Code 或 Codex 会报告的问题见 [reference.md](reference.md) 中对应宿主的章节。

| 诊断工具输出 | 含义 | 处理方法 |
|---|---|---|
| `plugin files missing` / `the shared runtime is not assembled beside this integration` | 安装不完整或中断；第一个钩子因模块缺失而退出，宿主不报错 | 重新运行安装器：Windows 在 PowerShell 中执行 `& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --harness <client>`；其他系统执行 `curl -fsSL https://openviking.ai/install \| bash -s -- --harness <client>`。 |
| `<hooks file> not found` / `has no OpenViking hooks` | 从未为此宿主安装集成，或宿主配置被重写后丢失了 OpenViking 条目 | 为此宿主重新运行安装器。 |
| `<hooks file> cannot be parsed` | 宿主配置不是有效的 JSON；安装器拒绝覆盖无法读取的文件 | 与用户一起修复 JSON，再重新运行安装器。 |
| `an installed hook names a script that is not on disk` / `the MCP server points at a proxy that is not on disk` | 安装后运行时目录被移动或删除 | 重新运行安装器。 |
| `<host> has not loaded this plugin` | 插件已部署到磁盘，但宿主未将其列为已安装且启用。CodeBuddy Code、Qoder CLI：安装时宿主 CLI 不在 PATH 中，或插件已在宿主中卸载或禁用。Kimi Code：`plugins/installed.json` 中的插件条目缺失或被禁用 | 如已禁用，在宿主中重新启用；安装器会保留禁用选择。否则重新运行安装器；对于 CodeBuddy Code 和 Qoder CLI，确保宿主 CLI 在 PATH 中。 |
| `OpenCode does not load this plugin` / `loads a plugin that is not on disk` | OpenCode 既没有 `plugins/openviking.js` 包装脚本，配置的插件列表中也没有 `@openviking/opencode-plugin`，或包装脚本指向不存在的目录 | 使用 `--harness opencode` 重新运行安装器。 |
| `OpenCode loads this plugin twice` | 文件包装脚本和 npm 包都已注册，导致所有操作执行两次 | 从插件列表中移除 `@openviking/opencode-plugin`，或重新运行安装器。 |
| `the extension is not installed where pi discovers it` / `the MCP client dependency is not installed` | pi：`~/.pi/agent/extensions/openviking` 下没有扩展，或其 `node_modules` 不完整；后一种情况下 pi 完全无法加载扩展 | 使用 `--harness pi` 重新运行安装器，或执行诊断结果给出的 `npm ci` 命令。 |
| `pi's settings turn this extension off` | pi 的用户或项目 `settings.json` 中有禁用扩展的 `-` 覆盖项；在 `pi config` 中关闭扩展时就会写入该项 | 在 `pi config` 中重新启用。 |
| `no DeepSeek Harness profile … has the plugin` / `installed in profile <p> but turned off` / `enables the plugin but has no copy of it` | DeepSeek Harness 按配置档（profile）加载插件：当前会话的配置档没有该插件，或其 Plugins 页面已关闭插件 | 运行诊断结果给出的 `dsh plugin --profile <p> add` 命令，或在 Plugins 页面启用插件。 |
| `no config outside profile <p>'s cordis.patch.yml` | DeepSeek Harness：连接设置在配置档的补丁文件中，而诊断工具不读该文件，因此连接检查的目标服务器可能与插件实际使用的不同 | 核对该文件中的 `endpoint` 和 `apiKey`，或将连接设置迁移到 `~/.openviking/ovcli.conf`。 |
| `ZCode's hook runner is off` | `~/.zcode/cli/config.json` 中的 `hooks.enabled` 不是 `true`，因此所有钩子都不会触发 | 重新运行安装器，或设置 `hooks.enabled = true`。 |
| `MiniMax Code's user hooks are off` | `${MINIMAX_DATA_DIR:-~/.minimax}/hooks.json` 的顶层 `enabled` 不是 `true`，因此所有钩子都不会触发 | 重新运行安装器，或在该文件中设置 `"enabled": true`。 |
| `no 'openviking' MCP server` / `<mcp file> not found` | 钩子可能正常，但未接入 OpenViking MCP 工具 | 重新运行安装器。 |
| `the installer wrote no MCP server`（提示） | Antigravity 的 `~/.gemini/config/mcp_config.json` 中原本就有 `openviking` 服务器，安装器保留了它，没有再写入第二个 | 无须修复；此时 MCP 诊断针对原有服务器，而非插件。 |
| `the MCP server is tagged for <other client>` | 代理以另一个客户端的名称读取配置 | 为此宿主重新运行安装器。 |
| `skills missing from …` | 技能已被移除，或安装器保留了不是它创建的同名目录 | 重新运行安装器；如果用户同意，先将非安装器管理的目录移到别处。 |
| `this copy was installed for <other client>` | 运行的是为另一个宿主安装的诊断工具副本 | 使用步骤 1 中当前宿主对应的命令。 |
| `ovcli.conf cannot be parsed` / `no usable config` | 如有尾随逗号或注释，文件会被视为不存在，转而使用 localhost 默认值 | 修复 JSON。新机器上创建 `~/.openviking/ovcli.conf`，填写 `url` 和 `api_key`，并设置 `chmod 600`。 |
| `node is not on PATH` / node < 18 | 钩子和 MCP 服务器要运行 `node`；从图形界面启动宿主时，环境中常常缺少 nvm/volta 提供的命令入口 | 确保启动宿主的环境中能通过 PATH 找到 node。 |
| `server unreachable`（refused / dns / timeout / tls） | URL 或端口错误、服务停机、DNS/VPN 问题或私有 CA 问题 | 对比 `curl -sS <url>/health` 的结果；curl 正常而诊断工具失败，说明问题在代理或 CA（见步骤 3）。 |
| `base URL ends with /api/v1` 或 `/mcp`、缺少协议、`GET /health → 404` | URL 格式错误；Cloud 需要 `/openviking` 前缀 | 将 `url` 修正为 API 根地址。 |
| `/health is authenticated at this deployment`（提示）/ `api key rejected on /health → 401` | OpenViking Cloud 网关对 `/health` 和 `/ready` 都执行认证 | 提示行无须修复；✗ 表示网关拒绝此密钥，须使用为该部署签发的密钥。 |
| `api key rejected`，随后出现 `system/status → 401 Invalid API Key` | 密钥无效、已吊销或属于另一个部署 | 重新签发密钥；确认没有其他设置覆盖 ovcli.conf（检查 Configuration 一节的 “← env”）。 |
| `using the ROOT api key` / `403 ROOT API keys cannot access tenant-scoped data APIs` | `api_key` 回退到了 `ov.conf server.root_api_key`，或配置中粘贴的是 root 密钥 | 使用用户或管理员密钥。 |
| `server is in trusted mode and needs account + user` | 服务器通过请求头确定身份 | 在 ovcli.conf 中设置 `account` 和 `user`。 |
| `configured account/user differ from the key's identity` / `plugin auth mode 'trusted' differs from the server's 'api_key'` | 在 `api_key` 模式下，服务器忽略身份请求头；数据写在密钥对应的身份下 | 移除这些身份配置（或设置 `OPENVIKING_AUTH_MODE=api_key`），或使用与目标身份对应的密钥。 |
| `request/capture timeout exceeds the hook budget` | 宿主在请求完成前就终止了钩子 | 调低诊断结果指出的超时值（`OPENVIKING_TIMEOUT_MS`、`OPENVIKING_RECALL_TIMEOUT_MS`、`OPENVIKING_CAPTURE_TIMEOUT_MS`）。 |
| `POST /mcp tools/list → 404/406/502/504`，但 /health 正常 | 反向代理未转发 `/mcp`、改写了 `Accept` 或缓冲了 SSE | 修复代理配置（`proxy_buffering off`、转发 `/mcp`、透传 `Authorization`）。 |
| `proxy variables set`，且 curl 正常但钩子失败 | Node 的 fetch 忽略 `HTTP(S)_PROXY`；未处理 CA | 在启动宿主的环境中设置 `NODE_USE_ENV_PROXY=1` 或 `NODE_EXTRA_CA_CERTS=<ca.pem>`。 |
| `MCP proxy last started against <other url>` | 代理是常驻进程；更改 URL 后重启才会生效 | 重启宿主。 |
| `one or more injection paths are switched off` | 设置了 `OPENVIKING_AUTO_RECALL=0` / `OPENVIKING_AUTO_CAPTURE=0`，或相应的 `plugin.<client>` 配置 | 如果不是用户有意禁用，重新启用。 |
| `no hook state … yet` / `no hook log … debug is on but no hook has run` | 宿主根本没有启动钩子 | 排查安装、注册或 node，而不是服务器。 |
| `no session has ever captured a turn` | Stop 钩子运行了，但写入失败 | 先修复 Connection 一节的问题；失败的写入会进入队列，下次会话启动时重放。 |
| `ov.conf has a top-level '<harness>' block` / `server.url is rejected` | 服务器配置中混入插件专用配置项；下次重启时服务器会拒绝启动 | 将这些配置移入 ovcli.conf（`plugin.<client>`、`url`），并从 ov.conf 中删除。 |
| `nothing listens on port … — the server is not running` | 服务器已停机或从未启动 | 使用 `openviking-server` 启动（首次运行先执行 `openviking-server init`）。重启用户运行的服务器前必须询问。 |
| `/ready: embedding → error …` | 运行中的服务器无法调用嵌入模型提供方：召回查不到内容，提交也提取不出内容 | 修复 ov.conf 中的 `embedding.*` 并重启；`openviking-server doctor` 会打印提供方的响应。 |
| `/ready: vectordb → …` / `/ready: agfs → …` | 存储故障：磁盘已满、两个服务器共用一个工作区，或索引损坏 | 查服务器日志；停止重复实例；释放磁盘空间。 |
| `server is still initializing (503 /ready)` | 首次启动正在下载本地嵌入模型，或初始化较慢 | 等待后重新运行诊断；若一直未完成，查看服务器日志。 |
| `docker container is up but has no ov.conf` | 官方镜像启动时未挂载配置（所有请求都返回 503） | 将 `~/.openviking` 挂载到 `/app/.openviking`，或执行 `docker exec -it openviking openviking-server init`。 |

更多症状、准确的报错原文、各组件的位置及各宿主的注意事项见 [reference.md](reference.md)。

## 步骤 3：有针对性地核验（仅在报告不能明确定位时）

**确认钩子是否实际运行。** 在启动宿主的环境中设置 `OPENVIKING_DEBUG=1`，完成一轮对话，再查看 `~/.openviking/logs/<client>-hooks.log`（Claude Code 的日志名为 `cc-hooks.log`；格式为 JSONL；用 grep 查找 `"error"`）。一轮完整对话后日志仍不存在或没有变化，说明宿主未启动钩子。MiniMax Code 仅向钩子传递固定的一组环境变量，`OPENVIKING_DEBUG` 不会传入；请改在 `ovcli.conf` 的 `plugin.mcode` 下设置 `"debug": true`。OpenCode、pi 和 DeepSeek Harness 在宿主进程内运行，没有钩子日志；Recent activity 一节会给出各自实际写入的日志。

**手动验证密钥和身份。** `Bearer` 区分大小写，后面必须恰好有一个空格：

```bash
URL=<url>; KEY=<key>
curl -sS "$URL/health"                                  # 检查可达性、版本、auth_mode（Cloud 返回 401：网关对 /health 实施认证）
curl -sS -H "Authorization: Bearer $KEY" "$URL/health"  # 返回 200 但没有 account_id/user_id/role ⇒ 密钥无效
curl -sS -w '\n%{http_code}\n' -H "Authorization: Bearer $KEY" "$URL/api/v1/system/status"  # 检查实际的 401/403
```

**直接验证 `/mcp`。** 该接口无状态，无须先发 initialize：

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$URL/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $KEY" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

**确认采集的消息已写入。** OpenViking 的会话 ID 是在宿主自己的会话 ID 前加上对应前缀（`cc-` Claude Code、`cx-` Codex、`cu-` Cursor、`tr-` TRAE、`trcn-` TRAE CN、`zc-` ZCode、`ag-` Antigravity、`kc-` Kimi Code、`cb-` CodeBuddy Code、`qd-` Qoder CLI、`cp-` GitHub Copilot、`mc-` MiniMax Code）。通过钩子集成的宿主将会话状态保存在 `~/.openviking/hook-state/<client>/`。`GET $URL/api/v1/sessions/<id>`（或 `ov session get <id>`）应能看到采集到的消息；`commit_count > 0` 证明记忆提取已运行。

**用 CLI 交叉核对。** `ov health` 和 `ov config validate` 读取同一份 `~/.openviking/ovcli.conf`。用 `ov config list` 检查是否通过 `ov config switch` 切换到了另一套配置；若没有优先级更高的环境变量，集成也会随之切换连接目标。

**服务端检查**（仅当服务器运行在本机时才有意义）：

```bash
curl -sS "$URL/ready"                       # agfs / vectordb / api_key_manager / embedding / ollama
openviking-server doctor                    # 在服务器自己的环境中检查配置、原生引擎、嵌入模型、VLM 密钥、磁盘
lsof -nP -iTCP:1933 -sTCP:LISTEN            # 查看哪个进程占用了端口
docker logs --tail 100 openviking           # 容器部署的日志
```

## 修复

- 只有征得用户同意后才能编辑 `~/.openviking/ovcli.conf`。向用户展示改动，保留未识别的配置项，保持权限模式 0600，绝不回显密钥。
- 遇到安装问题，为当前宿主重新运行安装器；不要手工编辑宿主的钩子或 MCP 配置。唯一例外是 reference.md 中明确列出的 Claude Code 和 Codex 开关；只允许修改其中点名的配置项。
- 更改 `url`、安装或更新后，重启宿主或新建会话。钩子每次调用都会重新读取配置，MCP 代理则不会。
- 重新运行诊断，再确认下一次提交提示词时出现 `<openviking-context>` 块，以验证修复效果。

## 文档

- 源码与问题反馈：<https://github.com/volcengine/OpenViking>。各宿主集成位于 `examples/` 下，共用安装器位于 `examples/memory-plugin-shared/` 下。
- 文档索引（适合大模型读取）：<https://docs.openviking.ai/llms.txt>。索引指向的各宿主集成页面介绍了安装路径、配置项和已知限制。
- `https://api.vikingdb.cn-beijing.volces.com/openviking` 是火山引擎托管的 OpenViking 服务（OpenViking Cloud）。路径前缀是基础 URL 的一部分；该服务只接受 `Authorization: Bearer` 认证，密钥由火山引擎控制台签发，而非自建服务器的管理员签发。

## 规则

- 绝不打印完整的 API 密钥或 `ovcli.conf` 的原始内容；展示的信息不得多于诊断工具遮蔽后显示的内容。
- `/health` 返回 200 只能证明可达。验证认证是否成功，要检查携带密钥的请求返回的身份字段，或检查 `/api/v1/system/status`。
- `ov doctor` 就是 `openviking-server doctor`：它验证的是服务器自身的配置和提供方，不能说明本集成是否正常。仅在提供方层面出现故障时运行，不作为第一步。
- 诊断工具是只读的。未经用户同意，绝不能停止、重启或 `kill` 用户的服务器，也不能编辑 `ov.conf`。
- 旧版代理会提示 “check that 'ov serve' is running”。不存在这条命令；启动服务器应使用 `openviking-server`。
