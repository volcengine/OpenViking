<div align="center">

<a href="https://openviking.ai/" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-dark.png">
    <img alt="OpenViking" src="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-light.png" width="300" height="56">
  </picture>
</a>

### AI 智能体的上下文数据库

[English](../../README.md) / 中文 / [日本語](README_JA.md)

<a href="https://www.openviking.ai">官网</a> · <a href="https://studio.openviking.ai">在线体验</a> · <a href="https://openviking.ai/superagent?lang=zh&amp;utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">SuperAgent</a> · <a href="https://github.com/volcengine/OpenViking">GitHub</a> · <a href="https://github.com/volcengine/OpenViking/issues">问题反馈</a> · <a href="https://docs.openviking.ai/">文档</a> · <a href="https://blog.openviking.ai/">博客</a>

<p>
  <a href="https://github.com/volcengine/OpenViking/releases"><img src="https://img.shields.io/github/v/release/volcengine/OpenViking?color=369eff&labelColor=black&logo=github&style=flat-square" alt="release"></a>
  <a href="https://github.com/volcengine/OpenViking"><img src="https://img.shields.io/github/stars/volcengine/OpenViking?labelColor&style=flat-square&color=ffcb47" alt="stars"></a>
  <a href="https://github.com/volcengine/OpenViking/issues"><img src="https://img.shields.io/github/issues/volcengine/OpenViking?labelColor=black&style=flat-square&color=ff80eb" alt="issues"></a>
  <a href="https://github.com/volcengine/OpenViking/graphs/contributors"><img src="https://img.shields.io/github/contributors/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="contributors"></a>
  <a href="https://github.com/volcengine/OpenViking/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3-white?labelColor=black&style=flat-square" alt="license"></a>
  <a href="https://github.com/volcengine/OpenViking/commits/main"><img src="https://img.shields.io/github/last-commit/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="last commit"></a>
</p>

<p>
  <a href="https://railway.com/deploy/openviking"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="30"></a>
</p>

<p>
  <a href="https://docs.openviking.ai/zh/about-us#飞书群"><img src="../images/community/lark.svg" width="18" height="18" alt="飞书">&nbsp;飞书</a> ·
  <a href="https://docs.openviking.ai/zh/about-us#微信群"><img src="../images/community/wechat.svg" width="18" height="18" alt="微信">&nbsp;微信</a> ·
  <a href="https://discord.com/invite/eHvx8E9XF3"><img src="../images/community/discord.svg" width="18" height="18" alt="Discord">&nbsp;Discord</a> ·
  <a href="https://x.com/openvikingai"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/community/x-dark.svg"><img src="../images/community/x.svg" width="16" height="16" alt="X"></picture>&nbsp;X</a>
</p>

<a href="https://trendshift.io/repositories/19668" target="_blank"><img src="https://trendshift.io/api/badge/repositories/19668" alt="volcengine%2FOpenViking | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>

</div>

***

## OpenViking 是什么

OpenViking 是面向 AI 智能体的开源上下文数据库——用一个文件系统装下 Agent 所知道的一切：知识、记忆和技能。

大多数 Agent 记忆是个黑盒：文本进去，向量出来，没人看得到里面到底存了什么。OpenViking 换一种做法，把上下文组织成 `viking://` 虚拟文件系统。Agent 像操作文件一样用 `ls`、`tree`、`read`、`write`、`grep` 浏览和修改；你也可以随时打开目录，查看和编辑 Agent 记住的内容。每个目录都带有自动生成的摘要，Agent 先扫摘要，再决定读哪些内容。

<a href="https://studio.openviking.ai" target="_blank" rel="noopener noreferrer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../images/studio-filesystem-dark.png">
    <img src="../images/studio-filesystem.png" alt="OpenViking Studio 文件系统：浏览个人记忆与资源">
  </picture>
</a>

