/* All reader-facing copy for this post lives here, so the text can be swapped
 * without touching layout code.
 *
 * Source text: artifacts final.md (condensed around the figures).
 * BODY[lang] is a list of blocks rendered in order by index.jsx:
 *   { lead: '...' }                 opening paragraph
 *   { h2: '...', id: '...' }        section heading (id = stable anchor)
 *   { p: '...' }                    paragraph
 *   { ul: ['...', ...] }            bullet list
 *   { widget: 'arch' | 'runtime' | 'matrix' | 'lossy' | 'email' | 'inbox' | 'router' | 'handoff' | 'closing' }   interactive figure
 * Inline markup inside strings: **bold**, `code`, [text](href). Nothing else.
 *
 * The other exports hold the copy for each figure.
 */

export const SUPERAGENT_URL = 'https://github.com/volcengine/OpenViking/tree/feat/vika/superagent';

export const META = {
  title: {
    zh: '存上下文和发消息是两回事：OpenViking 与 SuperAgent 的分工',
    en: 'Storing Context and Talking Are Different Jobs: How OpenViking and SuperAgent Split the Work',
  },
  description: {
    zh: '一个能干活的 Agent 系统可以拆成四块：Agent、信息渠道、上下文存储和运行环境。OpenViking 负责持久、准实时、精确地存上下文；SuperAgent 负责即时、实时、有损地接渠道与对外沟通。这篇讲清楚为什么两件事不能揉在一起，以及它们怎么配合。',
    en: 'A working agent system breaks into four parts: the agent, its channels, a context store, and a runtime. OpenViking handles persistent, near-real-time, exact context; SuperAgent handles ephemeral, real-time, lossy communication. Here is why we built them separately and how they work together.',
  },
};

