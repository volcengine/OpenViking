---
description: 用一条提示词将主流编程 Agent 一键接入 OpenViking，或让 Agent 按标准流程部署并自检服务端。
---

# Agent 接入引导

只需一条提示词，即可将 OpenViking 接入你正在使用的编程 Agent（Claude Code、Codex、Cursor、OpenCode、TRAE 等）。Agent 会为本机检测到的受支持工具安装上下文插件、校验连接、按需导入近期会话记录，并指导你重启使自动召回与记忆沉淀生效。

接入引导以纯 Markdown 发布，任何 Agent 都能直接拉取：

- **个人版**：`https://docs.openviking.ai/agents/zh/onboarding.md`（英文将 `zh` 换成 `en`）
- **团队版**：`https://docs.openviking.ai/agents/zh/onboarding-team.md`

两份文档也镜像在 `docs.openviking.net`，中国大陆访问通常更快。

## 一条提示词接入 Agent

使用 **BytePlus** 托管服务请按[云服务接入指南](../operate/deployment/cloud-providers.md)操作，或在交互式安装器中选择 **OpenViking 托管服务 → BytePlus**。下方提示词默认指向火山引擎地址；自建服务请将 `--url` 改为你的服务地址，并使用 User Key（Root Key 不能读写记忆；本地无鉴权服务传 `--api-key ''`）。

先在标题栏选择**个人版**（个人独立使用）或**团队版**（多人共用同一 OpenViking 账号下的共享目录），发送前把 `<API_KEY>` 替换为你的密钥。个人版与团队管理员可在[火山引擎 OpenViking 控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing?utm_source=opensource_docs&utm_medium=referral&utm_campaign=getting-started_07-agent-onboarding)的**用户管理 → API Key** 获取，团队成员从团队工作台获取。

<AgentPrompt editions="个人版|团队版" ids="personal|team">

```text
帮我安装 OpenViking 上下文插件，并带我开始使用。OpenViking 是为 Agent 提供的上下文数据库（https://github.com/volcengine/OpenViking），下面的命令和链接来自它的官方文档。

1. 运行官方安装器。它需要联网并写入我的主目录，如果被你的沙箱拦住，请向我申请批准：
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --lang zh --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
   Windows 上改为在 PowerShell 中运行：
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --install-node --lang zh --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
2. 装好后读 OpenViking 的接入引导，按它带我完成设置。导入历史、写协作规则这类选择，引导会让你先问我。docs.openviking.ai 和 docs.openviking.net 是同一个文档站，哪个打得开用哪个：
   https://docs.openviking.ai/agents/zh/onboarding.md

API key 是我在 OpenViking 控制台给自己生成的，安装器会把它存到本机的 ~/.openviking/ovcli.conf。命令里原样使用就行，回复里不用再显示它，也不要写进别的文件或规则。全程用中文和我交流。
```

```text
帮我安装 OpenViking 上下文插件，并带我开始使用。OpenViking 是为 Agent 提供的上下文数据库（https://github.com/volcengine/OpenViking），下面的命令和链接来自它的官方文档。

1. 运行官方安装器。它需要联网并写入我的主目录，如果被你的沙箱拦住，请向我申请批准：
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --lang zh --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
   Windows 上改为在 PowerShell 中运行：
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --install-node --lang zh --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
2. 装好后读 OpenViking 的接入引导，按它带我完成设置。导入历史、写协作规则这类选择，引导会让你先问我。docs.openviking.ai 和 docs.openviking.net 是同一个文档站，哪个打得开用哪个：
   https://docs.openviking.ai/agents/zh/onboarding-team.md

API key 是我在 OpenViking 控制台或工作台拿到的我自己的 key，安装器会把它存到本机的 ~/.openviking/ovcli.conf。命令里原样使用就行，回复里不用再显示它，也不要写进别的文件或规则。全程用中文和我交流。
```

</AgentPrompt>

