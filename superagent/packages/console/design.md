# SuperAgent 管理台视觉规范

控制台字体栈为 Inter、-apple-system、BlinkMacSystemFont、Segoe UI、Noto Sans SC、PingFang SC、Microsoft YaHei，最后回退 system-ui。记忆页是典型阅读路径：先看页名和连接状态，再读卡片里的标签和值，最后筛选记录并打开详情。概览、会话、任务、渠道、日志和设置复用同一层级。

## 文字

| 场景 | 字号 / 行高 | 字重 | 颜色与用法 |
| --- | --- | --- | --- |
| 页面标题 | 28 / 36 px（`--type-page`） | 700 | text，每页一个 h1 |
| 大号数据 | 概览状态 28 px（`--type-hero`）、统计值 26 px（`--type-stat`）、仪表 36 px（`--type-gauge`） | 700 | text，仅用于概览中的关键数值 |
| 卡片标题、抽屉栏标题 | 17 / 24 px（`--type-section`） | 600 | text，标题旁的操作使用链接样式 |
| 详情标题 | 22 / 30 px | 700 | text，长名称允许换行 |
| 正文、字段值、表格数据 | 14 / 22 px | 400 | text，强调名称用 600 |
| 页面描述、字段标签、表头 | 13 / 20 px | 400–500 | muted，表头 500 字重，与同一行的字段值区分 |
| 时间、计数、帮助文字 | 12 / 18 px | 400 | faint 或 muted。数字用等宽数字，URI、日志用等宽字体 |
| 可操作文本 | 继承所在行字号 | 500 | blue，悬停加下划线，键盘焦点有可见轮廓 |

## 主题与层次

侧栏“外观”使用统一自定义下拉组件 `.ui-select`（向上展开 `.select-up`）提供跟随系统、浅色、深色。默认跟随系统，手动选择保存在当前浏览器。CSS 的 `light-dark()` 颜色对按浅、深顺序定义在 `console.css` 的 `:root`。所有表单控件与下拉菜单使用自定义组件样式，不混用浏览器原始控件样式。

| 语义 | 浅色 | 深色 |
| --- | --- | --- |
| 页面 bg | #f5f7fa | #11141a |
| 卡片、抽屉 panel | #ffffff | #181c24 |
| 次级表面 panel-2 | #f0f3f8 | #202632 |
| 悬停表面 hover | #e6ecf5 | #283040 |
| 分隔线 line | #e2e8f0 | #272f3d |
| 控件边框 line-2 / 悬停 line-strong | #7b8a9e / #64748b | #60718e / #7889a8 |
| 标题与正文 text | #111827 | #f1f5f9 |
| 描述 muted | #4b5563 | #9aa7bc |
| 辅助说明 faint | #6b7280 | #7d8ba1 |
| 操作、焦点 blue / 悬停 blue-hover | #2563eb / #1d4ed8 | #7aa7ff / #96baff |

分隔线使用 `line`，控件静态边界使用 `line-2`，悬停增强使用 `line-strong`，卡片与控件搭配微阴影 `--shadow-sm`，弹层使用 `--shadow-md`，抽屉使用 `--shadow-lg`，输入框与展开触发器使用聚焦环 `--ring`。成功、警告、失败分别取 green、amber、red，状态标签同时提供可读文字。品牌图和二维码保留识别所需的固定底色。普通正文对所在表面的对比度目标为 4.5:1。

## 控件和布局