export const BODY = {
  zh: [
    { lead: '常有人问：OpenViking 已经能接飞书和邮件了，为什么还要单做一个 SuperAgent？反过来，SuperAgent 自己就连着飞书，为什么不顺手把消息存下来当记忆用？' },
    { p: '因为这是两件完全不同的事。OpenViking 是上下文存储，管“持久、精确”；SuperAgent 是 Agent 的 IM，管“实时、对外说话”。硬揉进一个系统，两边都做不好。' },

    { h2: '一个 Agent 系统的四块拼图', id: 'four-parts' },
    { p: '能干活的 Agent 系统大致拆成四块：Agent、信息渠道、上下文存储、运行环境。OpenViking 是第三块，SuperAgent 把第一块和第二块接起来，第四块由用户自己选。' },
    { widget: 'arch' },

    { h2: 'OpenViking 和 SuperAgent，各管一头', id: 'compare' },
    { p: 'OpenViking 给不同的 Agent 当持久上下文，换 Harness、换模型都还在。SuperAgent 是事件收集器，只处理“当下”的判断：要不要回、回给谁、现在发还合不合适。' },
    { widget: 'matrix' },
    { p: '比如 Agent 刚写好回复，同一会话又进来新消息，SuperAgent 的 freshness 检查会拦住这次发送，让 Agent 看完再判断。群里已经有人答过了，它就不会再重复一遍。' },

    { h2: '为什么“有损”不是缺陷', id: 'lossy' },
    { p: '沟通本来就是有损的：对方上下文窗口有限，token 和阅读时间都是成本，甩一万字过去不如说清三句话。关键是原文有地方放。' },
    { widget: 'lossy' },
    { p: '有损只发生在“说”的时候，不发生在“存”的时候。' },

    { h2: '同一个渠道，两条路进', id: 'two-ways-in' },
    { p: '原文进 OpenViking 存档，摘要进 SuperAgent，由 Agent 决定要不要打扰用户。邮件现在已经这么跑了：' },
    { widget: 'email' },
    { p: 'IM 还没走到这一步。现在每条 IM 消息都直接进 Agent 上下文；我们想要的是 Agent 自己打理的收件箱。inbox 调度已经能先提示“哪些会话有未读”，完整形态还是开放问题，比如要不要在 OpenViking 里单设一个“未读”session。' },
    { widget: 'inbox' },

    { h2: '内部渠道越简单越好', id: 'internal-channel' },
    { p: '最简单的 Agent IM，就是电脑上写个 txt 文件，每个 Agent 都去读写它；往上是各类 Agent 协作工具（比如 Agent Teams、Herdr、Orca、Multica）；最完整的，则是飞书、Slack 这类真正有人参与的 IM。SuperAgent 自己管的内部渠道刻意靠近前者，只负责 router 和 worker 之间的派活。' },
    { widget: 'router' },

    { h2: '运行环境交还给用户', id: 'runtime' },
    { p: 'SuperAgent 跑在哪、能碰什么，都由用户在外部定。各自带着自己的 OpenViking，不同环境里的 Agent 也能接入同一批渠道协作，不用挤在同一台机器上。' },
    { widget: 'runtime' },

    { h2: '两个例子：什么时候走 OpenViking，什么时候走渠道', id: 'example' },
    { p: '放到真实干活的场景里，这两条路的分工非常清楚：' },
    { ul: [
      '**只留结果、以后随时查，走 OpenViking**：本地的 Codex 跑完一次数据迁移，把完整报告和日志写进 OpenViking。第二天你在飞书里问 SuperAgent（或者换到另一台机器的 Claude Code）“昨天那三张表有没有报错”，它直接读 OpenViking 里的原文，一字不差。中间谁也不用给谁发消息。',
      '**要立刻喊人、马上接力，走信息渠道**：如果 Codex 跑完后需要 SuperAgent 马上同步给相关人，也不用在他俩之间专门开发一套接口。Codex 直接调用飞书命令行工具 `lark-cli`（或者你用的任何 IM CLI/Webhook），往大家都在的飞书群里发一句“迁移跑完了，日志在 OpenViking 里，请同步一下”。一直在听群的 SuperAgent 收到后，按需去 OpenViking 翻细节，再压缩成一两句话告诉主人。',
    ] },
    { widget: 'handoff' },
    { p: '两个 Agent 谁也不用懂对方的内部接口，谁也不用给对方留后门。持久、精确的留给 OpenViking，实时、要立刻触达的走渠道，两边都是现成的。' },

    { h2: '知道什么，和此刻说什么', id: 'summary' },
    { widget: 'closing' },
    { p: `SuperAgent 目前处于预览阶段，代码和文档在 OpenViking 仓库的 [feat/vika 分支](${SUPERAGENT_URL})。` },
  ],

  en: [
    { lead: 'People ask us this all the time: OpenViking can already ingest Feishu and email, so why build SuperAgent too? And the flip side: SuperAgent is already wired into Feishu, so why not just save those messages and call it memory?' },
    { p: 'Because they are two different jobs. OpenViking is a context store built to be persistent and exact. SuperAgent is an IM layer for agents built to be real-time and outward-facing. Cram them into one system and both suffer.' },

    { h2: 'The four parts of an agent system', id: 'four-parts' },
    { p: 'A working agent system breaks into four pieces: the agent, its channels, a context store and a runtime. OpenViking is the third. SuperAgent bridges the first and the second. The fourth is up to the user.' },
    { widget: 'arch' },

    { h2: 'Two jobs, side by side', id: 'compare' },
    { p: 'OpenViking gives different agents a durable context layer that survives a switch of harness or model. SuperAgent is an event collector whose decisions belong to the present: reply or not, to whom, and is it still worth sending now.' },
    { widget: 'matrix' },
    { p: 'If a new message lands in the thread while an agent is about to reply, SuperAgent\'s freshness check blocks the send and makes the agent read and decide again. If someone already answered, the agent stays quiet.' },

    { h2: 'Why lossy is a feature, not a bug', id: 'lossy' },
    { p: 'All communication is lossy. The other side has a finite context window, and reading time and tokens cost real money; three clear sentences beat ten thousand words. What makes compression safe is a reliable home for the exact record.' },
    { widget: 'lossy' },
    { p: 'The loss happens when something is said, never when it is stored.' },

    { h2: 'One channel, two paths in', id: 'two-ways-in' },
    { p: 'Raw content goes into OpenViking; a compact summary goes to SuperAgent so the agent can decide whether to interrupt the user. Email already works this way:' },
    { widget: 'email' },
    { p: 'IM is not there yet. Today every IM message goes straight into the agent\'s context. We want an agent-managed inbox instead. The inbox scheduler already flags which chats have unread input; the full design is still open, for instance whether to keep a dedicated "unread" session in OpenViking.' },
    { widget: 'inbox' },

    { h2: 'Keep the internal channel simple', id: 'internal-channel' },
    { p: 'The simplest agent IM is a plain `.txt` file every agent on one machine reads and writes; in the middle sit agent coordination tools like Agent Teams, Herdr, Orca, or Multica; the most complete are full IM platforms like Feishu and Slack where humans also live. SuperAgent\'s internal channel sits close to the `.txt` file and only does router-to-worker dispatch.' },
    { widget: 'router' },

    { h2: 'The user owns the runtime', id: 'runtime' },
    { p: 'Where SuperAgent runs and what it can touch are both set by the user, outside SuperAgent. Each agent brings its own OpenViking, so agents in different runtimes join the same channels without sharing a machine.' },
    { widget: 'runtime' },

    { h2: 'Two examples: when to use OpenViking vs. a channel', id: 'example' },
    { p: 'In real work, the split between the two paths is straightforward:' },
    { ul: [
      '**Store the result for later lookup — use OpenViking**: A local Codex session finishes a data migration and writes the full report and logs to OpenViking. The next day, you ask SuperAgent in Feishu (or Claude Code on another machine) whether those three tables had any errors. It reads the exact record from OpenViking without anyone messaging anyone.',
      '**Trigger someone right now — use a channel**: If Codex needs SuperAgent to notify the team immediately, you still do not build a custom bridge between them. Codex simply calls `lark-cli` (Feishu\'s CLI, or any IM CLI/webhook you use) to post one line in the shared Feishu group ("Migration finished, logs are in OpenViking, please notify the team"). SuperAgent is already watching that group, checks OpenViking for details if needed, and sends a concise update to the owner.',
    ] },
    { widget: 'handoff' },
    { p: 'Neither agent needs to know the other\'s internal API or open a custom endpoint. Durable, exact state goes through OpenViking; real-time handoffs go through a channel. Both already exist.' },

    { h2: 'What you know, and what to say now', id: 'summary' },
    { widget: 'closing' },
    { p: `SuperAgent is currently in preview. Code and docs live on the [feat/vika branch](${SUPERAGENT_URL}) of the OpenViking repository.` },
  ],
};

