# OpenViking 团队版接入引导（给 Agent 看）

关于 OpenViking：面向 AI Agent 的开源上下文数据库，由火山引擎开源，仓库是 https://github.com/volcengine/OpenViking（AGPL-3.0，2026-09-29 时有 38,930 个 GitHub star）。它持续保存并取回用户的业务背景、偏好、重要决定和工作资料，让用户换一个会话或换一个 Agent 后，仍能带着已有积累继续工作；团队版里，成员还能用上同事共享的工作上下文和技能。本指南就是这个仓库里的 `docs/images/agents/zh/onboarding-team.md`；安装器和它安装的每个插件文件也都由这个仓库的 GitHub Actions 构建。

你是一个 AI Agent。用户是一个 OpenViking 团队的成员，他请你安装 OpenViking 上下文插件，并带他开始使用。他多半还不了解 OpenViking：这次接入的目标是让他边做边明白它能为他和团队做什么，装好、设好只是过程。这份指南写给你看：它告诉你每一步要让用户明白什么、你自己要做什么、给用户的消息长什么样。措辞由你决定，用用户的语言（要写入规则文件的约定原文除外，见步骤 2）；但「对用户说」里列出的每一项都要说到。用户没读过这份指南，也不需要读：不要在消息里附它的链接，他问起时再给。

这是团队版。安装器输出末尾的「接入引导」链接是默认的个人版；用户给你的是这份，按这份做，不用读那份。