- 常规按钮和输入框高 36 px，水平内边距 12–13 px，圆角 8 px。紧凑工具栏按钮高 32 px，水平内边距 10 px。图标按钮 32 × 32 px，提供可访问名称。主按钮使用实色 `blue` 背景与反色文字，悬停切换 `blue-hover`。危险按钮悬停呈现 `red-bg` 底色与 `red-border` 边框。禁用态降低不透明度。
- 少量互斥选项直接平铺，整行可选，16 px 圆形标记显示当前值。多选用方形勾选标记（含复选框 `.service-all input`，均禁用原生外观）。选项说明放在名称下面。选中和键盘焦点分别呈现。
- 所有下拉选择（实例选择器、记忆筛选、外观切换、Router 模型/配置下拉）统一使用自定义下拉组件（`.ui-select` / `.instance-picker`）：触发器显示当前值与统一下拉箭头 SVG，展开列表使用 `--shadow-md` 浮层、整行悬停高亮与末尾 `blue` 勾选标记；支持上下键、Home/End、Enter/Space、Tab 与 Escape，禁止使用原生 `<select>`。
- 面板 `.panel` 使用 12 px 圆角、1 px `line` 边框、`--shadow-sm` 微阴影和 16–18 px 内容边距。导航项、实例选择器、列表卡片 `.card`、横幅、选项行使用 `--radius-medium`（9 px）。相邻卡片间隔 16 px，多列摘要卡等高对齐。主内容区自适应剩余视口宽度（设置向导页最大宽度 860 px）。短值靠右，长 URI 换行。表头用次级表面；过滤条件可换行，窄屏只在表格区域横向滚动。
- 查看详情或编辑用右侧抽屉，默认宽 430 px，较多内容用 560 px，时间线用 820 px。宽度受视口限制。遮罩叠加轻微背景模糊（`backdrop-filter: blur(4px)`），标题栏固定，内容可滚动，关闭后焦点回到触发器。
- 独立阻断式确认使用带名称的模态对话框，最大宽度 440 px，内容间距 16 px，底部放取消和具体动作。遮罩使用 scrim，表面使用 panel。保留现有服务操作的行内确认。模态交互应限制焦点范围并支持 Escape。
- 焦点轮廓 2 px，使用 blue。暗色和浅色都要检查正文、次级说明、表头、选中和悬停状态。验收时在同一数据集切换主题，并检查移动端、抽屉及刷新后的主题。

## 状态与语义色

状态统一使用 ok（green）、warn（amber）、bad（red）、info（blue）四档，对应 `--*-bg` 底色、`--*-border` 边框和同色文字。状态只靠颜色区分不够，必须同时给出文字或图标。

| 组件 | 规格 | 用法 |
| --- | --- | --- |
| 状态点 `.dot` | 7 px 圆点，默认 faint | 紧跟状态文字，如连接、渠道在线状态，不单独出现 |
| 标签 `.chip` | 高 22 px，水平内边距 8 px，圆角 6 px，12 px | 状态、类型、计数。默认次级表面加 muted 文字，ok / warn / bad / info 使用语义底色 |
| 追踪标签 `.trace-tag` | 高 20 px，圆角 5 px，12 px | 仅用于追踪时间线中的步骤类型（tool、think、in、out、warn），不用于其他页面 |
| 投递状态 `.state` | 12 px 文字 | sent 为 green，queued 为 blue，uncertain / blocked 为 amber，failed 为 red，silent 为 muted |
| 加载指示 `.spin` | 9 px 描边圆环，0.9 s 旋转，继承文字色 | 行内进行中状态，与文字并列。开启“减少动态效果”时停止旋转 |

## 提示与反馈

- 横幅 `.banner`：位于页头下方，圆角 9 px，12 px 内边距，默认 warn，`.bad` 表示失败。一页同时只保留最重要的一条，文字说明原因和下一步。
- 概览状态条 `.hero`：整页唯一的总体状态。正常为 green 渐变，处理中为 blue，离线为 red。64 px 图标、28 px 标题，操作按钮靠右。
- 说明框 `.note-box`：虚线边框，muted 文字，用于补充说明和空配置提示，不承载操作。
- 空状态 `.empty`：居中，13 px muted 文字，上下内边距 28 px。写明为什么为空以及可以做什么，不使用装饰插图。
- 加载占位 `.skeleton`：与目标卡片同圆角，使用 panel 到 panel-2 的流光。已有数据刷新时保留旧内容，不回退到占位。
- 行内确认 `.service-confirm`：先说明影响，再放“取消”和具体动作，按钮间距 8 px。危险动作使用 `.btn.danger`，文字为 red，悬停边框变为 red-border。