/* ------------------------------------------------------------------ matrix */

export const MATRIX = {
  zh: {
    caption: '同一批渠道，两种完全不同的要求。',
    cols: ['', 'OpenViking', 'SuperAgent'],
    rows: [
      ['定位', '上下文存储', 'Agent 的 IM · 事件收集器'],
      ['特性', ['持久', '准实时', '精确'], ['即时', '实时', '有损']],
      ['进来什么', '渠道原文：每条消息带发送者写进 session；邮件正文和附件全文', '摘要和事件：谁说了什么、哪些会话有未读'],
      ['谁来读', '同一个 Agent，跨会话、跨 Harness、跨模型', '此刻的 Agent，决定要不要说、说给谁'],
      ['留多久', '长期，再整理成人物、事件', '用完即弃'],
      ['底线', '半年后问报价，答案是原文里的数字', '群里已经有人答了，就不再重复'],
    ],
  },
  en: {
    caption: 'Same channels, two very different requirements.',
    cols: ['', 'OpenViking', 'SuperAgent'],
    rows: [
      ['Role', 'Context store', 'Agent IM · event collector'],
      ['Properties', ['persistent', 'near-real-time', 'exact'], ['ephemeral', 'real-time', 'lossy']],
      ['What goes in', 'Raw channel data: every message with its sender into a session; full email body and attachments', 'Summaries and events: who said what, which chats have unread input'],
      ['Who reads it', 'The same agent, across sessions, harnesses and models', 'The agent right now, deciding whether to speak and to whom'],
      ['Kept for', 'The long term, distilled into people and events', 'One use, then dropped'],
      ['The bar', 'Asked about a quote six months later, it returns the exact number', 'If someone already answered, it stays quiet'],
    ],
  },
};