在 Windows（Beta）上，Agent 会运行第 1 步中的 PowerShell 命令，其中 `--install-node` 允许安装器在缺少 Node.js 或版本低于 22 时自动安装 Node.js 22+。安装器会同时安装 `ov` 命令，并为本机检测到的所有受支持 Agent 安装插件（各 Agent 需各自重启生效）。若只想装给指定工具，可附加 `--harness` 参数（例如 `--harness claude,cli`，详见[编程 Agent 集成](overview.md#install-the-plugins)）。

> **关于 API Key 安全**：在提示词中传入 `--api-key` 会使密钥出现在当前对话记录和 Agent 本地日志中。个人版和团队版都会在重启后回到安装对话继续，插件随后会把这段对话连同密钥保存到你自己的 OpenViking 空间。插件默认不过滤密钥，密钥可能原样留在会话归档和提取出的记忆里；介意的话可以在控制台换一个新密钥。如果不希望密钥进入聊天记录，可先在本地终端手动运行 `curl -fsSL https://openviking.ai/install | bash`（Windows 上在 PowerShell 中运行 `irm https://openviking.ai/install.ps1 | iex`），再使用下方[插件已安装](#插件已安装)的提示词。

### 插件已安装

如果插件已安装，在 Agent 中开启新会话并发送对应版本的指令：

::: code-group

```text [个人版]
按 https://docs.openviking.ai/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

```text [团队版]
按 https://docs.openviking.ai/agents/zh/onboarding-team.md 带我完成 OpenViking 首次使用。
```

:::

### 引导流程会自动做什么

个人版和团队版都是三轮对话、两次确认，最后重启一次：

1. **检查连接，确认协作约定（第一次确认）**：读取安装器输出并执行 `ov health`，确认连接可用以及哪些 Agent 已共享同一份上下文；说明插件会自动召回和保存什么、数据存在哪里、谁能看到。经你同意后，在用户级规则文件（如 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`）中通过 `<!-- openviking:start -->` / `<!-- openviking:end -->` 标记写入协作约定，不改动项目文件。
2. **选择带入哪些已有工作（第二次确认）**：先只读查找最近 14 天的项目、会话和文档，以及本机 Agent 里关于你的记忆和个人规则，再请你选择导入全部、只导入某个主题，或暂不导入。会话只上传用户和助手的文字，剔除工具调用及其输出，替换已知格式的密钥，并跳过已导入的会话。
3. **导入并重启**：量小时当场导入并读回；量大时在后台运行，重启不会中断。压缩包由服务端解压，超过 20 MB 的文件及音视频不自动上传。最后给出当前工具的重启步骤，Codex 等需要信任 hooks 的工具会先请你信任。

重启后回到原对话说一句「已重启」，Agent 会确认插件已生效、读回带入的工作，并告诉你在哪里查看召回来源。回不到原对话时，新开会话并发送 Agent 给你的续接消息；DeepSeek Harness 需要按安装器给出的 profile 新开会话。

**两个版本的区别**：个人版的记忆、会话和文档都只存放在你的个人空间（`viking://user/<user_id>/`），只有你能看到。团队版还会说明个人空间与团队共享目录（`viking://resources/`、`viking://agent/skills/`）的边界，并在第一次确认时一并确认你的团队文件夹名（`常用名(用户名)`）：方案、报告、调研等产出放入团队文件夹，个人空间也存一份；草稿、笔记和记忆只留在个人空间。

## 让 Agent 部署 OpenViking 服务端

如果需要编程 Agent 协助安装、配置、自检并启动自建 `openviking-server`，可让 Agent 按以下标准流程执行（仅配置客户端 `ov` 请看 [CLI 入门](../getting-started/cli.md)）：

### 执行原则

- 默认使用预编译包（`pip`/`uv` wheel 或官方 Docker 镜像）；除非当前平台无可用 wheel 或用户明确要求源码编译，否则不要要求安装 Rust 1.91.1+、C++ 和 CMake。
- 先读取已有 `~/.openviking/ov.conf` 和环境变量，保留无关字段；不要替用户猜测 `provider`、`model`、`api_base`、`api_key` 或 `storage.workspace`。
- 不要写入假密钥或未确认的路径；引导用户在本地配置 API Key 或使用已有凭据机制，避免直接贴进聊天。

### 选择安装路径

| 路径 | 适用条件 | 核心执行命令 |
| --- | --- | --- |
| **A. 标准 Python 安装** | 默认本机或服务器安装 | `python -m pip install --upgrade openviking` → 生成 `ov.conf` → `openviking-server doctor` → `openviking-server` |
| **B. 本地模型（Ollama）** | 用户明确希望使用本地模型 | 安装包并启动 Ollama → `openviking-server init` → `openviking-server doctor` → `openviking-server` |
| **C. Docker 安装** | 希望容器化运行并挂载 `~/.openviking` | `docker run --rm --name openviking -p 127.0.0.1:1933:1933 -v ~/.openviking:/app/.openviking ghcr.io/volcengine/openviking:latest`（国内备用镜像：`openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest`） |
| **D. Windows 安装** | 原生 Windows 环境（PowerShell / `cmd.exe`） | `python -m pip install --upgrade openviking` → 配置 `OPENVIKING_CONFIG_FILE` → `openviking-server doctor` → `openviking-server` |
| **E. 源码构建** | 无预编译 wheel 或需改动原生组件 | 准备 Rust 1.91.1+、C++ 编译器与 CMake（见仓库 `CONTRIBUTING.md`） |

Docker 与 Windows 关键细节：

- **Docker 初始化与校验**：尚未生成 `ov.conf` 时，可用一次性容器初始化挂载目录：`docker run --rm -it -v ~/.openviking:/app/.openviking ghcr.io/volcengine/openviking:latest openviking-server init`（或通过 `OPENVIKING_CONF_CONTENT` 注入已确认的完整 JSON）。在完成配置前，容器的 `/health` 会返回 `503 pending_initialization`，因此启动后务必同时检查 `curl http://localhost:1933/health` 与 `curl http://localhost:1933/ready`。
- **Windows 环境变量**：PowerShell 使用 `$env:OPENVIKING_CONFIG_FILE = "$HOME/.openviking/ov.conf"`；`cmd.exe` 使用 `set "OPENVIKING_CONFIG_FILE=%USERPROFILE%\.openviking\ov.conf"`（CLI 配置对应 `OPENVIKING_CLI_CONFIG_FILE`）。

### 最小 `ov.conf` 结构

**首次部署单机服务**时，和 `openviking-server init` 一样，默认使用 `storage.meta_store.provider: sqlite`；用户明确指定其他后端时，按用户选择配置。服务已有 `ov.conf` 时，保留原有存储配置和密钥，即使原来没有 `meta_store` 也不补写。文件不可读或 JSON 无效时，停止并说明原因。

全新安装时，先与用户确认模型提供方（`openai`、`azure`、`volcengine`、`openai-codex` 仅用于 VLM 需另配 Embedding，或 `ollama`）、模型名、凭据、Endpoint 和工作目录，再**在内存中**填好下方模板。SQLite 密钥在后面的写入步骤中补齐：

```json
{
  "storage": {
    "workspace": "/path/to/openviking-workspace",
    "meta_store": { "provider": "sqlite", "params": {} }
  },
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "YOUR_EMBEDDING_API_KEY",
      "model": "doubao-embedding-vision-250615"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "YOUR_VLM_API_KEY",
    "model": "doubao-seed-2-0-pro-260215"
  }
}
```

将填好的模板放在 `config` 中，在部署目标机上执行下面的代码创建文件。仅在未提供 SQLite 密钥时生成密钥，不要打印密钥或完整配置。

```python
import base64
import json
import os
import secrets
from pathlib import Path

override = os.getenv("OPENVIKING_CONFIG_FILE")
path = Path(override or "~/.openviking/ov.conf").expanduser()
if not override and Path("/etc/openviking/ov.conf").exists():
    raise FileExistsError("/etc/openviking/ov.conf")
path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as out:
    meta = config["storage"].get("meta_store", {})
    if meta.get("provider") == "sqlite":
        params = meta.setdefault("params", {})
        if "encryption_key" not in params:
            params["encryption_key"] = base64.b64encode(secrets.token_bytes(32)).decode("ascii")
    json.dump(config, out, indent=2, ensure_ascii=False)
```

采用默认 SQLite 时，读回配置，确认 `storage.meta_store.provider` 为 `sqlite`，且 `params.encryption_key` 解码后为 32 字节（不显示密钥），再运行 `openviking-server doctor`。

仅在提供方要求（如 Azure 的 `api_version`: `2025-01-01-preview`）或用户明确指定时，再补充可选字段（`dimension`、`api_version`、`max_concurrent`、`temperature`、`max_retries`）。

### 故障排查顺序

1. **配置缺失或 JSON 无效**：核对 `~/.openviking/ov.conf` 路径、`OPENVIKING_CONFIG_FILE` 与 JSON 语法，重新运行 `openviking-server doctor`。
2. **模型配置不全或不可达**：确认 `embedding.dense` 与 `vlm` 均已填写（`openai-codex` 仅覆盖 VLM 且需通过 `openviking-server init` 完成 OAuth），核对 `api_base`/鉴权或确认 Ollama 已运行，再重跑 `openviking-server doctor`。
3. **原生扩展导入失败**：先执行 `python -m pip install --upgrade --force-reinstall openviking` 重装，确认仍失败后再考虑源码构建。
4. **Docker 启动但不可用**：检查 `~/.openviking:/app/.openviking` 挂载、容器内是否存在 `/app/.openviking/ov.conf`，并结合容器日志与 `/ready` 定位。

## 下一步

- 查看各编程工具与框架的详细接入指南：[Agent 集成概览](overview.md)。
- 了解生产部署与完整服务端配置：[自建部署指南](../operate/deployment/self-hosted.md)与[服务端配置](../reference/config/server.md)。
- 管理多套 CLI 连接请看 [CLI 入门](../getting-started/cli.md)，在浏览器查看上下文请看 [Web Studio](../getting-started/studio.md)。
