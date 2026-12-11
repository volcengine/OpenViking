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

**关于 key。** 安装器只能通过命令行参数接收 key，所以 key 会出现在这段对话里，也会留在 Agent 本地的会话记录和日志中。指南要求 Agent 不复述 key、不把它写进任何地方。插件目前还不会从保存的对话里删除 key，重启后的第一次保存会把安装对话也存进去：个人版在 Codex 上接入中途就信任 hooks，团队版重启后回到安装对话继续，这两种情况下这段安装对话连同 key 都会被保存到你自己的 OpenViking 账号里，记忆提取由服务端的隐私脱敏处理；个人版的 Claude Code 重启后开新会话、不再回到安装对话，可以避免。如果你不想把 key 贴进聊天，可以自己在终端运行 `curl -fsSL https://openviking.ai/install | bash`（Windows 上在 PowerShell 中运行 `irm https://openviking.ai/install.ps1 | iex`），再把[已经装好](#已经装好)一节的提示词发给 Agent。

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

1. **检查安装结果。** 读取安装器的输出并运行 `ov health`，告诉你已经连上、插件装进了哪些 Agent；装进了不止一个时，它们用的是同一份上下文。
2. **说明哪些事会自动发生。** 每次提问前，插件会召回相关上下文（记忆、资源与技能）；每轮对话结束后，插件保存对话，服务端在后台提取长期记忆。这一步不需要你另外批准，请求安装本身就是同意。
3. **问你要不要带入已有工作。** 默认导入当前项目最近 14 天的会话。你也可以描述某一类工作，例如「和支付重构有关的讨论」：Agent 会列出候选会话和每个会话的摘要，挑出相符的，先给你看挑选结果，再上传。Claude Code 和 Codex 的历史由导入脚本直接读取；其他 Agent 会先写一个小脚本把自己的会话转成 JSONL，再交给同一个导入脚本。Agent 会先告诉你找到了哪些工作、有多大，你确认后才导入；已经在 OpenViking 里的会话不会重复上传。导入后，Agent 会马上从 OpenViking 读回这项工作做到哪、定过什么，让你在重启前就看到导入的用处。只发送用户和助手的文字，工具调用及其输出会被丢弃，API key 会被删除。本机有 Claude Code 或 Codex 的历史时，在其他 Agent 上也会一并提议导入。你也可以点名要保存的文件，例如设计文档，Agent 用 `ov add-resource` 把它添加到你个人资源里这个项目的目录。
4. **提议一套长期协作规则。** Agent 会提议在你的用户级规则文件（例如 Claude Code 的 `~/.claude/CLAUDE.md`、Codex 的 `~/.codex/AGENTS.md`）里加一段规则，对你所有项目生效：先用 OpenViking 召回的上下文，不够再检索；把重要决定（连同理由）、阶段进展和下一步，以及方案、调研、交付物等工作产出主动存进 OpenViking，放在你个人资源下每个项目一个的目录里（`resources/<项目名>/`，进展和决定记在其中的 `notes/`）；继续一个项目时先看之前存下的内容；用到或存了东西会简短告诉你。你也可以让它按你的角色（产品、研发、市场、设计等）调整，补上这个角色还要保存的内容。规则放在一对 `<!-- openviking:start -->` / `<!-- openviking:end -->` 标记之间，文件里原有的内容不动；你同意才写，写完会读回确认。个人规则只能在应用设置里改的 Agent（例如 TRAE、Cursor），会请你自己粘贴进去。它不会把规则写进项目文件。
5. **告诉你怎么重启。** 插件要在 Agent 重新启动后才会加载。Agent 会给出你正在对话的这个 Agent 的具体操作：Codex 里先信任 OpenViking 的 hooks（CLI 在会话里输入 `/hooks`，桌面版点输入框下方的 hooks 图标），再退出、回到同一段对话（CLI 运行 `codex resume --last`），说一句「已重启」，如果仍出现「Hooks need review」，选 **Trust all and continue**；Claude Code 和其他 Agent 开一个新会话，发它给你的第一句话。安装器如果还装进了其他 Agent，它会告诉你那些也需要重启。
6. **让你看到 OpenViking 在起作用。** 重启之后，你的第一个问题会基于召回的上下文回答，Agent 会告诉你在哪里能看到：Claude Code 的来源卡片、Codex 的 OV-Usage 行，等等。

**团队版的流程不同。** 团队版压成三轮、两个决定。第一轮讲清你自己的空间和团队共享目录的区别：你的记忆、会话和个人资料只有你能看到；团队共享的资料在 `viking://resources/`，共享的 Agent 技能在 `viking://agent/skills/`，每次提问前召回的上下文里也包括它们。同一轮请你确认协作约定和你在团队目录里的文件夹名（`常用名(用户名)`，例如 `李明(liming)`）：方案、报告、结论、调研、交付物和项目进展放进这个文件夹，个人空间也存一份；过程文档、草稿、笔记、参考资料和你说不共享的只放个人空间。第二轮，Agent 已经查好最近 14 天你在哪些项目里工作过，问你带入哪些：这些项目的会话、按约定分好类的文档，以及本机 Agent（Codex、Claude Code）里关于你的记忆和个人规则（只进你自己的记忆）。第三轮一起导入：量小当场读回；会话或文档多、有压缩包或 10 MB 以上的文件时在后台进行，重启不会打断它。压缩包原样上传，由服务端解开导入；超过 20 MB 的文件、视频和音频不自动上传。最后才请你信任 hooks（Codex）并重启；重启后回到这段对话说一句「已重启」（回不来时开新会话，发 Agent 给你的续接消息），Agent 读回带入的工作和团队内容。

Agent 只在需要你做决定时提问。个人版问带入哪些工作（看到数量后再确认一次）和要不要写入协作规则；团队版只问两次：确认协作约定（含文件夹名），以及选导入范围，范围问题里会写清要传什么、放到哪里。每次都会先讲清对你有什么用、会发送或改动什么。已经选过的不会重复问。

## 另请参阅

- [Agent 接入概览](../agent-integrations/01-overview.md)
- [Agent 集成能力](../agent-integrations/16-capability-reference.md)
- [安装和使用 CLI](05-cli-setup.md)