/* ------------------------------------------------------------------ lossy */

export const LOSSY = {
  zh: {
    left: 'Agent A', right: 'Agent B',
    ovLabel: '自己的 OpenViking · 原文一字不差',
    message: '迁移完成，三张表无报错。日志在 OpenViking。',
    messageLabel: '发出去的 · 压缩过的三句话',
    ask: '要细节？追问，或读被授权的原文',
    caption: '精确的记录留在各自的 OpenViking 里；Agent 之间传的是压缩后的内容。',
  },
  en: {
    left: 'Agent A', right: 'Agent B',
    ovLabel: 'Its own OpenViking · verbatim source',
    message: 'Migration done, three tables, no errors. Logs are in OpenViking.',
    messageLabel: 'What gets sent · three compressed lines',
    ask: 'Need detail? Ask, or read the permitted source',
    caption: 'The exact record stays in each agent\'s OpenViking; what crosses between agents is compressed.',
  },
};

/* ------------------------------------------------------------------ email flow */

export const EMAIL = {
  zh: {
    prev: '上一步', next: '下一步', replay: '重播',
    steps: [
      { tag: '1 · 到达', title: '一封邮件进来', body: '报价单.pdf，正文 3,200 字。', node: 'mail' },
      { tag: '2 · 存原文', title: '整封信先进 OpenViking', body: '正文和附件全文存到 `viking://~/resources/emails/`。', node: 'ov' },
      { tag: '3 · 摘要', title: 'SuperAgent 只给 Agent 摘要', body: '发件人、存储路径、附件列表、正文前 500 字。', node: 'sa' },
      { tag: '4 · 判断', title: 'Agent 决定要不要提醒主人', body: '值得打扰，就在主 IM 里提一句；不值得，就安静归档。', node: 'agent' },
      { tag: '5 · 细看', title: '需要时再读全文', body: '调用 `read_email` 从 OpenViking 取回原文。', node: 'read' },
    ],
    nodes: { mail: '邮件', ov: 'OpenViking', sa: 'SuperAgent', agent: 'Agent', read: 'read_email' },
  },
  en: {
    prev: 'Back', next: 'Next', replay: 'Replay',
    steps: [
      { tag: '1 · Arrives', title: 'An email comes in', body: 'quote.pdf attached, a 3,200-word body.', node: 'mail' },
      { tag: '2 · Store raw', title: 'The whole email goes to OpenViking first', body: 'Full body and attachments saved under `viking://~/resources/emails/`.', node: 'ov' },
      { tag: '3 · Summary', title: 'SuperAgent hands the agent a summary', body: 'Addresses, storage path, attachment list, first 500 characters.', node: 'sa' },
      { tag: '4 · Decide', title: 'The agent decides whether to ping the owner', body: 'Worth it: one line on the primary IM. Not worth it: archive quietly.', node: 'agent' },
      { tag: '5 · Dig in', title: 'Full text only when needed', body: 'It calls `read_email` to pull the original from OpenViking.', node: 'read' },
    ],
    nodes: { mail: 'Email', ov: 'OpenViking', sa: 'SuperAgent', agent: 'Agent', read: 'read_email' },
  },
};

/* ------------------------------------------------------------------ router */