## 导航与信息结构

- 侧栏宽 212 px，粘性定位，背景同页面 bg，底部以分隔线区分并放主题和连接信息。≤ 760 px 时变为顶部横向滚动导航，主题下拉自动改为向下展开。
- 导航项 `.nav a` 高 40 px，圆角 9 px，图标 18 px、描边 1.7 px。悬停显示 panel-2 且文字与图标同步切为 text，当前页使用 blue-bg、blue 文字、500 字重和左侧 3 px 指示条（`.active`），同时设置 `aria-current="page"`。
- 实例选择器 `.instance-picker` 触发器高 40 px，展开列表最大高度 min(320 px, 60vh)，行内显示名称和说明，当前项末尾勾选。支持上下键、Enter 和 Escape。
- 页头 `.page-head`：左侧 h1 加一行 `.sub` 描述，元信息用“·”分隔，右侧 `.head-actions` 放页面级操作，窄屏换行。页头到内容间距 22 px。
- 标签页 `.tabs`：文字 muted，当前项 text 色加 2 px 下划线，计数 `.tab-count` 用 faint 12 px。标签页切换同一数据集的不同视图，不用于跳转页面。
- 面包屑 `.crumb`：muted，悬停加下划线，当前层级为 text 色且不可点击。

## 表单与输入

- 文本输入高 36 px（紧凑搜索 `.mini-search` 32 px，设置向导 `.setup-input` 和实例选择器 40 px，即 `--control-large`），禁用原生外观（`appearance: none`），圆角 8 px，背景统一用 `panel`、边框 `line-2`、微阴影 `--shadow-sm`，悬停边框 `line-strong`，聚焦时边框变 `blue` 并显示 `--ring` 聚焦环。
- 搜索框宽 220–236 px，窄屏撑满一行，提供占位文字和可访问名称，不依赖占位文字作标签。
- 选项行 `.setup-option` 内边距 10 × 12 px，圆角 9 px，选中边框 `blue`、底色 `blue-bg`。单选用圆形标记，多选用方形勾选标记，名称 500 字重，说明 12 px muted。使用 `role` 与 `aria-checked`，禁用态不透明度 .45。
- 校验错误 `.setup-error` 使用 red 文字，紧靠输入框下方，写明如何修正。提交中禁用提交按钮并显示 `.spin`，防止重复提交。
- 标签与控件纵向排列，间距 6 px；同组控件之间 12 px，分组之间 16 px。

## 数据展示

- 数据表：表头 13 px muted，背景 panel-2，单元格内边距 13 × 17 px，行间 1 px line。名称列 `td.title` 700，数字列 `td.num` 不换行并使用等宽数字。可点击行 `tr.clickable` 悬停时单元格显示 panel-2，行内链接变为 text 色。表格外层 `.table-scroll` 负责窄屏横向滚动，页面本身不滚动。
- 统计块 `.stat`：标签 13 px muted，数值 26 px 700，块间 1 px 分隔线。数值使用等宽数字，单位跟在数值后用 muted。
- 键值列表 `.kv`：左侧标签 muted，右侧值靠右，长值 `overflow-wrap: anywhere`。键值之间至少保留 12 px。
- 配置行 `.setting-row`：30 px 图标块加名称和说明，右侧放控件，行间 1 px 分隔线。
- 进度与容量：`.slot-bars` 每格 22 × 5 px，已用为 blue，未用为 line-2，并附数字说明。`.gauge` 数值 36 px，下方 12 px 说明。
- 时间线 `.timeline`：7 px blue 圆点，用 1 px line-2 连接，时间在右侧靠边，12 px muted，不换行。
- 日志 `.log-row`：等宽字体，列为时间 62 px、级别 44 px、正文。warn 为 amber，bad 为 red，其余 muted。悬停显示 hover。日志区自身滚动，新日志到达时用户已滚离底部则不强制跳转。

## 会话与对话