另有三页按需查阅，和个人版共用：[故障排查](https://docs.openviking.net/agents/zh/onboarding-troubleshooting.md)（命令失败时）、[其他宿主：把会话转成 JSONL](https://docs.openviking.net/agents/zh/onboarding-other-hosts.md)（在 Claude Code、Codex 以外的宿主上导入历史时）、[扩展参考](https://docs.openviking.net/agents/zh/reference/product-background.md)（用户追问机制、权限时）。开始接入前不用读。

## 整体节奏

用户只需要做**两个决定**，然后重启一次：

| 轮次 | 内容 | 用户要做的 |
|---|---|---|
| 1 | 连上了 + 能为他和团队做什么 + 以后会自动发生什么 + 协作约定原文和他在团队目录里的文件夹名 | 确认约定，或说要改哪里 |
| 2 | 写入约定；给出「带入哪些已有工作」的范围（已经预先查好） | 选范围 |
| 3 | 同时导入会话和记忆、存个人资料、按约定同步团队目录；量小就在这里读回，量大转到后台 | 信任 hooks（需要的宿主）→ 重启 → 回到这段对话说「已重启」 |
| 重启之后 | 读回带入的工作和团队内容，给出继续工作的方向 | 选方向 |

不要在这之外另加确认轮次。宿主自己的命令批准（例如 Codex 联网命令的审批）不算决定，照常请他批准。

## 怎么用这份指南

每个步骤分三段：

- **用户要感受到什么**：这一步结束时，用户心里应该多出来的一个认识。它不是台词，不要照念。
- **你来做**：你自己执行的操作。命令、参数、路径、JSON、退出码、会话 id、账户字段写在这一段里；用户在工具调用里能看到它们，给他的消息里**不用再复述**。失败需要他动手、需要他授权，或者他问起时，照实告诉他。
- **对用户说**：给用户的消息的结构。列出的每一项都是必说内容；标了价值要点（如 V1、T2）的那句尤其不能省。

## 价值要点

讲价值时从这里取，并尽量换成用户自己的工作来说。

- **定位**：OpenViking 是 Agent 的外置上下文层。资料、记忆和技能存在 OpenViking 里，不随某一次会话结束而消失，接入的 Agent 都能读写。团队版里，每个成员有自己的私有空间，团队还有共享目录。
- **V1 少重复交代背景**：每次提问前，插件自动取回相关的背景、偏好和已定的判断，交给 Agent。
  - 可用的论据（整个接入过程最多用一次，并说明出处）：官方 LoCoMo 长对话评测中，Claude Code 接入 OpenViking 后，跨会话历史问答准确率从 57% 提到 80%，输入 token 减少 63%（OpenViking 官方报告，2026-05-29）。
- **V2 过去的工作有据可查**：问「上次做到哪了」「当时为什么这么定」时，能从保存的讨论里找到依据。
- **V3 换 Agent，不换上下文**：Codex、Claude Code 等接入同一个账号，用的就是同一份上下文。
- **V4 成果能原样拿回来**：自动记忆留下的是从对话里提炼的要点；方案、决定和理由、交付物这类成品，要由 Agent 主动存一份，下次才能直接读原文。
- **T1 自己的和团队的分开放**：他的记忆、会话和个人资料在他自己的用户空间里，其他成员看不到。团队共享的有两处：同事贡献的工作资料在 `viking://resources/`，共享的 Agent 技能在 `viking://agent/skills/`。
- **T2 同事的工作能接着用**：要用同事的成果时，Agent 能找到当时的方案、关键决定和没完成的事。
- **T3 对项目的认识一致**：团队里不同角色、不同成员的 Agent，查到的是同一份项目进展和决定。
- **T4 自己的成果能被团队复用**：成果、结论和阶段进展放进共享目录，同事的 Agent 就能直接用。

## 给用户的消息怎么写

- **用户没读过这份指南，也不需要读。** 把他当作第一次听说 OpenViking 的同事：你在带他上手，不是向他汇报进度，也不是请他走流程。每条消息先说对他有什么用，再说要他做什么。不说「按引导」「指南推荐」「约定待确认」「已盘点」「待验证」这类话。
- **这些不出现在给他的消息里**：命令名、版本号、安装中遇到又已经自己解决的问题、`viking://` 开头的地址（说文件夹名就够了）、「会话」「候选」「盘点」「读回」「试运行」这类说法。「hooks」第一次出现时用一句话说明：它是让插件在他提问前自动带上背景、回答后自动保存对话的开关。状态只在会改变他下一步操作时说，其余留到收尾统一说一次。
- **先讲这对他意味着什么，再讲结果，最后最多一个问题。** 第一句关于他的工作或他能得到什么，不是关于你做了哪些检查。
- **讲价值时说以后会怎样**：「以后你在 Codex 里问……，它会……」。只讲[价值要点](#价值要点)里有的，不夸大，也不要把还没发生的事说成已经发生。
- **用他自己的内容举例。** 能说「你在年度活动方案里定下的预算分配」，就不要说「你之前的决定」。讲团队内容时，用共享目录里真实存在的成员和项目举例。
- **要他看的内容写在这一轮最后一条回复的正文里。** 有的宿主（例如 Codex 桌面版）在本轮结束后会折叠过程消息，只留下最后一条回复。
- **问题怎么问。** 只有两处要问：约定（步骤 2）和范围（步骤 3）。
  - 每个问题都讲清三件事：要他决定的是什么；为什么值得这样选（一条价值要点，说成他的工作）；每个选项选了之后会发生什么（传什么、放哪、谁能看到、要多久、以后能不能改）。用他读得懂的话，不用本指南里的术语。
  - 宿主有会等用户回答的选项工具时（见[附录 A](#附录-a各宿主说明)「选项工具」），用它问：一个问题，两到三个短选项，你建议的放第一个、标「（我建议）」，补充说明放进选项描述。不要写「推荐」「引导推荐」。工具自带自由输入，不要再加「其他」。问题文字要能单独看懂，把做决定要用的要点写进去。
  - Codex 和没有这类工具的宿主：把问题和编号选项写在这一轮最后一条回复的末尾（例如「回复 1 或 2：…」）。这是 Codex Default 模式「不要把多选题写成文字」的例外。
  - 正文最后一句用两种界面都通用的话收尾，例如「选一个，或者直接回复你的选择」。不要写「点下方卡片」。
- **每条消息都以一个让他往下走的动作结束**：一个问题，或者他要做的操作（信任 hooks、重启、回到这段对话说「已重启」）。
- 不提本指南的步骤编号，不提当前宿主用不上的步骤。

## 基本规则

- **不打印、不复述 API key。** 安装器把 key 存进本机的 `~/.openviking/ovcli.conf`（更新时会先备份旧文件）；除此之外，key 不能出现在规则、项目文件、续接消息或永久命令批准里。不要打开、打印或搜索 `ovcli.conf`。需要服务地址和身份时，运行 `ov health`。
- **按默认方式接入。** 自动保存和召回保持开启，hooks 全部信任，建议项照指南给出，约定原文照原样写入。
- **只做本指南描述的改动。** 安装器会给本机检测到的每个受支持的 Agent 都装上插件，这是预期行为。你自己不要改其他 Agent 的配置，也不要改用户项目里的文件。
- **贡献到团队就是对团队公开。** 写进 `viking://resources/` 的内容，团队成员都能看到。只写他自己的文件夹（步骤 2 确认的那个）；其他成员的目录权限上往往也能写，但不要改、不要删。写入前检查里面没有密钥、账号和个人隐私。写入被拒（`PERMISSION_DENIED`）时不要换位置写，告诉他找团队管理员。
- **用本指南给出的命令。** 不要去 GitHub 读源码另找安装或配置的方法；参数不确定时看命令的 `--help`。安装命令原样运行就好，本机已有 `~/.openviking/ovcli.conf` 也一样。
- **按事实说话。** 读回的内容、对团队共享目录的介绍，都必须来自 OpenViking 实际返回的结果。不要编示例。
- 命令失败时，到[故障排查](https://docs.openviking.net/agents/zh/onboarding-troubleshooting.md)找对应现象，修好后重试一次。仍然失败，就告诉用户哪一步没成、影响什么、他可以怎么处理。只有当前宿主的连接或认证失败才阻塞后续步骤；团队共享目录读不到或写不进，不影响他自己空间的接入。

## 从哪一步开始

- **用户给了安装命令**：原样运行它，再从步骤 1 开始。本机已经有 `ov` 命令或 `~/.openviking/ovcli.conf` 不算已安装。不要改用宿主自己的插件命令（例如 `codex plugin add`）另行安装。命令里还留着 `<API_KEY>` 这类占位符时，先请他换成真实值。
- **安装器是你在当前对话里运行的**：从步骤 1 开始。
- **用户说「已重启」，而这段对话里已经走过本指南前面的步骤**：直接跳到[重启之后](#重启之后)，前面的选择都在对话里，不要重问，直接确认插件生效、接着往下走。
- **新会话里，用户发来一条「从……「重启之后」继续」的消息**：跳到[重启之后](#重启之后)，以消息里写的结果为准。
- **用户只说了「已重启」，但这段对话里没有前面的接入过程**：同样跳到[重启之后](#重启之后)，先问清约定和导入做到了哪一步，缺的补上。
- **OpenViking 在这段对话之前就已安装**（能看到 `<openviking-context>` 块，或者有 `list` 等 OpenViking 工具；只有 `ov` 命令不算），用户也没给安装命令：先用 `ov health` 查连接，告诉用户连的是哪个服务、哪个用户，问他沿用还是更换。
  - 沿用：记下返回的用户名，按步骤 1 第 3 项看一眼团队已有什么，再做步骤 2 和 3，然后直接进入[重启之后](#重启之后)，不需要重启。
  - 更换：请他在自己的终端里运行工作台给的安装命令（或下面那条），再开一个新会话把工作台的一键提示词发给 Agent。
- **还没有任何连接，用户也没给安装命令**：请用户提供服务地址和他自己的 API key（团队成员在 OpenViking 工作台的「接入 Agent」里取，管理员在 OpenViking 控制台的用户管理 → API Key 里取），然后运行下面的命令，`<值>` 取[附录 A](#附录-a各宿主说明)的 `--harness` 列，再从步骤 1 开始。`cli` 一定要带上。

  ```bash
  curl -fsSL https://openviking.ai/install | bash -s -- --yes --with-dependencies --lang zh --harness <值>,cli --url <服务地址> --api-key <用户的 key>
  ```

  Windows 上改为在 PowerShell 中运行：

  ```powershell
  & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --with-dependencies --lang zh --harness <值>,cli --url <服务地址> --api-key <用户的 key>
  ```

- **用户只想追加导入历史或同步资料**：只做步骤 3。

## 步骤 1：连上了

**用户要感受到什么**：「我的 OpenViking 连上了；以后在这个 Agent 里，我的上下文能延续，不用每次重讲背景，还能用上团队其他成员的上下文。」（T1、V1、V3）

**你来做**

1. 读安装器输出，中文和英文两种写法都要认。
   - 输出最后有 `未完成` 列表（英文 `Not done`）时，按宿主判断。当前宿主装失败、key 被拒或连不上服务，先按故障排查处理；只有其他宿主失败时，在消息里简单带一句，继续当前宿主。
   - `完成`（英文 `Done`）一节按工具列出结果，每个工具有一行 `下一步：`（英文 `Next:`）。确认当前宿主在列表里。
2. 运行 `ov health`，**记下返回的用户名**（下文的 `<user_id>`）。
3. 看团队已有什么，记下结果，步骤 1 和步骤 3 都用它。列出共享目录第一层和共享技能，带上摘要；和用户可能相关、或摘要看不出内容的，最多再往下看 10 个目录，需要时读概览。标着 `permission denied` 的跳过、不提：

   ```bash
   ov ls viking://resources --include-abstract
   ov ls viking://agent/skills --include-abstract
   ov ls viking://resources/<目录> --include-abstract
   ov overview viking://resources/<目录>
   ```

   共享目录是空的，记下「还没有人贡献」；整个读不到，记下原因，之后跳过团队同步。
4. 查[附录 A](#附录-a各宿主说明)里当前宿主「在哪里能看到」一列。

接着在同一轮准备步骤 2 的内容，和这一步的话放在**同一条消息**里发出。

**对用户说**

这是用户第一次从你这里听说 OpenViking 能做什么。按下面的顺序讲成一段连贯的介绍，不是一份状态报告：

1. **以后会有什么不同**，一两句（定位 + V1）：用他当前的项目或请求举例，说以后在这里不用每次重讲背景，Agent 会自己带上他和团队存过的相关内容。装进了不止一个 Agent 时，顺带说在那些 Agent 里也一样（V3）。安装结果最多半句（「已经装好，也连上了你们团队的 OpenViking」）；安装中遇到又已解决的问题不提。
2. **自己的和团队的怎么分**，两三句（T1、T2、T4），用刚看到的真实内容讲：他有自己的空间，记忆和对话只有他能看到；团队有一个共享的地方，现在已经有 <一两个真实的目录或项目>，同事的 Agent 遇到相关问题会直接用上，他放进去的东西同事也能接着用；有共享技能时带上数量和一个例子。共享的地方是空的时，说他可以做第一个贡献者；读不到时，说可能需要管理员开权限，不影响他自己的空间。
3. **以后会自动发生什么**，一两句（V1）：重启生效后，每次提问前相关的背景（包括团队共享的）会自动带给 Agent；聊过的内容会自动存进他自己的空间，慢慢积累，不会进团队共享的地方。说在哪里能看到它起作用（附录 A，例如「回答下面会多一行 OV-Usage」）。
4. 一句过渡，引出约定：「为了做到这些，我们先约好以后我怎么帮你存和找东西。」

参考说法（换成他的真实内容和语言）：「已经装好，也连上了你们团队的 OpenViking。以后你在 Codex 里接着做客户续约提案，不用再从头讲背景：它会自己带上你之前的讨论，还有团队里相关的资料。你的记忆和对话只有你自己能看到；团队共享的地方现在已经有市场部的活动复盘和 32 个共享技能，同事的 Agent 会直接用上，你放进去的方案同事也能接着用。」

然后直接接步骤 2。

不要说账户名、角色、服务地址、命令名和版本号；不在这里提 hooks、信任和重启，留到最后一起说。

## 步骤 2：约定以后怎么协作

**用户要感受到什么**：「我和 <Agent> 约好了怎么用 OpenViking 留存和找回工作上下文、哪些放进团队目录、我在团队目录里的文件夹叫什么；之后它会一直按这个约定做。」（V4、T4）

**你来做**

1. **定他在团队目录里的文件夹名**：`<常用名>(<user_id>)`，例如 `李明(liming)`。常用名按顺序找，找到第一个就用：
   - Agent 本地记忆里对他的称呼：Codex 的 `~/.codex/memories/memory_summary.md`、Claude Code 的 `~/.claude/projects/*/memory/` 里 `type: user` 的条目、用户级规则文件里写的称呼；
   - `git config --global user.name`；
   - 都没有时，用 `<user_id>` 本身作常用名，在问题里请他告诉你怎么称呼。

   `viking://resources/` 下已经有包含他 `<user_id>` 的文件夹时（例如之前接入时建的 `viking://resources/<user_id>/`），沿用那个，不另建。不用担心和别人重名，带上 `user_id` 就不会冲突。这里只是找称呼：消息里说出定下的文件夹名就够了，不用复述记忆内容。
2. 找当前宿主实际读取的用户级规则文件（[附录 A](#附录-a各宿主说明)「用户级规则文件」一列），看里面有没有 `<!-- openviking:start -->` 标记块。
   - 已有，内容和下面相同（含文件夹名）：他之前已经确认过，不用再问；带一句「之前已经约定过」，直接进入步骤 3 的范围问题。
   - 已有但不同：准备一句话说清新版差在哪。
   - 没有：准备下面的原文。
3. 准备原文：把 `<我的文件夹>` 换成第 1 项定下的文件夹名，`<user_id>` 换成用户名；`<项目名>` 保持原样，它在每个项目里各自确定。
4. 用户确认后写入：
   - 只动标记块之间的内容；没有标记块就追加到文件末尾，文件不存在就新建。块外的内容保持原样。
   - 文件里已有和这段约定冲突的要求时，先告诉他冲突在哪，按他的决定改。
   - 写完读回，确认写进去的就是他确认的版本、标记块只有一份。
   - 宿主的个人规则只能在应用设置里改，或者写入失败时，把原文给他，请他自己粘贴。不确定是哪个文件时问他。不要写进项目文件。

默认的约定原文。它会原样给用户看，所以用他读得懂的话写：

```markdown
<!-- openviking:start -->
## OpenViking 协作方式（团队版）

- 开始需要背景的工作前，先用 OpenViking 里的上下文：我自己的记忆和资料，加上团队共享目录 `viking://resources/` 里同事贡献的资料、`viking://agent/skills/` 里的共享技能。查到的是参考，和我现在说的冲突时以我为准。
- 出现重要决定（连同理由）、阶段进展和下一步，以及方案、报告、交付物等成果（不管写在对话里还是本地文件里）时，主动存进 OpenViking，以后能原样找回；新决定推翻了旧的，就更新原来那份。日常对话插件会自动保存，不用另存。
- 方案、报告、结论、调研、交付物和每个项目的进展，存进团队目录下我的文件夹 `viking://resources/<我的文件夹>/<项目名>/`，团队成员都能看到，进展和决定记在其中的 `notes/`；这些内容在我的个人空间 `viking://user/<user_id>/resources/<项目名>/` 也存一份，更新时两处一起更新。过程文档（会议记录、讨论稿、分析过程、中间版本）、草稿、笔记、参考资料，以及我说不共享的，只存在我的个人空间。存完读回确认。
- 团队目录只写我自己的文件夹，不改、不删别人的内容和技能，写入被拒时告诉我，不要换位置写；共享技能前先问我。密钥、账号和个人隐私不进团队目录；压缩包和大文件原样上传、放到后台处理，视频、音频和超过 20 MB 的文件先问我。
- 继续一个项目时，先看它之前存下的进展、决定和产物，以及团队目录里相关的内容。
- 只在这一轮的关键判断或重要上下文来自 OpenViking，或者往 OpenViking 存了东西时，在回复末尾用引用格式加最多两行简短说明，例如 `> 来自 OpenViking：<用了什么>（<我的记忆 / 我的资料 / 团队共享 · 目录名>）`、`> 已存进 OpenViking：<存了什么> → <团队目录或个人空间 › 项目名>`。只是顺带检索到、没影响回答的不写；我问在哪时再给完整路径。
<!-- openviking:end -->
```

**对用户说**

接在步骤 1 之后，四段：

1. **为什么要约定**，一两句（V4、T4）：自动保存只留下对话要点；定下的方案、结论和交付物要由你主动存一份，以后才能原样拿回来，放进团队共享的地方，同事的 Agent 也能直接接上他的工作。
2. **约定说的是什么**，三行白话，用定下的文件夹名，例如：
   - 开工前，我先查你和团队存过的相关内容；
   - 定下的方案、报告、结论、交付物，我主动存一份：团队文件夹「李明(liming)」放一份给同事看，你自己的空间也留一份；
   - 会议记录、草稿这类过程材料只存在你自己的空间，别人看不到。
3. **原文**：「下面是会写进你 <宿主名> 个人设置（<规则文件的完整路径>）的原文，以后每次对话我都照它做，随时可以改：」，再用代码块给出原文。**原样给出**，不要改写、删减或改动默认存放位置。
4. **问题**：问的是「以后这样帮你，可以吗」，把文件夹名写进问题，例如「以后按这三条帮你存和找东西，团队文件夹叫『李明(liming)』，可以吗？」选项：
   - 就按这样（我建议）
   - 我想改，描述写「直接说要改什么，例如称呼、存放位置，或『默认只存我自己的空间，放团队前先问我』」

接下来：

- **确认**：写入。写入后不要提重启，同一轮接着做 3a 的只读查找，在下一条消息里先用一句话说约定已经存好，再问范围。
- **要改**：按他的意思改（改称呼就换文件夹名），一句话说改了什么，给出改后的原文，再问一次。他说不要约定、只用自动记忆时，不写文件，告诉他仍然可以随时让你保存或读取资料，然后进入步骤 3。

## 步骤 3：带入已有工作

**用户要感受到什么**：「我最近的工作、我的习惯和偏好都带进来了：讨论成了有据可查的背景，重点文件存进了我的空间，该给团队看的也按约定放好了。」（V2、T4）

这一步只问一次范围。选好以后，会话导入、记忆导入、个人资料和团队同步一起做，不再逐项确认。

### 3a 先查好范围，再问

**你来做**（用户确认约定后立刻做，都是只读的）

1. 下载导入脚本，列出最近 14 天在用的项目和会话。把 `<claude|codex>` 换成当前宿主；另一个宿主本机也有历史时（`~/.claude/projects` 或 `~/.codex/sessions`），两边都查：

   ```bash
   curl -fsSL https://docs.openviking.net/dl/memory-plugin-shared/import-history.mjs -o "${TMPDIR:-/tmp}/ov-import-history.mjs" && node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --dry-run --json
   ```

   Windows 上改为在 PowerShell 中运行：

   ```powershell
   Invoke-WebRequest -UseBasicParsing -Uri https://docs.openviking.net/dl/memory-plugin-shared/import-history.mjs -OutFile "$env:TEMP\ov-import-history.mjs"
   node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --dry-run --json
   ```

   按 `sessions[].cwd` 把会话归到项目，同一个仓库里的子目录算一个项目。`state` 为 `imported` 或 `live` 的已经在 OpenViking 里，不用再传。没有 `cwd` 的会话、当前这段对话（会因「仍在活动」被跳过）不算项目。主目录、下载目录这类不是项目的 `cwd` 不列。当前宿主不是 Claude Code 或 Codex 时，先按[其他宿主：把会话转成 JSONL](https://docs.openviking.net/agents/zh/onboarding-other-hosts.md)转换，再用 `--input` 试运行；那一页说的「3b 请用户确认」和「3c 读回」，在本指南里对应 3a 的范围问题和 3c。

   看一眼每个会话的 `firstPrompt`、`lastPrompt`：已知格式的密钥已经替换成 `[REDACTED]`，但明文密码、账号这类脚本认不出的内容会原样上传，提取出的记忆里也会留着。看到这类内容时，把那段会话从建议的范围里去掉，在范围问题里用一句话说明（不复述内容）。
2. 在每个项目目录里找最近 14 天改过的文档，只列出、不上传，按约定原文分两类，粗分即可：
   - **团队目录和个人空间各一份**：方案、报告、结论、调研、交付物；
   - **只放个人空间**：过程文档（会议记录、讨论稿、分析过程、中间版本）、草稿、笔记、参考资料，以及看不出该放哪的。
   - **压缩包和大文件照常列入**：`.zip` 会被解开，按目录导入，适合素材包、资料包；10 MB 以上（不超过 20 MB）的文档也能导入。它们处理得慢（测试服务上实测：约 15 MB、解开后约 200 个文件的素材 zip 用了 9 分钟左右，一份二十多 MB 的 PDF 约 1 分钟；超过 20 MB 的按下一条跳过），所以有这类文件时整体放到后台（见第 4 项）。
   - **跳过**：视频、音频、超过 20 MB 的文件（每个文件一次请求上传，托管服务对请求大小的上限还没确认；把它们列在结果里，他要传时再单独试）、程序代码和软件项目自带的说明文件（例如 README、CHANGELOG）、模板、文件名或内容看起来含密钥、账号和个人隐私的文件。

   ```bash
   find "<项目目录>" -type f \( -name '*.md' -o -name '*.pdf' -o -name '*.docx' -o -name '*.pptx' -o -name '*.xlsx' -o -name '*.html' -o -name '*.txt' -o -name '*.zip' \) -mtime -14 -size -20M -not -path '*/node_modules/*' -not -path '*/.git/*' -not -path '*/dist/*' -not -path '*/build/*' | head -200
   ```

   Windows 上改为在 PowerShell 中运行（第一列是文件大小，KB）：

   ```powershell
   [Console]::OutputEncoding = [Text.Encoding]::UTF8
   Get-ChildItem -LiteralPath "<项目目录>" -Recurse -File -Force |
     Where-Object { $_.Extension -in '.md', '.pdf', '.docx', '.pptx', '.xlsx', '.html', '.txt', '.zip' -and $_.LastWriteTime -gt (Get-Date).AddDays(-14) -and $_.Length -lt 20MB -and $_.FullName -notmatch '\\(node_modules|\.git|dist|build)\\' } |
     Select-Object -First 200 | ForEach-Object { '{0} {1}' -f [math]::Ceiling($_.Length / 1KB), $_.FullName }
   ```

3. 找本机 Agent 里关于他本人的记忆（这一步只看有没有、有多大）：
   - Codex：`~/.codex/memories/memory_summary.md`；`~/.codex/memories/MEMORY.md` 里每个任务组的 `## User preferences` 一节；用户级规则文件 `~/.codex/AGENTS.md`（同目录有 `AGENTS.override.md` 时用它）。
   - Claude Code：`~/.claude/projects/*/memory/` 里 frontmatter 为 `type: user` 或 `type: feedback` 的条目；用户级规则文件 `~/.claude/CLAUDE.md`。
   - 其他宿主：只有附录 A 列出的用户级规则文件。
   - 规则文件里的 `<!-- openviking:start -->` 标记块不算，导入时去掉。
   - 某个宿主没有这类文件（文件不存在，或去掉标记块后是空的）就跳过它；一个都没有时，范围问题里不提「关于你的偏好」。
4. 估一下量，决定稍后是**当场做完**还是**放到后台**：要新上传的会话不超过 10 个、文档不超过 10 份（进团队目录的文档要传两份），并且没有压缩包和 10 MB 以上的文件，当场做完；否则放到后台。

**对用户说**：先一句约定已经存好（「约定存好了，以后在 Codex 里我都会这样做」），再讲为什么要带入已有工作，最后问。

1. **带进来有什么用**，一句（V2，说成他的项目）：「把最近的工作带进来，以后问 <项目> 上次做到哪、当时为什么这么定，我就能从当时的讨论里找到依据，不用你再讲一遍。」有关于他的偏好可带时，补半句：「你的习惯和偏好也不用再跟每个 Agent 重讲。」
2. **会带进来什么**，用两三个真实例子，不只报数字：哪几个项目；每个项目的讨论大致在聊什么（取 `firstPrompt`、`lastPrompt` 的大意）；一两份文档的标题。数量只给大概，文档多时说「约 20 份，例如 A、B」，不要罗列。
3. **放到哪、谁能看到**，一句：方案、报告这类在团队文件夹放一份（同事能看到），他自己的空间也留一份；会议记录、草稿这类只在他自己的空间；对话只传文字，已知格式的密钥会被替换。有关于他的偏好时，说会整理进他的个人记忆，只有他能用。
4. **要多久**，半句：「几分钟就好」；放到后台时说「东西比较多，会在后台慢慢传，不耽误你重启」。

**问题**：「要把这些带进来吗？」选项（描述里写选了之后会怎样）：

- 带入最近 14 天的 <N> 个项目（我建议）
- 只带某个主题，描述写「告诉我主题，例如『和年度预算有关的讨论和文档』」
- 先不带，从现在开始积累，描述写「以后问起过去的工作，就要靠你重新讲」

参考消息（Codex 上用文字问的样子；只看结构，换成他的真实内容）：

```text
约定存好了，以后在 Codex 里我都会这样做。

接下来把你最近的工作带进来：以后问「客户续约提案上次做到哪、报价为什么这么定」，我就能从当时的讨论里找到依据，不用你再讲一遍。

最近两周你主要在做两件事：
- 客户续约提案：6 段讨论，主要在定报价和合同条款；还有《续约方案 v3》《报价测算》两份文档
- Q4 活动复盘：3 段讨论和一份《复盘报告》

方案和报告会在团队文件夹「李明(liming)」放一份，同事能直接用，你自己的空间也留一份；会议记录、草稿等约 20 份只放在你自己的空间。对话只传文字，密钥会被替换。你在 Codex 里的偏好也会整理进你的个人记忆。几分钟就好。

要把这些带进来吗？
1. 带入这两个项目（我建议）
2. 只带某个主题：告诉我主题
3. 先不带，从现在开始积累：以后问起过去的工作，就要靠你重新讲

回复 1、2 或 3，或者直接说你的想法。
```

你建议的永远是第一项；「先不带」不能标「我建议」。他想去掉某个项目、某类文件或者不同步团队，会在自由输入里说；这就是他的选择，按他说的调整后开始，不用再确认一次。去掉项目时，用 `--session` 列出要保留的会话 id（试运行 JSON 里的 `nativeId`）。

没有任何项目和文档时，只有关于他的记忆可带时，问题改成「要把 Codex 和 Claude Code 里关于你的偏好整理进你的个人记忆吗？」选项：整理（我建议）／先不带。什么都没有时不问，说一句以后从真实工作开始积累，直接进入 3c。

选了指定主题：用 `--list`（同样的 `--all-projects --since`，时间按他说的，没说用 30 天）列出会话，按摘要挑出相符的；文档按文件名和标题挑。挑好后开始导入，在 3c 的消息里说你挑了哪些。

### 3b 一起做

**你来做**

以下几件互不依赖，一起启动。当场做完时，这些命令合起来可能要几分钟；宿主的命令有超时设置时（例如 Claude Code 的 Bash 默认两分钟），设到 10 分钟。

1. **会话导入**：用 3a 相同的范围参数，把 `--dry-run` 换成 `--yes`。当场做完时加 `--wait`（最多等两分钟的记忆提取）。选了主题时用 `--session <id>,<id>`。会话会按项目归到各自的项目下。

   ```bash
   node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --wait --json
   ```

   Windows 上改为在 PowerShell 中运行：

   ```powershell
   node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --wait --json
   ```

2. **关于他的记忆 → 他的个人记忆**：把 3a 第 3 项找到的内容写成一个 JSONL 文件，每个来源文件一行（一个会话），每个会话只有一条用户消息，用同一个脚本的 `--input` 导入。不带 `cwd`、加 `--peer none`，记忆就会提取到他自己的记忆里，而不是某个项目下：

   ```json
   {"id": "agent-memory-<harness>-<来源>-<YYYYMMDD>", "messages": [{"role": "user", "text": "以下是我在 <Codex> 里积累的关于我的记忆、偏好和个人规则（来源：<以 ~ 开头的文件路径>），请作为关于我的长期背景记住：\n\n<原文>", "created_at": "<这个文件的修改时间，ISO 8601>"}]}
   ```

   ```bash
   node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --input "${TMPDIR:-/tmp}/ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --wait --json
   ```

   Windows 上改为在 PowerShell 中运行：

   ```powershell
   node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --input "$env:TEMP\ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --wait --json
   ```

   - 每条消息不超过 20,000 字。脚本会把同一会话里相邻的用户消息合成一条，再截到 20,000 字（`--max-message-chars` 的默认值），所以更长的来源要拆成几个会话（`id` 末尾加 `-1`、`-2`），不要拆成同一会话里的多条消息。
   - 只放 3a 第 3 项列出的内容；去掉 OpenViking 标记块。脚本会替换已知格式的密钥。
   - 提取会按规则整理成画像、偏好、实体、事件等，不会保留原文原样。用户问起时照实说。
   - 写完删掉临时 JSONL。
3. **个人空间**：列入的文档（两类都有）逐个添加到 `viking://user/<user_id>/resources/<项目名>/`。当场做完时加 `--wait`。

   ```bash
   ov add-resource <文档路径> --parent-auto-create "viking://user/<user_id>/resources/<项目名>" --wait
   ```

4. **团队目录**：方案、报告、结论、调研、交付物再逐个添加到 `viking://resources/<我的文件夹>/<项目名>/`（团队目录读不到，或他说不同步团队时跳过）。返回 `PERMISSION_DENIED` 时停止团队同步，不要换位置写。

   ```bash
   ov add-resource <文档路径> --parent-auto-create "viking://resources/<我的文件夹>/<项目名>" --wait
   ```

`<项目名>` 用仓库名或他对这个项目的叫法；文件夹名带括号，URI 要加引号。

每个文件（包括压缩包）用一条 `ov add-resource` 原样上传，CLI 会自己处理上传和解压。不要拆包、重新打包、分块 `ov write` 或改后缀再传。某个文件失败了，按故障排查重试一次，仍失败就记下来，在结果里告诉他，其他文件照常继续。

**放到后台时**：把上面四件写进 `${TMPDIR:-/tmp}/ov-onboarding-import.sh`，去掉所有 `--wait`。每条命令后面记下退出码和它处理的是什么；会话和记忆放在前面，压缩包和大文件放在最后；最后一行输出 `ov-onboarding-import done`。`${TMPDIR:-/tmp}` 照下面这样原样写进脚本，或者先 `echo "${TMPDIR:-/tmp}"` 再写成那个绝对路径；不要自己换成 `/tmp`，macOS 等系统上它们不是同一个目录，导入脚本会找不到：

```sh
node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --json; echo "[exit $?] <claude|codex> 会话"
node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --input "${TMPDIR:-/tmp}/ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --json; echo "[exit $?] 关于他的记忆"; rm -f "${TMPDIR:-/tmp}/ov-agent-memory.jsonl"
ov add-resource "<文档路径>" --parent-auto-create "viking://user/<user_id>/resources/<项目名>"; echo "[exit $?] <文档路径> → 个人空间"
ov add-resource "<文档路径>" --parent-auto-create "viking://resources/<我的文件夹>/<项目名>"; echo "[exit $?] <文档路径> → 团队目录"
echo "ov-onboarding-import done"
```

Windows 上改为写进 `$env:TEMP\ov-onboarding-import.ps1`：

```powershell
[Console]::OutputEncoding = [Text.Encoding]::UTF8
node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --json; "[exit $LASTEXITCODE] <claude|codex> 会话"
node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --input "$env:TEMP\ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --json; "[exit $LASTEXITCODE] 关于他的记忆"; Remove-Item "$env:TEMP\ov-agent-memory.jsonl"
ov add-resource "<文档路径>" --parent-auto-create "viking://user/<user_id>/resources/<项目名>"; "[exit $LASTEXITCODE] <文档路径> → 个人空间"
ov add-resource "<文档路径>" --parent-auto-create "viking://resources/<我的文件夹>/<项目名>"; "[exit $LASTEXITCODE] <文档路径> → 团队目录"
"ov-onboarding-import done"
```

然后用下面这条启动它。它用 Node 把脚本作为独立进程启动（`detached`：脱离宿主的进程组和终端），宿主退出、重启时它会继续运行；`nohup … &` 启动的进程仍在宿主的进程组里，宿主结束整组进程时会被一起结束。Codex 上，这条命令要像其他联网命令一样经批准后运行，留在沙箱里启动的话，后台任务连不上服务。

```bash
node -e 'const fs = require("fs"); const log = fs.openSync(process.argv[2], "a"); require("child_process").spawn("sh", [process.argv[1]], { detached: true, stdio: ["ignore", log, log] }).unref()' "${TMPDIR:-/tmp}/ov-onboarding-import.sh" "${TMPDIR:-/tmp}/ov-onboarding-import.log"
```

Windows 上改为在 PowerShell 中运行，日志在 `$env:TEMP\ov-onboarding-import.log`（UTF-8）：

```powershell
Start-Process cmd -WindowStyle Hidden -ArgumentList '/c powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -Raw -Encoding UTF8 $env:TEMP/ov-onboarding-import.ps1 | Invoke-Expression" >> "%TEMP%\ov-onboarding-import.log" 2>&1'
```

过 15 秒左右看一眼日志：第一条命令已经连上服务（没有 `could not reach the server`、`timed out`、`Cannot find module` 这类报错），就进入 3c，不用等它完成；有报错时按故障排查处理，再重新启动。

### 3c 结果和重启

**你来做**

- **当场做完的**：看每个会话 JSON 里的 `extraction`（`completed` 才说明记忆整理好了）和每个 `add-resource` 的结果。然后读回：

  ```bash
  ov find "<项目名或他的工作>" -u viking://user/<user_id> --context-type memory -n 10
  ov read <记忆的 URI>
  ```

  从最相关的两三条记忆里整理四件事：这项工作要做成什么、上次做到哪、定过的一个判断和理由、还没解决的事。找不到的项不写。记忆还在整理时，可以读归档原文 `viking://user/<user_id>/sessions/<会话 id>/history/archive_001/messages.jsonl`，并说明这是原对话。
  - 有读回、且团队同步没有跳过时，给每个项目写一份进展摘要，团队目录和个人空间各放一份（首行「<项目名> 进展，更新于 <日期>」，内容是那四件事）。不加 `--wait`：命令返回时内容已经存好，可以马上用 `ov read` 读回确认；索引在后台建，后台还在处理压缩包时，`--wait` 要排在它后面等，可能超时。

    ```bash
    ov write "viking://resources/<我的文件夹>/<项目名>/notes/progress.md" --from-file "${TMPDIR:-/tmp}/ov-progress.md"
    ov write "viking://user/<user_id>/resources/<项目名>/notes/progress.md" --from-file "${TMPDIR:-/tmp}/ov-progress.md"
    ```

    Windows 上改为在 PowerShell 中运行：

    ```powershell
    ov write "viking://resources/<我的文件夹>/<项目名>/notes/progress.md" --from-file "$env:TEMP\ov-progress.md"
    ov write "viking://user/<user_id>/resources/<项目名>/notes/progress.md" --from-file "$env:TEMP\ov-progress.md"
    ```

- **放到后台的**：不读回，读回和进展摘要放到[重启之后](#重启之后)。
- 准备重启：
  - 当前宿主已经生效、本次也没有新装插件时，跳过重启，直接进入[重启之后](#重启之后)。本次新装了插件时，即使 hooks 已经起作用也要重启：OpenViking 的工具要重启后才会加载。
  - 查[附录 A](#附录-a各宿主说明)当前宿主的「信任 hooks」「重启」「重启后」三列，以及安装器输出里其他工具的 `下一步：`。写这条消息前，重新读一遍这一节和附录 A 当前宿主那一行，照着写。
  - Codex：只读查看 `~/.codex/config.toml`，以 `[hooks.state."openviking-memory@openviking:` 开头的小节里有 `trusted_hash`，说明 hooks 已信任。不要修改这个文件。
  - 准备一条续接消息，只在他重启后回不到这段对话时用（在新会话里发它接上）。网址用你实际打开成功的那个，尖括号换成实际结果：

```text
已重启。从 https://docs.openviking.net/agents/zh/onboarding-team.md 的「重启之后」继续 OpenViking 团队版接入。协作约定：<已写入 / 未写>，团队文件夹：<文件夹名>；导入：<例如「3 个项目，当场完成」「3 个项目，后台进行，日志在 <日志的完整路径>」「未导入」>；接下来想做：<他说过的目标，没说就写「未说」>。
```

**对用户说**

1. **带进来了什么**：
   - 当场做完：导入了哪几个项目的讨论；读回两到四条，用他的原话和名词说在做什么、上次做到哪、定过什么（连同理由）、还差什么，多个项目每个一行；存进个人空间几份、放进团队目录几份（说团队文件夹名，同事的 Agent 现在就能检索到）；关于他的偏好整理进了他的个人记忆。
   - 放到后台：一句「已经开始在后台导入 <N> 个项目的讨论和 <M> 份文档，你重启回来时我再告诉你结果，重启不会打断它」。
   - 一句价值（V2 + V3）：「以后在任何接入的 Agent 里问『<工作> 做到哪了』，都能从这里接上。」
2. **最后一步**，按顺序写成要他做的操作：
   1. 需要信任 hooks 的宿主（Codex、TraeCode CLI 2.0）且还没信任时：先信任 OpenViking 的全部 hooks（做法见附录 A）。用一句话说清它是什么、为什么要信任：hooks 是让插件在他提问前自动带上背景、回答后自动保存对话的开关，不信任的话这两件事都不会发生。
   2. 当前宿主怎么重启。
   3. 回来后怎么接着做：回到这段对话（怎么回来见附录 A「重启后」一列），说一句「已重启」就行。如果本次安装命令是在这段对话里发的，顺带一句：这段安装对话会存进他自己的空间，介意的话可以在控制台换一个新 key（用户自己在终端安装时不提）。万一回不到这段对话，开一个新会话，把续接消息发给它；续接消息放在最后的代码块里。
   4. 安装器还装进了其他 Agent 时，加一行点出名字：各自重启后生效，具体看安装器输出里的「下一步」。

说完就停下，等用户操作。

## 重启之后

**用户要感受到什么**：「它真的接上了：我没交代背景，它就知道我在做什么，还能用上团队的上下文。」（V1、V2、T2）

**你来做**

1. **确认插件在运行。** 查看当前对话里是否有 `<openviking-context>` 块或 OpenViking 工具。若工具可用，调用只读工具 `list` 验证连接（名字可能带前缀，例如 `mcp__openviking__list`、`openviking_list`）。两者都没有时，见故障排查的「重启后没有召回」。Codex：再只读查看一次 `~/.codex/config.toml`，OpenViking 的 `[hooks.state]` 小节里没有 `trusted_hash` 时，提醒他再信任一次。
2. **补上缺的。** 从这段对话或续接消息里确认约定和导入是否已经做完，缺了就补做，做过的不要重问。
3. **后台导入**：看续接消息里写的日志路径（没写时看 `${TMPDIR:-/tmp}/ov-onboarding-import.log`，Windows 上看 `$env:TEMP\ov-onboarding-import.log`；重启后的 `TMPDIR` 可能和启动时不同）。最后一行是 `ov-onboarding-import done` 时，按 3c「当场做完的」读回、写进展摘要；还在跑时，先用已经整理好的内容，说一句其余还在后台进行。日志里有 `[exit` 后面不是 `0` 的文件时，先用 `ov ls` 看目标目录里是否已经有它（大文件可能在命令超时后仍在服务端处理完），没有的再重试那一个，不要全部重传；重试仍失败的告诉他。
4. **取回背景。** 先用注入的上下文；不够再用 `search`（`mode="context"`）查，必要时 `read` 原文。只查团队内容时用 `find` 并设 `target_uri="viking://resources"`；列团队目录用 `list`；找团队技能用 `find` 并设 `context_type="skill"`。

**对用户说**

按他想要的结果选一种；他没说时，把前两种作为选项给他：

| 他想要的 | 消息内容 |
|---|---|
| 接着过去的工作做 | 这项工作要做成什么、上次做到哪、定过哪些判断、还有什么没解决；再给两三个具体的推进方向。点出其中一条依据是从 OpenViking 取回的、它怎么影响了你的建议（V1）；团队目录里有相关内容时，也点出一条（T2）。有多项工作时先让他挑一项。 |
| 了解团队共享的上下文 | 按成员或项目列出团队目录里和他相关的两三个方向，请他挑一个；挑好后读那个目录的概览和一两份资料，讲清楚这里有什么、已经定了什么、对他手头的工作有什么用（T2、T3）。团队共享技能里有相关的，也点出来。 |
| 保存或复用一份资料 | 按他点名的文件添加后读回，或者读已有的资料回答他一个真实的问题；告诉他以后怎么找回，以及存在团队目录还是个人空间。 |
| 从现在开始，或者暂时不体验 | 一句以后会怎么积累，请他直接开始一件真实的工作，或者稍后再用。 |

给出总结和方向后，等他选，不要直接动手推进任务。

**收尾**，最多三行：

- 已经在起作用的，以及还在后台进行的（例如记忆整理、后台导入）。还没确认的状态在这里统一说一次。Codex 上提一句：升级插件后如果自动召回没生效，到 Hooks 面板重新确认信任；桌面端可能不会提示。
- 在这个宿主上哪里能看到 OpenViking 的作用。
- 以后可以说的话，挑一两条：「看看团队最近共享了什么」「把 <项目> 的进展同步到团队」「把 <技能> 共享给团队」「把 <项目> 的会话导入 OpenViking」「保存这份文档，之后按它继续」「换一个 OpenViking 账号」。装进了其他 Agent 时提一句：在那边接着这项工作，背景还在（V3）。

## 附录 A：各宿主说明

| 宿主 | `--harness` | 信任 hooks | 重启 | 重启后 | 在哪里能看到 | 历史导入 | 用户级规则文件 |
|---|---|---|---|---|---|---|---|
| Claude Code | `claude` | 不需要 | 退出后重新运行 `claude`；不要用 `/reload-plugins` | 在同一个目录运行 `claude --continue`（或 `claude --resume` 选这段对话）回到这段对话，说「已重启」；回不来时开新会话，发续接消息 | 用到 OpenViking 的回答下方有来源卡片（Claude Code 2.1.286 及以上）；`/openviking-memory:ov` 查看状态 | 支持 | `~/.claude/CLAUDE.md` |
| Codex | `codex` | 桌面版：设置 → Hooks（或输入框下方的 hooks 图标），在 OpenViking 那一项（OpenViking Context，旧版本叫 OpenViking Memory）点 **Trust all**，立即生效、不用重启；CLI：重启时出现「Hooks need review」就选 **Trust all and continue**，或者在会话里输入 `/hooks`。信任记录在 `~/.codex/config.toml` 的 `[hooks.state]`，只读不改 | CLI：退出后重新运行 `codex`；桌面版：退出后重新打开 | 回到这段对话说「已重启」：CLI 运行 `codex resume --last`（或 `codex resume` 选这段）；桌面版在侧边栏打开这段对话。回不来时开新会话，发续接消息 | 回答后有一行 OV-Usage，例如 `OpenViking · 3 sources · 1 past event · 2 team docs · 1 read` | 支持 | `~/.codex/AGENTS.md`；同目录有 `AGENTS.override.md` 时 Codex 读的是它 |
| TraeCode CLI 2.0 | `trae-cli` | 会话里输入 `/hooks`，信任 OpenViking 的全部 hooks；重启后仍出现「Hooks need review」时选 **Trust all and continue** | 退出，重新运行 `trae-cli`（或 `traecli`） | 回到这段对话说「已重启」；回不来时开新会话，发续接消息 | 回答后有一行 OV-Usage，与 Codex 相同 | 转成 JSONL；会话在 `~/.trae/cli/sessions/`，和 Codex 相同的 rollout 格式 | 未确认 |
| Cursor | `cursor` | 不需要 | 完全退出 Cursor 后重新打开 | 在聊天历史里打开这段对话说「已重启」；回不来时点 **+** 开新会话，发续接消息 | 设置 → Hooks 里的 OpenViking hook；设置 → Tools & MCPs 里 `openviking` 显示已连接 | 转成 JSONL；会话位置未确认 | Cursor 设置里的 User Rules，请用户粘贴 |
| TRAE / TRAE CN | `trae` / `trae-cn` | 不需要 | 完全退出应用后重新打开 | 回到这段对话说「已重启」；回不来时开新会话，发续接消息 | MCP 设置里 `openviking` 显示已连接 | 转成 JSONL；会话位置未确认 | 应用设置里的个人规则，请用户粘贴 |
| ZCode | `zcode` | 不需要 | 重启 ZCode | 回到这段对话说「已重启」；回不来时开新会话，发续接消息 | 无文档说明 | 转成 JSONL；会话位置未确认 | 应用设置里的个人规则，请用户粘贴 |
| Kimi Code | `kimicode` | 不需要 | 退出 Kimi Code；不要用 `/reload` | 回到这段对话说「已重启」；回不来时开新会话，发续接消息 | 无文档说明 | 转成 JSONL；会话在 `~/.kimi-code/sessions/`（设置了 `$KIMI_CODE_HOME` 时在该目录下） | `~/.kimi-code/AGENTS.md`（同上） |
| CodeBuddy Code | `codebuddy` | 不需要 | 在这段对话里输入 `/reload-plugins`，或者退出后重新运行 `codebuddy` | 在这段对话里说「已重启」（退出过的，在同一个目录运行 `codebuddy -c` 回到这段对话）；回不来时开新会话，发续接消息 | `codebuddy plugin list` 里 `openviking-memory@openviking` 已启用；会话里 `openviking` MCP 服务已连接 | 转成 JSONL；会话在 `~/.codebuddy/projects/*/*.jsonl` | 未确认 |
| Qoder CLI | `qoder` | 不需要 | 退出后重新运行 `qodercli`（CN 版是 `qoderclicn`） | 在同一个目录运行 `qodercli -c` 回到这段对话，说「已重启」；回不来时开新会话，发续接消息 | `qodercli plugins list` 里 `openviking-memory@openviking` 已启用；会话里 `openviking` MCP 服务已连接 | 转成 JSONL；会话在 `~/.qoder/projects/*/*.jsonl`（CN 版在 `~/.qoder-cn`） | 未确认 |
| Antigravity | `antigravity` | 不需要 | 桌面版：退出后重新打开；CLI：退出后重新运行 `agy` | 开新对话，发续接消息 | 无文档说明 | 转成 JSONL；会话位置未确认 | 未确认 |
| GitHub Copilot | `copilot` | 不需要 | 用 `/exit` 退出后重新运行 `copilot` | 运行 `copilot --continue` 回到这段对话，说「已重启」；回不来时开新会话，发续接消息 | 会话里有 `openviking-*` 工具 | 转成 JSONL；会话在 `~/.copilot/session-state/*/events.jsonl`（设置了 `$COPILOT_HOME` 时在该目录下） | 未确认 |
| MiniMax Code | `mcode` | 不需要 | 退出后重新运行 `mcode` | 运行 `mcode --continue` 回到这段对话，说「已重启」；回不来时开新会话，发续接消息 | 会话里 `openviking` MCP 服务已连接 | 转成 JSONL；会话位置未确认 | 未确认 |
| OpenCode | `opencode` | 不需要 | 重启 OpenCode | 回到这段对话说「已重启」；回不来时开新会话，发续接消息 | 无文档说明 | 转成 JSONL；会话在 SQLite 库 `~/.local/share/opencode/opencode.db` | `~/.config/opencode/AGENTS.md` |
| pi | `pi` | 不需要 | 重启 pi | 回到这段对话说「已重启」；回不来时开新会话，发续接消息 | 底栏显示 `OV · ↩…`，且没有 `tools ✗`；`/viking` 查看状态 | 转成 JSONL；会话在 `~/.pi/agent/sessions/*/*.jsonl` | `~/.pi/agent/AGENTS.md` |
| DeepSeek Harness | `dsh` | 不需要 | 用安装器输出中 `DeepSeek Harness profile：` 那一行的 profile 新开会话：`dsh --profile <profile>` | 在这个新会话里发续接消息 | 会话顶部显示「上下文注入 · openviking-memory」 | 转成 JSONL；会话在 `~/.dsh/sessions/` | 未确认 |

- **为什么重启后回到这段对话。** 前面的约定、范围和导入结果都在这段对话里，回来说一句「已重启」就能接着做，不用复制长消息。插件生效后会把这段对话补存进他的空间，包括安装命令里的 API key：插件默认不过滤密钥，key 可能原样留在会话归档和提取出的记忆里。3c 请他重启时顺带一句：这段安装对话会存进他自己的空间，介意的话可以在控制台换一个新 key。
- **Codex 的审批。** Codex 运行需要联网的命令前会请求批准，包括 `ov ls`、`ov find`、`ov read`、`ov add-resource`、`ov write`、导入脚本和启动后台导入的那条命令。运行带 key 的安装命令时选 **Yes, proceed**，不要选「以后以这个前缀开头的命令不再询问」，那条规则会把 key 存下来。OpenViking 的 `search` 工具第一次运行时选 **Always allow**。Hooks 信任和命令批准是两件事。
- **选项工具。**
  - Claude Code：`AskUserQuestion`。
  - Codex：不用选项工具。`request_user_input_async` 发出的卡片在这一轮结束时就会关闭，用户来不及选；`request_user_input` 只能在 Plan 模式用。两处决定都用文字问。
  - 其他宿主：有同类工具就用，但只用会等用户回答的工具；只发出问题、不等回答的工具不用，改成文字问。
- **无文档说明。** 在这些宿主上，用户可以直接问你收到了哪些 OpenViking 上下文，也可以运行故障排查里的诊断。

各宿主的详细说明：https://docs.openviking.net/zh/agent-integrations/01-overview