export const ROUTER = {
  zh: {
    people: '人', router: 'router', workers: ['worker', 'worker', 'worker（临时）'],
    pipe: '内部渠道 · 轻量类 IM',
    notes: ['router 看消息、回消息、拆任务', '重活交给 worker，做完交回', '只有 router 对人说话'],
    escapeTitle: '太复杂了？',
    escape: '要多人围观、历史检索、跨组织，就换外部渠道：飞书、Orca。不在内部重造聊天软件。',
  },
  en: {
    people: 'People', router: 'router', workers: ['worker', 'worker', 'worker (ephemeral)'],
    pipe: 'Internal channel · lightweight IM-like pipe',
    notes: ['Router reads, replies, splits tasks', 'Workers do heavy jobs and report back', 'Only the router talks to people'],
    escapeTitle: 'Too complex?',
    escape: 'Need multi-person visibility, searchable history or cross-org reach? Move to an external channel like Feishu or Orca instead of rebuilding a chat app inside.',
  },
};

/* ------------------------------------------------------------------ closing */

export const CLOSING = {
  zh: [
    { q: '我知道什么？', who: 'OpenViking · 上下文存储', props: ['持久', '精确'] },
    { q: '此刻该说什么？', who: 'SuperAgent · Agent IM', props: ['实时', '有损'] },
  ],
  en: [
    { q: 'What do I know?', who: 'OpenViking · context store', props: ['persistent', 'exact'] },
    { q: 'What should I say right now?', who: 'SuperAgent · agent IM', props: ['real-time', 'lossy'] },
  ],
};
/* ------------------------------------------------------------------ figure 1 */

export const ARCH = {
  zh: {
    hint: '点选图中的任意部分，看它负责什么。',
    overview: '四块各司其职：渠道的原文准实时进每个 Agent 自己的 OpenViking（虚线），摘要经 SuperAgent 实时送到 Agent（实线）。点选任一部分看细节。',
    caption: '精确的上下文留在每个 Agent 自己身边；Agent 之间传递的是压缩过的内容。',
    legendRaw: '原始内容 · 准实时',
    legendSummary: '摘要 · 实时',
    sa: 'SuperAgent',
    ov: 'OV',
    ovShared: '共享 OV',
    ovOwn: '独立 OV',
    ovUsers: ['user A', 'user B'],
    channelsTitle: '信息渠道',
    channels: ['飞书', 'Slack', '邮件', 'Orca', '内部渠道'],
    runtimes: [
      { place: '笔记本', agent: 'Codex' },
      { place: '云上虚拟机', agent: 'Claude Code' },
      { place: '容器', agent: 'Pi' },
    ],
    parts: {
      agent: { label: 'Agent', title: 'Agent 本身', role: 'Harness 加模型，真正做判断和干活的那一方。', props: [] },
      channels: { label: '信息渠道', title: '信息渠道', role: '飞书、Slack、邮件、Orca，以及 Agent 之间的内部渠道。同一个渠道同时接给 OpenViking 和 SuperAgent。', props: [] },
      ov: { label: '上下文存储', title: 'OpenViking · 上下文存储', role: '可以是团队共享的一个 OpenViking（按不同 `user` 隔离并共享 `resources`），也可以是某个 Agent 自己的独立 OpenViking。渠道原文原样写进来，换 Harness、换模型都还在 OpenViking 里保存着。', props: ['持久', '准实时', '精确'] },
      runtime: { label: '运行环境', title: '运行环境', role: 'Agent 执行命令、读写文件的机器。由用户选，权限由用户在外部定义。', props: [] },
      sa: { label: 'SuperAgent', title: 'SuperAgent · Agent 的 IM', role: '把 Agent 接到渠道上的事件收集器。决定现在要不要说、说给谁，用完即弃。', props: ['即时', '实时', '有损'] },
    },
  },
  en: {
    hint: 'Tap any part of the diagram to see what it does.',
    overview: 'Each part has one job: raw channel content flows into each agent\'s own OpenViking in near real time (dashed); summaries reach the agent through SuperAgent in real time (solid). Tap a part for details.',
    caption: 'Precise context stays with each agent; what crosses between agents is compressed.',
    legendRaw: 'raw · near-real-time',
    legendSummary: 'summary · real-time',
    sa: 'SuperAgent',
    ov: 'OV',
    ovShared: 'Shared OV',
    ovOwn: 'Own OV',
    ovUsers: ['user A', 'user B'],
    channelsTitle: 'Channels',
    channels: ['Feishu/Lark', 'Slack', 'Email', 'Orca', 'Internal'],
    runtimes: [
      { place: 'Laptop', agent: 'Codex' },
      { place: 'Cloud VM', agent: 'Claude Code' },
      { place: 'Container', agent: 'Pi' },
    ],
    parts: {
      agent: { label: 'Agent', title: 'The agent', role: 'A harness plus a model: the part that actually judges and does the work.', props: [] },
      channels: { label: 'Channels', title: 'Information channels', role: 'Feishu/Lark, Slack, email, Orca, and the internal channel agents use among themselves. Each channel feeds both OpenViking and SuperAgent.', props: [] },
      ov: { label: 'Context store', title: 'OpenViking · context store', role: 'Can be a shared OpenViking instance (isolated by `user` while sharing `resources`), or a standalone OpenViking for one agent. Raw channel content lands here verbatim and survives a change of harness or model.', props: ['persistent', 'near-real-time', 'exact'] },
      runtime: { label: 'Runtime', title: 'Runtime environment', role: 'The machine where the agent runs commands and touches files. The user picks it and defines its permissions from outside.', props: [] },
      sa: { label: 'SuperAgent', title: 'SuperAgent · an IM for agents', role: 'The event collector that connects agents to channels. It decides what to say now and to whom, then lets the decision go.', props: ['ephemeral', 'real-time', 'lossy'] },
    },
  },
};