- 气泡 `.bubble` 最大宽 min(560 px, 82%)，圆角 10 px，内边距 9 × 12 px。收到的消息靠右，系统回复靠左并带 16 px 品牌标识。头部显示发送者和时间，12 px muted。正文保留换行，长词换行。
- 日期分隔 `.day-sep` 居中，胶囊形 panel-2 底，muted 12 px。会话列表中同一对话的相邻行用 `.join-prev` / `.join-next` 以连接线串联。
- 卡片 `.card`（看板、会话列表项）：圆角 9 px，内边距 10 × 11 px，边框 line-2，选中边框 blue。标题 700，换行不截断；元信息 12 px muted。
- 头像 `.avatar` 为 34 px 圆角方块（圆角 8 px），图片 `object-fit: cover`，无图时显示名称首字。资料头像 `.profile-avatar` 保持圆形。

## 抽屉与模态补充

- 抽屉遮罩 `.drawer-backdrop` 使用 scrim，点击遮罩、按 Escape 或点击关闭按钮都可关闭。打开时焦点进入抽屉，关闭后回到触发元素。
- 抽屉头部固定，左侧标题、右侧 32 × 32 px 关闭按钮，关闭按钮有可访问名称。内容区内边距 22 px，分段之间 16 px。
- 抽屉动画 200 ms，遮罩 160 ms。开启“减少动态效果”时去除位移和渐变。
- 同一时间只打开一个抽屉或模态；需要从抽屉进入下一级时替换内容并保留返回入口。

## 动效

- 悬停、选中等颜色过渡 120 ms，菜单展开 120 ms，抽屉滑入 200 ms，均使用 ease 或 ease-out。
- 不使用循环动画传达静态信息。加载（`.skeleton`、`.spin`）是仅有的持续动画，并且遵循 `prefers-reduced-motion`。
- 按下按钮可有 1 px 位移反馈，不使用缩放或弹跳。

## 响应式

| 视口 | 调整 |
| --- | --- |
| ≤ 1000 px | `.grid-2`、`.grid-side` 改单栏，记忆卡片单列 |
| ≤ 900 px | 设置网格、运行检查改单列 |
| ≤ 760 px | 侧栏变为顶部，导航横向滚动，主内容边距 14 px，统计块和键值列改单列，二维码最大宽 232 px |

触控目标不小于 32 × 32 px。表格只在 `.table-scroll` 内横向滚动，长 URI、日志和名称换行或省略并提供完整内容的查看入口。

## 可访问性

- 所有图标按钮、关闭按钮、主题选择提供 `aria-label` 或可见文字。
- 自定义下拉、单选组、标签页使用对应的 `role`、`aria-selected`、`aria-checked`、`aria-expanded`，并支持方向键、Enter、Space 和 Escape。
- 文字对比度不低于 4.5:1，边框和控件边界对比度不低于 3:1。状态不单靠颜色，必须带文字。
- 焦点顺序与视觉顺序一致，模态内限制焦点，关闭后还原。
- 动画遵循 `prefers-reduced-motion`。

## 新增样式的约定

- 颜色、字号、控件高度只能引用 `:root` 中的令牌（`--text`、`--blue-bg`、`--type-label`、`--control`、`--radius` 等），不写硬编码色值。品牌图、二维码、对话品牌标识（`.bubble.out` 的“S”）是例外。圆角只有 `--control-radius` 8 px、`--radius-medium` 9 px、`--radius` 12 px 三档，不再写字面量。
- 浏览器要求支持 `light-dark()`（Chrome 123+、Safari 17.5+、Firefox 120+）。较旧浏览器不在支持范围内。
- 可点击的表格行设置 `tabindex="0"`，Enter 和 Space 均可触发。
- 新增语义色必须同时在浅色和深色中以 `light-dark()` 定义，并检查对比度。
- 优先复用已有组件（`.panel`、`.chip`、`.btn`、`.banner`、`.kv`、`.drawer`），页面专属样式使用页面前缀，不改变通用组件的尺寸。
- 提交前在同一数据集下切换浅色、深色，检查正文、次级文字、表头、选中、悬停、禁用、焦点和空状态。