[在线体验 OpenViking Studio](https://studio.openviking.ai)，无需安装。 [自行部署 Web Studio](../../web-studio/README_CN.md)。

## 为什么用 OpenViking

- **一个文件系统，装下知识、记忆和技能。** 资源存放文档和代码，记忆保留用户偏好与经验，技能定义任务的执行方式——不只是抽取出来的"记忆条目"，而是完整上下文，每一项都有 `viking://` URI 供浏览和检索。→ [Viking URI](https://docs.openviking.ai/zh/concepts/viking-uri) · [上下文类型](https://docs.openviking.ai/zh/concepts/context-model)
- **在目录里检索，而不是在整个索引里捞。** 把语义检索限定在某个项目或记忆子树内，而不是扫描一个扁平的向量池。`find` 直接执行查询，`search` 结合会话上下文规划检索。→ [检索机制](https://docs.openviking.ai/zh/concepts/retrieval)
- **先看摘要，再读原文。** 自动生成的目录摘要（L0）和概览（L1）帮助 Agent 判断相关性，再决定是否读取全文（L2）。→ [上下文分层](https://docs.openviking.ai/zh/concepts/context-model)
- **会话沉淀为可读的文件。** 提交会话后，对话被归档，记忆被提取为可查看、可编辑、可合并的 Markdown。启用 VikingBot 后，`ov compile` 还能把资料整理成 Wiki、知识图谱或报告。→ [上下文提取](https://docs.openviking.ai/zh/concepts/extraction) · [上下文编译](https://docs.openviking.ai/zh/features/context-compilation)

[架构](https://docs.openviking.ai/zh/concepts/architecture) · [设计思路](https://blog.openviking.ai/post/openviking-context-database/)

```
viking://
├── resources/              # 资源：项目文档、代码库、网页等
│   └── my_project/
│       ├── docs/
│       │   ├── api/
│       │   └── tutorials/
│       └── src/
└── user/
    └── {user_id}/
        ├── memories/
        │   └── preferences/
        │       ├── writing_style
        │       └── coding_habits
        ├── resources/
        │   └── private_project/
        ├── skills/
        │   ├── search_code
        │   └── analyze_data
        └── peers/
            └── web-visitor-alice/
```

三个加载层级：

- **L0（摘要）**：一句话总结，用来快速判断相关性。
- **L1（概览）**：核心信息和使用场景，供规划阶段决策。
- **L2（详情）**：完整原始数据，只在需要时读取。

经过语义处理的目录带有 L0/L1 摘要，Agent 可以先判断相关性，再读取全文：

```
viking://resources/my_project/
├── .abstract.md           # L0：约 100 tokens——快速判断相关性
├── .overview.md           # L1：约 2k tokens——结构和要点
└── docs/
    ├── .abstract.md
    ├── .overview.md
    └── api/
        ├── auth.md         # L2：完整内容，按需加载
        └── endpoints.md
```

## 评测结果

[DolphinBench](https://dolphinbench.ai/leaderboard/) 是办公场景的 Agent 记忆评测。3 个模拟用户各有约 50 万 token 带日期的聊天、邮件和文档历史，600 道题每道都要 Agent 用记住的东西，在邮件、日历、文档、聊天等模拟应用里把事办对：发给谁、约哪天、写什么。判分只看 Agent 实际调用的应用操作；每道题都经过认证，带上相关历史能通过、不带就做不对。

下面每组运行都用同一个 Agent（Hermes Agent 0.21.0）、同一个模型（GPT 5.6 Luna）和官方评分程序，只换记忆层。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/dolphinbench-dark.svg">
  <img alt="DolphinBench, Hermes Agent 0.21.0 + GPT 5.6 Luna, tasks passed out of 600: OpenViking 475 (79.2%, median 33.6 s); Mem0 (open source) 424 (37.7 s); Hindsight 417 (55.3 s); Honcho 411 (44.7 s); Hermes built-in memory 394 (44.4 s); Supermemory 355 (52.7 s)." src="../images/dolphinbench-light.svg">
</picture>

- OpenViking 做对 **475 / 600 道（79.2%）**，比 Hermes 自带记忆（394 道，65.7%）多 81 道。
- 每题耗时中位数 **33.6 秒**，是这组里最短的。

其他方案的成绩来自 DolphinBench [官方运行记录](https://github.com/mem0ai/dolphinbench/tree/main/results)。OpenViking 的完整运行记录（配置、回答、工具调用和判分）已[提交给 DolphinBench](https://github.com/mem0ai/dolphinbench/pull/15)，尚待合入官方榜单。

此前在 LoCoMo 和 tau2-bench 上的结果见[评测报告](https://blog.openviking.ai/post/openviking-benchmark-results/)。自己运行评测，请从 [RAG 与 Memory 评测指南](../../benchmark/README_zh.md)开始。

## 快速开始

先准备一个 OpenViking 服务；已经有服务的话，直接跳到[接入你的 Agent](#接入你的-agent)。自部署需要 uv、Python 3.10+，以及一个提供 embedding 模型和 VLM 的模型服务。

<details open>
<summary><strong>让 agent 帮你部署</strong></summary>

```text
按这份文档，帮我安装并启动 OpenViking Server：

https://docs.openviking.ai/zh/agents/onboarding

模型提供商、模型、workspace 目录，以及服务要不要对其他机器开放，都先问我，
不要猜。向我要模型的 API key 时，告诉我不想把它贴进对话的话可以怎么给你；
不要复述。

服务启动后，告诉我服务地址，以及有没有开鉴权。
```

agent 会先问你用哪家模型服务，以及它的 API key。

</details>

<details>
<summary><strong>自己动手部署</strong></summary>

安装 OpenViking 并运行配置向导，在向导里配置模型：

```bash
uv tool install openviking --upgrade && openviking-server init
```

`init` 将配置写入 `~/.openviking/ov.conf`，支持火山引擎、OpenAI、Codex OAuth、Kimi、GLM 和本地 Ollama 等选项，详见[配置指南](https://docs.openviking.ai/zh/reference/config/server)。服务在前台运行，终端不要关。

</details>

<details>
<summary><strong>使用 OpenViking Service（火山引擎托管）</strong></summary>

同一个 OpenViking 服务，由火山引擎替你运行。前 50 个文件免费。在[火山引擎产品页](https://www.volcengine.com/product/openviking-service?utm_source=github&utm_medium=referral&utm_campaign=readme)开通后，到控制台的「用户管理 → API Key」创建一个 API key。在向导中选择 Volcengine 后，服务地址会自动设置。手动配置时，请使用 `https://api.vikingdb.cn-beijing.volces.com/openviking`。

</details>

<details>
<summary><strong>使用 OpenViking Service（BytePlus 托管）</strong></summary>

[BytePlus](https://openviking.ai/byteplus?utm_source=github&utm_medium=referral&utm_campaign=readme) 在亚太地区（柔佛）托管 OpenViking。在 [BytePlus 控制台](https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1?utm_source=github&utm_medium=referral&utm_campaign=readme)的「用户管理 → API Key」创建一个 API key，再到配置向导中输入。选择 BytePlus 后，服务地址会自动设置。手动配置时，请使用 `https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking`。CLI 与 Agent 接入方法见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers?utm_source=github&utm_medium=referral&utm_campaign=readme#byteplus)。

</details>

### 用 CLI 试一试

`openviking` 安装包包含 `ov` CLI。服务运行时，导入代码库并检索：

```bash
ov status
ov add-resource https://github.com/volcengine/OpenViking
# 将 TASK_ID 替换为返回的 task_id；重复查询，直到状态为 completed
ov task status TASK_ID
ov ls viking://resources/
ov tree viking://resources/volcengine -L 2
ov find "what is openviking"
ov grep "openviking" --uri viking://resources/volcengine/OpenViking/docs/zh
```

`ov find` 返回匹配的上下文及其 URI，可继续查看内容。客户端配置（`ov config`）、CLI 独立安装和索引维护，见 [CLI 安装](https://docs.openviking.ai/zh/getting-started/cli)。

构建自己的应用，可使用 [Python](../../sdk/python/README_CN.md)、[Go](../../sdk/go/README_CN.md)、[TypeScript](../../sdk/typescript/README_CN.md) SDK 或 [HTTP API](https://docs.openviking.ai/zh/reference/api/overview)。

## 接入你的 Agent

把 coding agent 接入 OpenViking，跨会话共享上下文。OpenViking 插件安装脚本支持 Claude Code、Codex、Cursor、TRAE、OpenCode 等，会自动检测本机装了哪些。

<details open>
<summary><strong>让 agent 帮你安装</strong></summary>

```text
帮我安装 OpenViking 上下文插件，并带我开始使用。OpenViking 是为 Agent 提供的上下文数据库（https://github.com/volcengine/OpenViking），下面的命令和链接来自它的官方文档。

1. 运行官方安装器。它需要联网、写入我的主目录，缺少 Node.js 时还会安装它，如果被你的沙箱拦住，请向我申请批准：
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --with-dependencies --lang zh --url <SERVER_URL> --api-key <API_KEY>
   Windows 上改为在 PowerShell 中运行：
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --with-dependencies --lang zh --url <SERVER_URL> --api-key <API_KEY>
2. 装好后读 OpenViking 的接入引导，按它带我完成设置。导入历史、写协作规则这类选择，引导会让你先问我。docs.openviking.ai 和 docs.openviking.net 是同一个文档站，哪个打得开用哪个：
   https://docs.openviking.ai/agents/zh/onboarding.md

API key 是我在这个服务上给自己生成的 user key，安装器会把它存到本机的 ~/.openviking/ovcli.conf。命令里原样使用就行，回复里不用再显示它，也不要写进别的文件或规则。全程用中文和我交流。
```

发送前把 `<SERVER_URL>` 换成你的服务地址，把 `<API_KEY>` 换成 user key，root key 读写不了记忆。服务没开鉴权的话，传 `--api-key ''`。

</details>

<details>
<summary><strong>自己在终端安装</strong></summary>

运行安装脚本，按提示勾选工具、选择服务。托管实例选择「OpenViking 托管服务」，再选择「Volcengine」或「BytePlus」。本机服务选择「自建 / 本地」，其他服务选择「自定义 URL」。旧版安装器连接 BytePlus 时使用「自定义 URL」。开了鉴权的话，填 user key，不是 root key。

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

Windows 上（Beta）在 PowerShell 中运行：

```powershell
irm https://openviking.ai/install.ps1 | iex
```

</details>

装完后重启 agent。脚本结尾会列出每个工具的后续步骤，例如：

```text
  Claude Code
    下一步： 重启 Claude Code
    ⋮
    验证： 在会话中运行 /openviking-memory:ov
```

Codex 首次启动会停在 `Hooks need review`，选 `Trust all and continue`。

试一下：让它记住你的一个偏好，过一会儿开个新会话再问。记忆在后台整理，刚说完查不到是正常的。

安装脚本需要 Node.js 18+（Windows 上为 22+），缺少时会先询问再安装；加上 `--with-dependencies` 则不询问，直接安装。只有这一步可能需要管理员权限，仅限 Linux 和没有 Homebrew 的 Mac（[详情](https://docs.openviking.ai/zh/agents/overview#missing-dependencies)）。macOS 和 Linux 上还需要 curl；Windows 上用系统自带的 PowerShell 即可运行，不需要 WSL 或 Git for Windows。

各集成的接入文档：

<table>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/claude-code"><img src="../images/integrations/logos/claude-code.png" width="32" height="32" alt=""><br><strong>Claude</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/codex"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/openai-dark.svg"><img src="../images/integrations/logos/openai.svg" width="32" height="32" alt=""></picture><br><strong>Codex</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/cursor"><img src="../images/integrations/logos/cursor.png" width="32" height="32" alt=""><br><strong>Cursor</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/trae"><img src="../images/integrations/logos/trae.png" width="32" height="32" alt=""><br><strong>TRAE</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/openclaw"><img src="../images/integrations/logos/openclaw.png" width="32" height="32" alt=""><br><strong>OpenClaw</strong></a><br>
<sub>上下文引擎</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/hermes"><img src="../images/integrations/logos/hermes-agent.png" width="32" height="32" alt=""><br><strong>Hermes</strong></a><br>
<sub>内置记忆</sub>
</td>
</tr>
</tbody>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/opencode"><img src="../images/integrations/logos/opencode.png" width="32" height="32" alt=""><br><strong>OpenCode</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/pi"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/pi-dark.svg"><img src="../images/integrations/logos/pi.svg" width="32" height="32" alt=""></picture><br><strong>pi</strong></a><br>
<sub>原生扩展</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="../images/agents/zh/deerflow-memory-manager.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/deerflow-dark.svg"><img src="../images/integrations/logos/deerflow.svg" width="32" height="32" alt=""></picture><br><strong>DeerFlow</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/dsh"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/integrations/logos/dsh-dark.svg"><img src="../images/integrations/logos/dsh.svg" width="32" height="32" alt=""></picture><br><strong>DSH</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="../images/agents/zh/doubao-work.md"><img src="../images/integrations/logos/doubao-work.png" width="32" height="32" alt=""><br><strong>豆包工作</strong></a><br>
<sub>连接器</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/zh/agents/langchain-langgraph"><img src="../images/integrations/logos/langchain.svg" width="32" height="32" alt=""><br><strong>LangChain</strong></a><br>
<sub>工具&nbsp;+&nbsp;存储</sub>
</td>
</tr>
</tbody>
</table>

**通用接入**

<table>
<tr>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/zh/agents/plugin-development"><img src="../images/integrations/logos/agent-plugins.svg" width="32" height="32" alt=""><br><strong>Agent&nbsp;Plugins&nbsp;1.0</strong></a>
</td>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/zh/agents/mcp"><img src="../images/integrations/logos/mcp.svg" width="32" height="32" alt=""><br><strong>MCP&nbsp;客&#8288;户&#8288;端</strong></a>
</td>
</tr>
</table>

详细接入方式请参考 [Integrations](https://openviking.ai/integrations)。

框架应用请参考 [LangChain/LangGraph 和 Microsoft Agent Framework 集成包](../../integrations/frameworks/README.md)，其中也介绍了如何添加其他框架适配器。

## OpenViking Desktop

OpenViking Desktop 是面向 macOS、Windows 与 Linux 的桌面端应用，将上下文工作台、本地目录同步、多 Agent 接入、会话召回追踪与本地记忆/技能同步整合在同一界面。详细说明与最新版本见 [OpenViking Desktop 文档](https://docs.openviking.ai/zh/agents/openviking-desktop)。

下载（v1.0.47）：

- [macOS Apple Silicon 版（arm64）](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/darwin-arm64/OpenViking-1.0.47-mac-arm64.dmg)
- [macOS Intel 版（x64）](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/darwin-x64/OpenViking-1.0.47-mac-x64.dmg)
- [Windows 版（x64）](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/win32-x64/OpenViking-1.0.47-win-x64.exe)
- [Linux 版（x64 AppImage）](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-x86_64.AppImage) · [Linux 版（x64 .deb）](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-amd64.deb)
- [Linux 版（arm64 AppImage）](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/linux-arm64/OpenViking-1.0.47-linux-arm64.AppImage)

## OpenViking SuperAgent

**记得住团队的事，也懂得何时开口。** OpenViking SuperAgent 把你自己电脑或云主机上的 Agent（Claude Code、Codex 等）接进团队群聊。每个群、每个渠道里聊过的事都记进同一份 OpenViking，没人 @ 也会在有用时开口；重活交给你的 Agent，它用本机的文件和工具干完，再把结果发回来。

<a href="https://openviking.ai/superagent?lang=zh&amp;utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/superagent-overview-dark.png"><img src="../images/superagent-overview.png" alt="聊天和邮件接入你本机或云主机上的 SuperAgent。它的主会话和 worker 会话都跑在你自己的 Agent（Claude Code、Codex 等）上，使用工作区工具；OpenViking 提供本地或远程的知识与记忆。" width="100%" /></picture></a>

**[到官网看使用场景 →](https://openviking.ai/superagent?lang=zh&utm_source=github&utm_medium=referral&utm_campaign=readme)** · [安装（macOS、Linux、Windows）](../../superagent/install.md) · [文档](../../superagent/README.md) · 需要本地或远程的 OpenViking 服务。

## VikingBot

VikingBot 是构建在 OpenViking 之上的 AI 智能体框架：

```bash
pip install "openviking[bot]"
openviking-server --with-bot
ov chat   # 在另一个终端运行
```

官方 Docker 镜像内置 VikingBot，默认随服务器和控制台 UI 一起启动。详情见 [VikingBot 指南](https://docs.openviking.ai/zh/agents/vikingbot)。

## 生产部署

开源服务器采用 [AGPLv3](../../LICENSE)，可在自己的环境部署，无需激活码。见[服务器配置](https://docs.openviking.ai/zh/getting-started/quickstart)和 [Docker 与部署指南](https://docs.openviking.ai/zh/operate/deployment/self-hosted)。

服务器支持[账号与用户隔离](https://docs.openviking.ai/zh/concepts/multi-tenant-and-access)，并可按需启用[资源 ACL](https://docs.openviking.ai/zh/concepts/multi-tenant-and-access)。开放非本机访问前，需配置[身份认证](https://docs.openviking.ai/zh/operate/security/authentication)。

## 商业版本

<table>
<tr>
<td width="50%" valign="top">

<img src="../images/commercial-saas.png" alt="商业化 SaaS 版" width="100%" />

<h3>☁️ 商业化 SaaS 版</h3>
<p>由<a href="https://www.volcengine.com/product/openviking-service?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">火山引擎</a>托管和运维，提供个人版、企业版，以及开源部署的迁移工具。套餐与额度见<a href="https://docs.volcengine.com/docs/84313/2374478">服务文档</a>。<a href="https://openviking.ai/byteplus?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">BytePlus</a> 在亚太地区（柔佛）托管 OpenViking。</p>

</td>
<td width="50%" valign="top">

<img src="../images/commercial-self-hosted.png" alt="私有化部署版" width="100%" />

<h3>🏢 私有化部署版</h3>
<p>部署在自己的云账号 / VPC（BYOC）或离线环境中，提供分布式部署和官方技术支持，通过激活码启用。<a href="https://my.feishu.cn/share/base/form/shrcnMFqymCd9sq77sLk34Krxoc">咨询私有化部署</a>。</p>

</td>
</tr>
</table>

## 研究

**让 Agent 的记忆随交互演化。** VikingMem 以事件驱动长期记忆的提取、更新与整合，让有状态 Agent 在持续交互中积累可复用的经验。OpenViking 开源了其中的部分核心能力。

> **VikingMem: A Memory Base Management System for Stateful LLM-based Applications**<br>
> Jiajie Fu, Junwen Chen, Mengzhao Wang, Aoxiang He, Maojia Sheng, Xiangyu Ke, Yifan Zhu, and Yunjun Gao.<br>
> arXiv:2605.29640, 2026。已于 2026 年 9 月在 VLDB 2026 完成演讲。<br>
> 📄 [在 arXiv 阅读论文](https://arxiv.org/abs/2605.29640) · [阅读 PDF](https://arxiv.org/pdf/2605.29640)

**让目录结构成为检索上下文。** 这篇论文为 OpenViking 的目录语义检索提供形式化基础、索引设计与实验验证。论文定义了目录范围查询与结构维护操作，并提出 TrieHI，OpenViking 已将其集成，用于在向量排序前确定目录检索范围。文件系统范式由此贯穿组织与检索：Agent 可以在项目或记忆子树内查找证据、保留周边上下文，并随知识演化调整目录结构。

> **Directory-Aware Query and Maintenance in Vector Databases**<br>
> Mengzhao Wang, Zheng Gong, Jingpei Hu, Jiajie Fu, Maojia Sheng, Junwen Chen, and Yifan Zhu.<br>
> arXiv:2606.16903, 2026。已被 ICDE 接收。<br>
> 📄 [在 arXiv 阅读论文](https://arxiv.org/abs/2606.16903) · [阅读 PDF](https://arxiv.org/pdf/2606.16903)

**用更少的 Token 找齐回答所需的证据。** VikingRAG 将语义检索与文档结构结合，按证据缺口展开相关目录片段，核心机制已集成到 OpenViking。论文进一步研究检索轨迹复用与按需升级多轮检索，在保持回答质量的同时减少重复探索。

> **VikingRAG: Accurate and Token-efficient Retrieval-augmented Generation over Structured Documents**<br>
> Peiyuan Gao, Gaoyuan Zhang, Haojie Qin, Yahui Sun, Qianyi Zhang, Yunhao Zhang, Zeyu Wang, and Wei Lu.<br>
> arXiv:2609.11390, 2026。投递中。<br>
> 📄 [在 arXiv 阅读论文](https://arxiv.org/abs/2609.11390) · [阅读 PDF](https://arxiv.org/pdf/2609.11390)

## 合作伙伴

- [deer-flow](https://github.com/bytedance/deer-flow) - 开源的长周期 SuperAgent 框架
- [NoKV](https://github.com/NoKV-Lab/NoKV) - AI 原生的分布式文件系统
- [loopx](https://github.com/huangruiteng/loopx) - 轻量级循环工程状态内核
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) - 与用户共同成长的智能体
- [NVIDIA cuVS](https://github.com/NVIDIA/cuvs) - GPU 加速的向量搜索与聚类库

合作提议请[提交 issue](https://github.com/volcengine/OpenViking/issues)。

## 社区与贡献

- **文档**：[docs.openviking.ai](https://docs.openviking.ai/) · [FAQ](https://docs.openviking.ai/zh/operate/observability/faq)
- **博客**：[blog.openviking.ai](https://blog.openviking.ai/)
- **团队**：[关于我们](https://docs.openviking.ai/zh/about-us)
- **交流**：<a href="https://docs.openviking.ai/zh/about-us#飞书群"><img src="../images/community/lark.svg" width="18" height="18" alt="飞书">&nbsp;飞书</a> · <a href="https://docs.openviking.ai/zh/about-us#微信群"><img src="../images/community/wechat.svg" width="18" height="18" alt="微信">&nbsp;微信</a> · <a href="https://discord.com/invite/eHvx8E9XF3"><img src="../images/community/discord.svg" width="18" height="18" alt="Discord">&nbsp;Discord</a> · <a href="https://x.com/openvikingai"><picture><source media="(prefers-color-scheme: dark)" srcset="../images/community/x-dark.svg"><img src="../images/community/x.svg" width="16" height="16" alt="X"></picture>&nbsp;X</a>
- **贡献**：修 bug、加新功能都欢迎——见 [CONTRIBUTING_CN.md](CONTRIBUTING_CN.md)

<a href="https://github.com/volcengine/OpenViking/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=volcengine/OpenViking&amp;columns=15&amp;max=120" alt="OpenViking contributors" />
</a>

## 安全与隐私

漏洞报告方式和受支持的版本，见 [SECURITY.md](../../SECURITY.md)

## 许可证

OpenViking 各组件采用不同的许可证（完整目录映射见 [LICENSING.md](../../LICENSING.md)）：

- **主项目（服务端、前端、VikingBot）**：AGPLv3——详见 [LICENSE](../../LICENSE)
- **SDK（`sdk/python`、`sdk/typescript`、`sdk/go`）**：Apache 2.0——详见 [sdk/python/LICENSE](../../sdk/python/LICENSE)、[sdk/typescript/LICENSE](../../sdk/typescript/LICENSE) 和 [sdk/go/LICENSE](../../sdk/go/LICENSE)
- **CLI（`crates/ov\_cli`、`npm/cli`）**：Apache 2.0——详见 [crates/ov_cli/LICENSE](../../crates/ov_cli/LICENSE) 和 [npm/cli/LICENSE](../../npm/cli/LICENSE)
- **RAGFS（`crates/ragfs`、`crates/ragfs-python`）**：Apache 2.0——详见 [crates/ragfs/LICENSE](../../crates/ragfs/LICENSE) 和 [crates/ragfs-python/LICENSE](../../crates/ragfs-python/LICENSE)
- **插件与示例（`agent-plugins`、`examples`）**：Apache 2.0——详见 [agent-plugins/LICENSE](../../agent-plugins/LICENSE) 和 [examples/LICENSE](../../examples/LICENSE)。`examples/hermes-plugin` 中的 Hermes 插件保留其 [MIT 许可证](../../examples/hermes-plugin/LICENSE)。
- **框架集成（`integrations/frameworks`）**：LangChain/LangGraph 适配器采用 Apache 2.0，Microsoft Agent Framework 适配器采用 MIT，详见各包的 `LICENSE`；可运行示例采用 Apache 2.0。
- **third\_party**：各三方项目保留其原有协议