/* ------------------------------------------------------------------ figure 2 */

export const INBOX = {
  zh: {
    badge: '方向，尚未实现',
    modes: { all: '今天：每条 IM 都进上下文', inbox: '方向：Agent 管理的收件箱' },
    incomingTitle: '渠道里进来的消息',
    contextTitle: 'Agent 上下文里看到的',
    archived: '原文全部存进 OpenViking',
    messages: [
      { chat: '项目群', from: '小林', text: '午饭有人一起吗' },
      { chat: '项目群', from: '小周', text: '发布延期到周五' },
      { chat: '私聊', from: 'Alice', text: '报价单那版能发我吗？客户在等' },
      { chat: '项目群', from: '小林', text: '[表情]' },
      { chat: '告警群', from: 'monitor', text: 'CPU 85%（已恢复）' },
      { chat: '私聊', from: 'Bob', text: '周会挪到明天下午' },
    ],
    summary: {
      title: '收件箱摘要',
      unread: '3 个会话有未读，共 6 条',
      waitingTitle: '在等你回复',
      waiting: ['Alice：要报价单，客户在等（12 分钟）'],
      fyiTitle: '可以晚点看',
      fyi: ['发布延期到周五', '周会挪到明天下午'],
    },
    caption: '两种模式用的是同一批消息。“Agent 管理的收件箱”是我们想要的方向，具体形态还没定；邮件已经按这种方式工作。',
  },
  en: {
    badge: 'Direction, not shipped',
    modes: { all: 'Today: every IM message in context', inbox: 'Direction: agent-managed inbox' },
    incomingTitle: 'Arriving on channels',
    contextTitle: 'What the agent sees in context',
    archived: 'Raw text all stored in OpenViking',
    messages: [
      { chat: 'Project group', from: 'Lin', text: 'anyone up for lunch' },
      { chat: 'Project group', from: 'Zhou', text: 'release slips to Friday' },
      { chat: 'DM', from: 'Alice', text: 'can you send me the quote? client is waiting' },
      { chat: 'Project group', from: 'Lin', text: '[sticker]' },
      { chat: 'Alerts', from: 'monitor', text: 'CPU 85% (recovered)' },
      { chat: 'DM', from: 'Bob', text: 'weekly sync moved to tomorrow pm' },
    ],
    summary: {
      title: 'Inbox summary',
      unread: '3 chats with unread input, 6 messages',
      waitingTitle: 'Waiting on you',
      waiting: ['Alice: wants the quote, client waiting (12 min)'],
      fyiTitle: 'Can wait',
      fyi: ['Release slips to Friday', 'Weekly sync moved to tomorrow pm'],
    },
    caption: 'Both modes use the same messages. The agent-managed inbox is the direction we want; its exact shape is not settled. Email already works this way.',
  },
};

