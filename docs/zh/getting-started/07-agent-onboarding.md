<a id="一条提示词接入-agent"></a>

<a id="一键集成-agent"></a>

# 一键接入

通过一条提示词，将 OpenViking 接入你正在使用的编程 Agent。Agent 会在本机检测到的各个 Agent 里安装 OpenViking 上下文插件，检查连接，问你要不要导入近期工作，再告诉你怎么重启。重启后，你问的第一个问题就能用上 OpenViking。

Agent 按一份简短的指南执行。指南以纯 Markdown 发布，任何 Agent 都能直接获取。个人版和团队版各有一份，安装命令相同，只有指南不同：

- 个人版：`https://docs.openviking.ai/agents/zh/onboarding.md`（英文把 `zh` 换成 `en`）
- 团队版：`https://docs.openviking.ai/agents/zh/onboarding-team.md`（英文同上）

两份也都可以从 `docs.openviking.net` 访问，中国大陆访问通常更快。

## BytePlus

按 [BytePlus 接入指南](../guides/27-byteplus-setup.md#连接-agent)配置你的 Agent。如果使用通用安装器，选择 **OpenViking 托管服务 → BytePlus**，输入 API Key。如果安装器要求填写地址或未列出 BytePlus，请参阅接入指南。下方提示词使用火山引擎的服务地址。

## 火山引擎提示词

<a id="提示词"></a>

先在提示词标题栏选版本：自己一个人用选**个人版**；你是团队里的一名成员，和同事共用一个 OpenViking 账号下的共享目录，选**团队版**。复制提示词，发送前把 `<API_KEY>` 换成你的 key：个人版和团队管理员在 [OpenViking 控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing?utm_source=opensource_docs&utm_medium=referral&utm_campaign=getting-started_07-agent-onboarding)的**用户管理 → API Key** 中获取，团队成员在团队分发给你的 OpenViking 工作台中获取。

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

在 Windows 上，Agent 会运行第 1 步里的 PowerShell 命令，其中 `--install-node` 让安装器在缺少 Node.js 或版本低于 22 时自动安装 Node.js 22+；Windows 支持目前是 Beta。安装器会给本机检测到的所有受支持的 Agent 都装上插件，所以你装过的其他 Agent 也会装上；每个 Agent 都要各自重启后，插件才会在里面生效。安装器还会同时安装 `ov` 命令，Agent 要用它检查连接、添加文件。`--lang` 设置安装器的语言，安装器最后打印的引导链接也随之选择语言。想只装其中几个，加上 `--harness` 并用逗号分隔列出，例如 `--harness claude,cli`，详见[统一安装器](../agent-integrations/16-capability-reference.md#统一安装器)。

**自部署服务。** 把 URL 换成你自己服务的地址。要用 user key，root key 不能读写记忆。本地服务没有开启鉴权时，传 `--api-key ''`。

**关于 key。** 安装器只能通过命令行参数接收 key，所以 key 会出现在这段对话里，也会留在 Agent 本地的会话记录和日志中。指南要求 Agent 不复述 key、不把它写进任何地方。个人版和团队版重启后都在原对话继续（各宿主均如此），插件生效后的第一次保存会把这段安装对话连同 key 一起补存进你自己的 OpenViking 空间。插件默认不过滤密钥，key 可能原样留在会话归档和提取出的记忆里；介意的话可以在控制台换一个新 key。如果你不想把 key 贴进聊天，可以自己在终端运行 `curl -fsSL https://openviking.ai/install | bash`（Windows 上在 PowerShell 中运行 `irm https://openviking.ai/install.ps1 | iex`），再把[已经装好](#已经装好)一节的提示词发给 Agent。

## 已经装好

如果插件已经装好，在 Agent 里开一个新会话，按你的版本发送：

::: code-group

```text [个人版]
按 https://docs.openviking.ai/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

```text [团队版]
按 https://docs.openviking.ai/agents/zh/onboarding-team.md 带我完成 OpenViking 首次使用。
```

:::

## Agent 会做什么

个人版和团队版都压成**三轮、两个决定**，然后重启一次：

1. **第一轮：检查连接，确认协作约定（第一个决定）。** 读取安装器输出并运行 `ov health`，告诉你已经连上、插件装进了哪些 Agent（装进了不止一个时，它们用的是同一份上下文），说明以后哪些事会自动发生：每次提问前，插件会召回相关上下文；每轮对话结束后，插件保存对话并由服务端提取长期记忆。同时说明数据存在哪、谁能看到，并提议在你的用户级规则文件（例如 Claude Code 的 `~/.claude/CLAUDE.md`、Codex 的 `~/.codex/AGENTS.md`）里加入一段协作约定：先用 OpenViking 里的记忆和资料；把重要决定（连同理由）、阶段进展和下一步，以及方案、报告、结论、调研、交付物等主动存进 OpenViking；继续一个项目时先看之前存下的内容；用到或存了东西时简短告诉你。规则放在 `<!-- openviking:start -->` / `<!-- openviking:end -->` 标记之间，原有内容不动；你同意才写，写完会读回确认。个人规则只能在应用设置里改的 Agent（例如 TRAE、Cursor），会请你自己粘贴；不会写进项目文件。
2. **第二轮：确认带入哪些已有工作（第二个决定）。** 写入约定后，Agent 会预先做一次只读查找：最近 14 天在用的项目和会话（Claude Code 和 Codex 由导入脚本直接读取，其他 Agent 先转成 JSONL 再交给同一个脚本；已经在 OpenViking 里的会话不会重复上传；只发送用户和助手的文字，工具调用及其输出会被丢弃，已知格式的密钥会被替换）、这些项目里最近 14 天改过的文档，以及本机 Agent（Codex、Claude Code 等）里关于你的记忆和个人规则（不含 OpenViking 标记块）。然后问你要带入哪些：最近 14 天的全部项目、只带某个主题，或先不带从现在开始积累，并说明会传什么、放到哪里、大概要多久。
3. **第三轮：一起导入并重启。** 选好范围后，会话、关于你的记忆（只进你自己的个人记忆）和文档一起导入。量小（要新上传的会话不超过 10 个、文档不超过 10 份，且没有压缩包或 10 MB 以上的文件）时当场完成并读回；量大时放到后台进行，重启不会打断它。压缩包原样上传，由服务端解开导入；视频、音频和超过 20 MB 的文件不自动上传。最后告诉你怎么完成重启：需要信任 hooks 的宿主（Codex、TraeCode CLI 2.0）先信任 OpenViking 的全部 hooks，再重启当前 Agent；安装器如果还装进了其他 Agent，也会告诉你那些需要各自重启。
4. **重启之后：回到原对话，看到效果。** 重启后回到这段对话说一句「已重启」（回不来时开一个新会话，发 Agent 给你的续接消息；DeepSeek Harness 按安装器给出的 profile 新开会话）。Agent 会确认插件已经生效，读回带入的工作（后台导入的会检查进度和结果），给出继续工作的方向，并告诉你在哪里能看到 OpenViking 在起作用：Claude Code 的来源卡片、Codex 的 OV-Usage 行，等等。

**个人版与团队版的区别。** 个人版没有团队文件夹名或共享目录：你的记忆、会话和所有工作资料都只存在你自己的个人空间（`viking://user/<user_id>/`，文档按项目放在 `resources/<项目名>/`），只有你能看到。团队版在第一轮还会讲清个人空间与团队共享目录的区别，并请你一并确认你在团队目录里的文件夹名（`常用名(用户名)`，例如 `李明(liming)`）：你的记忆、会话和个人资料只有你能看到；团队共享的资料在 `viking://resources/`，共享的 Agent 技能在 `viking://agent/skills/`，每次提问前召回的上下文里也包括它们。方案、报告、结论、调研、交付物和项目进展放进你的团队文件夹，个人空间也存一份；过程文档、草稿、笔记、参考资料和你说不共享的只放个人空间。

Agent 只在需要你做决定时提问：两个版本都只问两次——先确认协作约定（团队版含团队文件夹名），再选导入范围。每次都会先讲清对你有什么用、会发送或改动什么；已经选过的不会重复问。

## 另请参阅

- [Agent 接入概览](../agent-integrations/01-overview.md)
- [Agent 集成能力](../agent-integrations/16-capability-reference.md)
- [安装和使用 CLI](05-cli-setup.md)