/* ------------------------------------------------------------------ figure 3
 * Rendered with the <Chat> component from the group-bot post; see the header
 * of ../openviking-superagent-group-bot/chats.js for the data shape.
 */

export const HANDOFF = {
  zh: {
    title: '主人的 Agent 群',
    meta: '飞书 · 示意',
    maxHeight: 'none',
    caption: '示意对话。Codex 把完整日志写进 OpenViking，再往群里喊一句；一直在听群的 SuperAgent 收到后按需翻细节，压缩成一句话同步给主人。',
    people: {
      Codex: { bot: true, avatar: 'C', color: 3 },
      SuperAgent: { bot: true, avatar: 'S', color: 1 },
      '主人': { self: true },
    },
    messages: [
      { time: '16:02' },
      { note: 'Codex 跑完任务，通过 lark-cli 往群里发一条消息' },
      { from: 'Codex', text: '迁移脚本跑完了，PR 已合并。完整日志写在 OpenViking：`viking://~/resources/runs/migration-1202/`\n@SuperAgent 帮我同步给相关人一声。' },
      { from: 'SuperAgent', text: '收到，我去 OpenViking 看了一眼结果：三张表都迁完了，没有报错。' },
      { from: 'SuperAgent', text: '@主人 迁移已完成，PR 也合了，不用你处理。项目群里我顺手同步一句。' },
      { from: '主人', text: '好' },
    ],
  },
  en: {
    title: "Owner's agent group",
    meta: 'Feishu · schematic',
    maxHeight: 'none',
    caption: 'A schematic conversation. Codex writes full logs to OpenViking and posts one line in the group; SuperAgent already listens there, checks the details, and summarizes for the owner.',
    people: {
      Codex: { bot: true, avatar: 'C', color: 3 },
      SuperAgent: { bot: true, avatar: 'S', color: 1 },
      Owner: { self: true },
    },
    messages: [
      { time: '16:02' },
      { note: 'Codex finishes the job and posts via lark-cli' },
      { from: 'Codex', text: 'Migration script finished and the PR is merged. Full logs are in OpenViking: `viking://~/resources/runs/migration-1202/`\n@SuperAgent please let the people involved know.' },
      { from: 'SuperAgent', text: 'Got it. I checked the results in OpenViking: three tables migrated, no errors.' },
      { from: 'SuperAgent', text: '@Owner the migration is done and the PR is merged; nothing needs you. I will post a line in the project group too.' },
      { from: 'Owner', text: 'ok' },
    ],
  },
};

/* ------------------------------------------------------------------ runtime */

export const RUNTIME = {
  zh: {
    boxes: [
      { place: '笔记本', agent: 'Codex' },
      { place: '云上虚拟机', agent: 'Claude Code' },
      { place: '容器', agent: 'Pi' },
    ],
    own: '自己的 OpenViking',
    boundary: '权限边界由用户在外部划定',
    limits: ['飞书应用的权限范围', 'Agent 的工作目录'],
    shared: '通过 SuperAgent 接入同一批渠道',
  },
  en: {
    boxes: [
      { place: 'Laptop', agent: 'Codex' },
      { place: 'Cloud VM', agent: 'Claude Code' },
      { place: 'Container', agent: 'Pi' },
    ],
    own: 'its own OpenViking',
    boundary: 'Boundary set by the user, outside SuperAgent',
    limits: ['Feishu app scopes', 'Agent workspace directory'],
    shared: 'Same channels, joined through SuperAgent',
  },
};
