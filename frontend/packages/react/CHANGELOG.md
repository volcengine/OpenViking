# @openviking/react

## 0.5.0

### Minor Changes

<!-- release-note:en-US -->

- Bundle built-in Agentic UI components for FilePreview and VikingBot and remove the optional `@ark-design/ui` peer dependency. Replace Arco Design Notification usage with the shared stacked notification component, defer VikingBot citation popover portals until the trigger mounts for SSR safety, keep session ID copying available in read-only session history, and scope command suggestion Escape handling to the console trigger and panel.

- Include PDFium and Noto font licenses in the npm package and restore missing viewer assets during incremental builds. Host errors now appear in the default task stack, and updating the request error callback preserves the SDK client.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 内置 FilePreview 与 VikingBot 所需的 Agentic UI 组件并移除可选的 `@ark-design/ui` peer 依赖。将 Arco Design 通知统一替换为共享堆叠通知组件，延迟到触发节点挂载后再创建 VikingBot 引用选择器弹层以兼容 SSR，保留只读会话历史的复制会话 ID 入口，并将命令建议的 Escape 拦截收敛到输入区与面板内。

- npm 包随附 PDFium 和 Noto 字体许可证，增量构建会补齐缺失的预览资源。默认任务通知栈可显示宿主错误，更新请求错误回调时会复用 SDK 客户端。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- Use single braces for translation variables, such as `{name}`, including in translations supplied through `initI18n` or `addResourceBundle`. The collapsed notification now shows the actual count.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 组件库词条统一使用 `{name}` 这样的单花括号插值，通过 `initI18n` 或 `addResourceBundle` 提供的词条也使用相同写法。通知折叠时会显示实际条数。

<!-- /release-note:zh-CN -->

### Patch Changes

<!-- release-note:en-US -->

- Show the original user query when rendering and copying Console messages while retaining the complete model prompt and displaying resource references separately. Restore the source selector's bottom border, spacing and primary text color, retain native activation checkbox styling, and close the file preview menu when clicking outside.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- Console 消息展示与复制只显示用户原始问题，保留完整模型提示词，引用资源单独展示。恢复源目录选择框的下描边、间距和一号文字色，启用区域沿用原生复选框样式，文件预览菜单支持点击外部收起。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- Load the terminal when first selected and preserve its draft and history when switching modes.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 首次切换到终端时加载命令界面，切换面板后保留命令草稿和历史记录。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- Keep File Browser dashboard indicators aligned at the visible right edge while long names scroll horizontally. Fade names where they pass under the pinned indicators.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 文件浏览器的看板图标固定在目录树可视区右侧，长名称仍可横向滚动。名称延伸到固定区下方时在交界处渐隐。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- Allow FileBrowser hosts to render metadata beside the preview footer's existing details, using the selected resource's server-reported expiry when available.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- FileBrowser 支持在预览页脚的现有信息旁展示宿主内容，并提供服务端返回的当前资源到期时间。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- Let file tree directory descriptions use the available width when trailing controls are pinned to the viewport edge.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 行尾控件固定在可视区边缘时，文件树的目录说明可利用可用宽度显示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- Clarify the file search mode and agent setup labels, and make the English search hints and copy button easier to scan.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 明确文件搜索模式与 Agent 接入标题，调整英文搜索提示与复制按钮文案。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- Expose a standalone stylesheet for stacked notifications.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 为堆叠通知提供独立样式入口。

<!-- /release-note:zh-CN -->

## 0.4.0

### Minor Changes

<!-- release-note:en-US -->

- 8d5ca19: AgentConnect now uses the language set by `initI18n` for both interface text and the catalog. Remove the `locale` prop and initialize the library language at the app entry instead.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: AgentConnect 的界面文案和目录统一跟随 `initI18n` 设置的语言。请移除 `locale` 属性，改在应用入口初始化组件库语言。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Components and modules use their own i18next instance with the `openviking-ui` namespace and default to Chinese. Import `initI18n` and `getI18n` from `@openviking/react/i18n`. Use `labels` for individual copy overrides. Existing `locale` props affect formatting and layout only. Open views update when new translations arrive.

  Load an Arco Design stylesheet at the application entry. React 19 hosts must also load the Arco React 19 adapter. See the package README for the migration steps.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 组件与区块使用独立的 i18next 实例和 `openviking-ui` 命名空间，默认中文。从 `@openviking/react/i18n` 导入 `initI18n` 和 `getI18n`。通过 `labels` 覆盖单条文案。现有 `locale` 仅用于格式和布局。已打开的视图会在收到新词条后更新。

  宿主需在应用入口加载 Arco Design 样式，React 19 宿主还需加载 Arco React 19 适配器。接入步骤见包 README。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Use Arco Design Tooltip throughout the React package. Install `@arco-design/web-react@2.66.15` in the host and load Arco's default stylesheet or the host's Arco theme once at the application entry.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: React 组件库统一使用 Arco Design Tooltip。宿主需要安装 `@arco-design/web-react@2.66.15`，并在应用入口加载一次 Arco 默认样式或宿主的 Arco 主题。

<!-- /release-note:zh-CN -->

### Patch Changes

<!-- release-note:en-US -->

- 8d5ca19: Load the Agent Connect catalog, icons and guides from the official OpenViking docs. Use the bundled catalog in the current language if the initial request fails at the network level or times out before receiving a response. Offer a retry for HTTP errors and invalid catalogs. Hosts with a Content Security Policy should allow `https://docs.openviking.net` in `connect-src` and `img-src`.

  Add Qoder and CodeBuddy with one-click instructions for personal and team onboarding. The catalog also provides the installer command template and each agent's `--harness` value.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 从 OpenViking 官方文档站加载 Agent Connect 目录、图标和接入说明。首次请求在收到响应前遇到网络错误或超时，使用随包发布的同语言目录；遇到 HTTP 错误或无效目录时显示重试入口。启用内容安全策略的宿主需在 `connect-src` 和 `img-src` 中允许 `https://docs.openviking.net`。

  新增 Qoder 和 CodeBuddy，支持一键复制个人版或团队版的完整接入指令。目录也配置安装命令模板和各 Agent 的 `--harness` 参数。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Show the restore-inheritance confirmation as a compact dialog with a scrollable list that shows affected grants and their permission changes. Show the stop-inheritance confirmation in the same dialog and update the authorization list avatars and layout.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 恢复继承权限时使用紧凑的确认弹窗，列表展示受影响的直接授权及权限变化，并支持滚动。停止继承时直接在当前弹窗确认，同时调整授权列表头像和布局。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Keep fixed Wiki conflict cards compact and open repair summaries, including the resolver when available, in a popover.
  Use the same user and system avatars as the compile task table.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 已修复的 Wiki 冲突以精简卡片展示，修复总结和修复人在浮层中查看。
  修复人复用编译任务列表的普通用户和系统头像。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: URI popovers open on hover only; focus and restored focus leave them closed. When several source directories are selected, hover over the `+N` badge to see the list.

  Match compact progress badges and prevent the selected-source button from covering the dropdown's bottom border.
  Match the selector hover border.

  Align Bot daily report and Wiki creation with the console flow: context-aware step titles, source summaries, and validated Skill suggestions. Keep recommended save locations on the card and open a directory picker for a custom location, with write checks before advancing. Keep additional instructions before scheduling and preserve answers when returning to a previous step. Match the console's shortcut spacing, tooltip appearance, Chinese descriptions and card spacing, and omit redundant source-picker help. Leave sources unselected when no directory is attached, and show removable tags for selected source paths.

  Hide the built-in compile shortcuts while the Bot generates a reply.

  Allow hosts to render the selected source directory with their own tag component.

  In the custom save location picker, select a writable parent to create and select a subdirectory.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 路径气泡仅在鼠标悬停时显示，聚焦或弹窗关闭后的焦点恢复不会触发气泡。选择多个源目录后，悬停在 `+N` 上可查看列表。

  序号使用控制台的紧凑样式，修复已选来源按钮遮住下拉框底边的问题。
  选择框的 hover 边框对齐控制台。

  同步 Bot 日报和 Wiki 创建流程：按入口显示步骤标题，精简来源目录展示，校验推荐 Skill。保存目录在卡片上展示推荐路径，点击自定义位置打开目录选择弹窗，继续前校验写入权限。补充要求先于定时配置，回退步骤时保留已选内容。快捷入口的间距、气泡样式、中文提示和配置卡片间距对齐控制台，来源选择器不重复展示接口说明。未提供源目录时默认留空，选中后展示可移除的路径标签。

  Bot 生成回复时隐藏内置编译快捷入口。

  宿主可以用自己的标签组件展示已选源目录。

  自定义保存目录时，选中有写入权限的父目录后，可以新建并选择子目录。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Let Console adapters resume a running conversation and replace a partial reply with the recovered history. Support host-provided commands and let hosts guard dashboard tab switches or supply editing for a specific system file.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 支持 Console 的宿主适配器订阅运行中的会话，并用回读的历史替换断线留下的残缺回复。宿主可接入自己的终端命令、确认看板切换，以及为指定系统文件提供编辑。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Show a single hover hint for file tree rows with an information popover.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 文件树行已有说明浮层时，悬停只显示一份提示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Match the background behind sticky dashboard icons to the highlighted directory rows during the directory selection guide.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 目录选择引导显示时，目录树末端的固定看板图标使用与高亮行一致的底色。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Share the directory selection guide artwork, content and animated tree highlight across hosts. Add a Console shortcut notification callback that preserves built-in draft filling.

  Fit the highlight to the rendered directory rows and add a 200ms fade-in with a subtle 4px lift when the guide becomes visible, respecting reduced-motion preferences.

  Align the selection guide card to the highlight's top and use the shared neutral SVG close icon.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 跨宿主共享目录选择引导的图片、内容和目录树高亮动画。为 Console 快捷入口增加通知回调，并保留内置的草稿填充行为。

  高亮区域与实际渲染的目录行保持一致。引导显示时增加 200ms 渐入及 4px 轻微上移效果，并适配减少动态效果偏好。

  目录选择引导卡片与高亮区域顶部对齐，并使用共享的中性 SVG 关闭图标。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Apply the configured width to the trajectory details dialog and keep the document pane readable as the viewport narrows.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 让轨迹详情弹窗应用设定的宽度，并在视口变窄时为轨迹正文保留足够空间。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: File Browser accepts `openResource(uri, { view: 'dashboard' })` to open a resource dashboard from a host link. Resources without a dashboard still open in the file preview.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 文件浏览器支持通过 `openResource(uri, { view: 'dashboard' })` 从宿主链接打开资源看板。没有看板的资源仍打开普通预览。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Allow FileBrowser hosts to render a footer below the scrollable directory tree. The footer follows the width of the tree pane.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: FileBrowser 支持在目录树滚动区下方传入页脚内容，页脚宽度随目录树面板调整。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Keep file tree indentation guides visible on hovered rows as they are on selected rows.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 文件树悬停行与选中行一样保留清晰的缩进引导线。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Keep file names and pinned row actions highlighted together when the pointer moves quickly between file tree rows.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 鼠标快速划过文件树时，文件名与固定在行尾的操作图标同步高亮。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Restore the arrow pointing to the directory row in file tree information popovers.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 恢复文件树目录说明浮层指向对应目录行的箭头。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Keep the time filter's radio outlines continuous in the file search advanced options.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 修复文件搜索高级选项中时间单选框的描边显示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Keep file drafts when the server content has changed or a dashboard navigation is cancelled. Exclude chat inputs with unconfirmed delivery from automatic replay.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 服务端正文变化或取消离开看板时保留文件草稿。送达结果不明的对话输入不再随下一条消息自动补发。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Use an upper-right close button for image previews, including video frames and images in Markdown. Navigate between sibling files and extracted frames using the overlay arrows or the keyboard.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 图片预览改用右上角关闭按钮，适用于普通图片、视频抽帧和 Markdown 内嵌图片。同目录图片和同一段视频的抽帧支持用遮罩层箭头或键盘切换。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Preview imported SVG images whose stored filename has a raster image extension.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 支持预览以位图扩展名保存的导入 SVG 图片。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Restore syntax highlighting in the formatted JSON preview while preserving line numbers and folding.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 恢复格式化 JSON 预览的语法高亮，保留行号和折叠功能。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: When the browser tab becomes visible again, refresh directory listings only if the last completed request was more than 30 minutes ago. Manual refresh remains available at any time.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 切回浏览器标签页时，仅在目录列表上次请求完成已超过 30 分钟时自动刷新。手动刷新随时可用。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Show a retry button when the Agent Connect catalog returns an HTTP error or invalid data. Transport errors and timeouts still use the bundled catalog in the active language.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: Agent Connect 目录返回 HTTP 错误或数据无效时显示重试按钮。网络错误或超时仍使用当前语言的内置目录。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Add terminal commands for native privacy field metadata and content scanning. Scans are read-only unless explicitly run with `--fix`.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 终端支持通过原生接口查询隐私字段元数据并扫描文件内容。扫描默认只读，显式使用 `--fix` 才修复命中项。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: TaskNoticeCenter can poll host-discovered tasks across page navigation. Hosts can share a display key across equivalent notifications and hide the resource URI in the body while keeping the result action available.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: TaskNoticeCenter 支持跨页面轮询宿主发现的任务。宿主可以让同一任务的通知共用展示标识，也可以隐藏正文中的产物 URI 并保留查看结果的操作。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: VikingBot and its composer can use the host's tooltip component for shortcut descriptions via `renderQuickInputTooltip`.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: VikingBot 和输入区可通过 `renderQuickInputTooltip` 接入宿主的气泡组件，展示快捷入口说明。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Center shared icon buttons, attach copy hint arrows to their popovers, and restore single dialog headings and compact Wiki severity filters. Keep preview controls visible when switching between inline Markdown summaries and use a single background highlight for keyboard focus on the summary tabs.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 修复共享图标按钮对齐、复制提示箭头与浮层脱离，弹窗标题重复和 Wiki 严重程度筛选的布局。切换 Markdown 摘要与概览时保留预览工具栏，标签的键盘焦点统一用底色提示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Restore file preview toolbar icon alignment and menu spacing, summary tab alignment and file tree information cards after the Arco migration. Apply colors and borders to the rendered popup surfaces in search, permissions and session history.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 修复迁移到 Arco 后的文件预览工具栏图标居中、菜单间距、摘要页签对齐和目录树说明卡样式，并恢复搜索、权限和会话历史弹层的配色与边框。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Restore the history dialog width and label the raw content view Source.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 恢复历史版本弹窗宽度，并将原始内容视图命名为「源码」。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Restore pending compile cards when a chat integration confirms the last historical reply completed normally.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 聊天接入方确认历史中的最后一轮回复正常结束后，恢复待答的编译卡片。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Restore the file browser's accented toolbar actions, visible panel divider, and single-row search dialog. Load the bundled monochrome AgentConnect logos reliably on each host.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 恢复文件浏览的主色工具栏按钮、可见的分栏线和单行搜索弹窗。Agent 接入使用包内的单色图标，确保不同宿主都能显示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Preserve FileBrowser home-alias lookup errors and honor cancellation and timeouts even while host identity resolution is pending. Keep Console task polling scoped to the hosts that still list a task. Keep keyboard focus on visible task notification controls and use the host theme for the history overlay. Let users confirm a retry of an unacknowledged VikingBot memory extraction, after checking for an existing task.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 保留 FileBrowser home 别名查询的错误。即使宿主身份仍在解析，导航也能及时取消或返回超时错误。Console 只在仍有宿主登记任务时保留其轮询。任务通知的键盘焦点只进入可见控件，历史蒙层跟随宿主主题。VikingBot 记忆抽取请求结果未确认时，先检查已有任务，再允许用户确认重试。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Make the session transcript preview fill the file preview pane, even when it contains only a short message.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 让会话记录预览铺满文件预览区域，即使会话中只有一条短消息。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: - Render processed videos with the transcript and extracted-frame tabs from the first frame of the preview, and keep the expand control readable in both themes.
  - Fall back to native video controls when the lookup for transcript and extracted frames times out.
  - Keep the loading indicator in place until the downloaded video can display its first frame, then show the player and available tabs together.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: - 处理后的视频从首次渲染起就显示转录文稿和抽帧图片页签，并让全屏按钮在浅色和深色主题下都清晰可见。
  - 转录文稿和抽帧图片的目录查询超时后，使用原生播放器控件继续预览。
  - 下载视频后的首帧解码期间保持加载提示的位置，首帧可用后一起显示播放器和可用页签。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Use an opaque theme surface for task notifications and a secondary surface for collapsed rear cards. Keep each rear layer's shadow outside its clipping window.

  Space expanded task notification cards 10px apart and exclude collapsed footer margins from measured layer heights.

  Render expanded shadows behind all card surfaces so they do not tint neighboring cards. Use the standard secondary button variant for non-primary notification actions.

  Remove reserved footer space from every expanded card and align each close button with its title.

  Dim the underlying Bot conversation with a theme surface veil and soften the expanded scroll area's edges so shadows fade smoothly.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 任务通知使用不透明的主题底色，折叠后的后层卡片使用次级底色。将后层投影放在裁切窗口外，完整显示堆叠投影。

  展开后的任务通知卡片间距统一为 10px，修正层高计算包含底栏留白导致前几张卡片间距偏大的问题。

  展开后将所有投影置于卡片底面后方，避免投影覆盖相邻卡片。通知中的次要操作统一使用标准次级按钮样式。

  展开后移除所有卡片的底栏占位，关闭按钮与标题对齐。

  展开时用主题蒙层淡化下方 Bot 对话，滚动区域边缘渐隐，让投影平滑过渡。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Hosts can preserve command history when users start a new terminal session. The command console identifies unfilled argument placeholders. FileBrowser can reveal the initial URI and reload a single directory, and switching summary levels keeps the selected view. Directory popovers point to their row, and disabled VikingBot buttons show a disabled hover cursor.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 宿主可以在用户新建终端会话时保留命令历史。命令控制台会提示替换未填写的参数占位符。FileBrowser 支持定位初始 URI 和单独刷新目录。切换摘要层级时保留选中的视图。目录浮层指向对应行，VikingBot 的禁用按钮悬停时显示禁用光标。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Show the VikingBot attachment tooltip as a bordered surface with an arrow that follows its placement.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 为 VikingBot 的附件提示加上细边框和随浮层位置翻转的箭头。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Use the same bordered tooltip with an arrow for the VikingBot Add resource and Reference file or directory buttons.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: VikingBot 输入区的「添加资源」和「引用文件或目录」统一使用带细边框和箭头的提示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Use the same bordered tooltip with an arrow for VikingBot quick inputs, session controls, and other hover hints.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: VikingBot 的快捷操作、会话控件等悬停提示统一使用带细边框和箭头的样式。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Center the send arrow in the circular VikingBot button. Show the Wiki dashboard icon in teal when there are no pending conflicts.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: 将 VikingBot 发送箭头居中显示在圆形按钮内。Wiki 看板没有待确认冲突时，将目录中的看板图标显示为青色。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d5ca19: Allow Wiki Dashboard hosts to provide expanded conflict details while retaining the built-in conflict list and actions.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d5ca19: Wiki 看板支持由宿主提供冲突展开详情，同时复用内置的冲突列表和操作。

<!-- /release-note:zh-CN -->

## 0.3.0

### Minor Changes

<!-- release-note:en-US -->

- 8769c9e: Add `slots.activationIntro` to replace or hide the activation introduction while preserving Console's Enable, Retry and status controls. Add `labels.activationTitle` and `labels.activationDescription` for custom text, with empty strings hiding the respective text. Existing media and default presentation remain compatible, and presentation changes do not restart activation checks or reset the draft.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: 新增 `slots.activationIntro`，可替换或隐藏启用页介绍，保留 Console 管理的启用、重试和状态。通过 `labels.activationTitle` 和 `labels.activationDescription` 覆盖文案，空字符串隐藏相应文案。现有媒体和默认展示保持兼容，展示配置变化不会重新查询启用状态或重置草稿。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a5b2007: Add a responsive Console skeleton for hosts that need to resolve available modes before rendering the Console.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a5b2007: 为需要先确认可用模式的接入方提供响应式 Console 骨架屏。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- fc16795: Add `getOpenVikingDirectoryTourSteps(locale)` with complete English and Chinese directory explanations, and align the built-in memories, sessions and experiences illustrations. Remove copied step text from the demo. The default card no longer shows a close button; set `showCloseButton` and provide `onClose` to restore it. Escape and custom-content close actions still use `onClose`. Consumers should remove old text and illustration overrides to use the updated preset.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- fc16795: 新增 `getOpenVikingDirectoryTourSteps(locale)`，提供完整的中英文目录说明，并更新内置的用户记忆、轨迹记录和 Agent 经验插图。示例改为直接使用预设文案。默认卡片不再显示关闭按钮；如需恢复，请设置 `showCloseButton` 并提供 `onClose`。Escape 和自定义内容的关闭动作仍通过 `onClose` 处理。消费者需移除旧文案和插图覆盖，才能使用更新后的预设。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Expose `FilePreviewLoading` so host content areas can reuse the file preview loading style with their own label.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 开放 `FilePreviewLoading`，让宿主内容区复用文件预览的加载样式并传入自己的文案。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8769c9e: Make VikingBot message dates keyboard-accessible copy actions for diagnostic JSON. Assistant dates copy message metadata; user dates copy metadata for the currently loaded messages. Add optional typed diagnostic identifiers to VikingBot and VikingBotMessageList, automatically include the current Console session ID, and report clipboard success or failure without fetching or exporting additional data.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: 支持单击消息日期或使用键盘复制 VikingBot 排查 JSON：助手日期复制消息元数据，用户日期复制当前已加载消息的元数据。VikingBot 和 VikingBotMessageList 可接收明确类型的可选排查标识，Console 自动带入当前会话 ID，并反馈剪贴板复制成功或失败，不新增取数或后台导出。

<!-- /release-note:zh-CN -->

### Patch Changes

<!-- release-note:en-US -->

- 7115f1f: Recheck node permissions before opening ACL management and close the panel when access is revoked. Temporary load failures remain retryable.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 7115f1f: 打开节点权限管理前重新校验权限，权限被撤销时关闭弹窗并刷新权限状态；临时加载失败仍可重试。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 3e3fd93: Keep the ACL principal search placeholder consistent when opening and closing the picker.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 3e3fd93: 保持 ACL 用户和用户组搜索框展开、关闭时的占位文案一致。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 15845c2: Show the Agent connection copy action as a primary button and correct the MCP and SDK icons.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 15845c2: 将 Agent 接入复制操作显示为主按钮，并修正 MCP 与 SDK 图标。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Resize the Agent Connect primary copy button to fit its current label and show the type being copied and its result in the button's popover above the drawer. Keep code block actions visible and use the AML Fill-3 icon color.

  Align instruction content and tables to the same horizontal inset, and space steps, tables, and the footer consistently.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 连接 Agent 的主复制按钮宽度随当前文案调整，抽屉上层的按钮 Popover 按块类型显示复制提示和结果。代码块操作常驻显示，图标使用 AML Fill-3。

  完整指令的正文和表格沿同一内边距对齐，并统一步骤、表格和底部说明的间距。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8769c9e: Reduce developer integration icons to 16px in the list and 24px in the detail header. Extend the AgentConnect background to fill taller containers and keep its lower glow at the bottom.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: 将自定义接入方式的列表图标缩小至 16px、详情图标缩小至 24px。AgentConnect 背景铺满更高的容器，底部渐变随面板高度延伸。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ced8e8e: Keep the AgentConnect navigation visible while scrolling long desktop setup guides, with an independently scrollable agent list in short viewports. Preserve the horizontal navigation on narrow screens.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ced8e8e: 桌面端滚动较长的接入指南时保持 AgentConnect 导航可见，并在较矮视口中独立滚动 Agent 列表；窄屏继续使用横向导航。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b8512a7: Use the host-provided `AgentConnect.baseUrl` across displayed and copied integration instructions.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b8512a7: 接入说明的展示和复制内容统一使用宿主提供的 `AgentConnect.baseUrl`。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 3749138: Show selected compile Skills in the picker field and remove the repeated single candidate after selection. Align candidate spacing and checked indicators with the console. Preserve candidate descriptions, using the URI only when no valid description is supplied.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 3749138: 在编译 Skill 选择框中回显已选路径，选中后不再重复展示唯一候选，并对齐候选项间距与选中图标。保留候选项原有描述，仅在缺少合法描述时回退显示 URI。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ad0f420: - Show Version history only for experience files and Wiki nodes; ordinary text files, server-managed settings such as `settings/user_config.json` and other resources no longer offer it.
  - Remove the post-save manual snapshot flow, its labels and the `POST /api/v1/snapshot/commit` call. Wiki versions keep coming from compilation and edit saves.
  - Show `viking://` on a first-level directory's breadcrumb instead of only its name.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ad0f420: - 版本历史只在经验文件和 Wiki 节点上显示；普通文本文件、`settings/user_config.json` 这类服务端配置和其他资源都不再提供。
  - 移除保存后的手动快照流程、相关文案与 `POST /api/v1/snapshot/commit` 调用；Wiki 版本仍由编译和编辑保存产生。
  - 一级目录的面包屑显示 `viking://` 前缀，不再只剩目录名。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 22f4ff6: Align the terminal quick-action labels and chip styling with the Volcano Engine console.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 22f4ff6: 将终端快捷命令的文案与标签样式对齐火山引擎控制台。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 3749138: Shorten the Console Wiki shortcut prompt to "Organize the files in the selected directory into a Wiki."

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 3749138: 将 Console 的 Wiki 快捷入口默认填充文案改为「将选中目录中的文件整理成 Wiki。」。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: A failed attachment now turns its whole tag into a warning — the file name and a short status word go red, the border and background stay light so a long list does not read as a wall of red — and the full server reason moves into a tooltip on hover. The request identifier the server appends to its message is dropped before display: it is a support handle the uploader cannot act on, and the error object still carries it for logging.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 上传失败的附件现在把整条标签变为警告态——文件名与短状态词转红，边框和底色保持浅色，避免多条失败时整片发红——完整服务端原因移到悬停 tooltip 中。服务端拼在消息末尾的请求标识在展示前被去掉：那是上传者无法处理的排查句柄，错误对象本身仍保留它供日志使用。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- bb770d1: - Show legacy percent-encoded directory scopes as readable text while preserving their original resource identity.
  - Keep generated resource-name segments literal instead of pre-encoding ordinary Chinese names.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- bb770d1: - 将历史百分号编码的目录范围显示为可读文本，同时保留原始资源标识。
  - 生成 Viking URI 建议时让资源名称保持原文，不再预编码普通中文名称。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 300ab8e: Close command suggestions and help when the user presses outside the console, even when a host stops pointer-event propagation. Escape now closes them after focus leaves the input while preserving the draft.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 300ab8e: 点击终端外部时关闭命令建议和帮助，即使宿主阻止了指针事件冒泡也能生效。输入框失焦后按 Escape 也会关闭浮层，并保留当前草稿。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 474b402: Render Viking resource URIs as plain text while editing commands, while keeping links in command results interactive.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 474b402: 命令编辑时将 Viking 资源 URI 渲染为普通文本，同时保留命令结果中的链接交互。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 2b1018a: Keep terminal JSON and code output on its original lines, using keyboard-accessible horizontal scrolling in narrow containers instead of wrapping values onto separate lines.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 2b1018a: 终端 JSON 与代码输出保持原始行结构，窄容器下改用支持键盘操作的横向滚动，避免把字段值单独折到下一行。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 826d51c: Tighten command-help spacing and align command names with descriptions in a compact two-column layout for faster scanning.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 826d51c: 收紧命令帮助的间距，并将命令名称与说明按紧凑双列对齐，提升扫读效率。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8a19e6b: Show short command names and summaries in `ov help`, without changing the full syntax shown in parameter help. Pressing Tab now completes an exact slash command before falling back to the first fuzzy match.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8a19e6b: `ov help` 只列出简短的命令名称和摘要，完整语法仍可在参数帮助中查看。按 Tab 补全时会优先采用精确匹配的斜杠命令，再回退到首个模糊匹配项。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Prioritize exact and prefix matches in the command palette, and show commands that belong to multiple groups only once.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 命令面板优先展示完整匹配和前缀匹配，并对属于多个分组的同一命令去重。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 3749138: Use 14px icons for the Wiki and daily report shortcuts, with centered Wiki artwork.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 3749138: 将 Wiki 和定时日报快捷入口的图标统一为 14px，并调整 Wiki 图标的画布与描边。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Keep terminal task results readable in narrow panels with compact rows separated by dividers, full task IDs on hover, and timestamps formatted in local time.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 优化窄栏中的终端任务列表，使用带分隔线的紧凑列表，悬停可查看完整任务 ID，时间按本地时区显示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 6e6a2af: Add VikingBotConfirmation to display explicit summary rows with Edit and Confirm actions, including asynchronous submission feedback. The caller owns backend mapping, validation and entry into its editing flow. Align clarification cards with the theme's accent border, hover shadow and equal-width actions.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 6e6a2af: 新增 VikingBotConfirmation，通过显式摘要数据展示修改、确认操作并支持异步提交反馈。后端类型映射、校验和进入编辑流程由调用方负责。统一澄清卡片的主题描边、悬浮阴影和等宽按钮。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8d68b16: Replace the terminal empty state's `compile` shortcut with `compile create`, so the quick-start action opens the compile configuration flow directly.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8d68b16: 将终端空态中的 `compile` 快捷入口替换为 `compile create`，点击快速体验时直接进入编译配置创建流程。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: - Show compile skills and output directories as full-width choices, with the custom option after the suggested choices. The custom skill picker supports browsing and upload.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: - 编译技能和输出目录统一使用整行选项，自定义入口放在候选项之后。自定义技能支持浏览和上传。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 77278d7: Preserve user IDs containing `@` in suggested personal destinations for compilation.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 77278d7: 修复编译个人目录建议中带 `@` 的用户 ID 被转义的问题。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ce0a168: Include built-in system Skills in the VikingBot compile Skill picker search.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ce0a168: VikingBot 的编译 Skill 选择弹窗支持搜索系统内置 Skill。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ee71998: Console accepts a host-resolved VikingBot startup state, so hosts can finish their checks before showing the final tabs and panels.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ee71998: Console 支持接收宿主已解析的 VikingBot 初始状态，宿主完成检查后可直接展示对应的标签页和面板。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 478fefc: Keep the VikingBot tab visible with compact loading while activation eligibility or runtime status is checked. Hide the tab only when eligibility is explicitly false, keep failed checks retryable in the Bot panel, and preserve the user's command-mode selection when activation becomes ready.

  Use compact loading for every eligibility/status read and the enabling indicator only while `start` is pending. Show error text once in a notification, keep Retry on the card, and announce lifecycle changes through a persistent live status without repeating errors.

  Preserve a failure notification's dismissed state across Bot/CLI switches until a new failure. Transfer focus from a focused Enable or Retry button to the stable Bot panel before the operation, leaving it there on failure. When eligibility removes Bot controls, transfer focus only from the removed mode switch or Bot panel to the built-in CLI editor, with a panel fallback and no change to external focus. Add optional `CommandConsole.inputRef` for its actual textarea, keeping focus on Console's own editor even with complete Consoles nested in slots.

  Mount the live status region empty and announce only while visible. Supported visibility signals repeat the current state without a new request when a host-hidden Console becomes visible: ancestor attributes (including `data-state`), box-size changes when `ResizeObserver` is available, window or visual viewport resizing, and the start, end, or cancellation of ancestor CSS transitions and animations. For other CSS visibility changes without these signals, hosts should synchronize explicit state such as `hidden`.

  When the scope's request signal is cancelled, keep the Bot tab with a static cancellation message instead of loading or an ineffective retry button. Check again after the host replaces the aborted signal with a fresh, non-aborted signal or removes it; changing only `scopeKey` does not restore a cancelled signal.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 478fefc: 检查启用资格或运行状态时保留 VikingBot 标签页并显示轻量加载提示，仅在资格明确为 false 时隐藏标签页。检查失败时在 Bot 面板保留重试入口，启用就绪后保留用户选择的命令模式。

  所有资格和状态读取都显示轻量加载提示，仅在 `start` 等待返回时显示启用中。错误原文仅在通知中显示一次，卡片保留重试入口，常驻状态播报只报告流程状态变化，不重复播报错误。

  同一次失败的通知关闭状态跨 Bot/CLI 切换保留，只有新失败才可重新展示。启用或重试时，若操作按钮持有焦点，先移到稳定的 Bot 面板，失败时留在 Bot。资格否定移除 Bot 控件时，仅当焦点在被移除的模式切换组或 Bot 面板内才交给内置 CLI 编辑器，无法聚焦时回退面板，不抢占外部焦点。新增 `CommandConsole.inputRef` 可选属性，提供真实 textarea 引用，插槽嵌入完整 Console 时仍准确定位当前 Console 自己的编辑器。

  状态区域先空挂载、可见时发布公告。在支持的显隐信号使 Console 恢复可见时，会重播当前状态，不发起新请求。这些信号包括祖先属性变化（含 `data-state`）、`ResizeObserver` 可用时的盒子尺寸变化、窗口或可视视口尺寸变化，以及祖先 CSS 过渡和动画的开始、结束或取消。其他未产生上述信号的 CSS 显隐变化，宿主应同步 `hidden` 等显式状态。

  作用域的请求 signal 取消后，保留 Bot 标签页并显示静态取消提示，替代加载状态和无法生效的重试按钮。宿主换用未取消的新 signal 或移除已取消的 signal 后重新检查；仅修改 `scopeKey` 不会恢复已取消的 signal。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a5dd663: Show tracked Terminal tasks from `add-resource`, `add-skill`, `add-memory`, `session commit` and `compile` in their command records without separate task notifications, preserving original output and deduplicated links to final results. Tasks also referenced by VikingBot retain their notifications.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a5dd663: 终端追踪的 `add-resource`、`add-skill`、`add-memory`、`session commit` 和 `compile` 任务在命令记录中展示状态，不再单独弹出任务通知，同时保留原始输出和去重后的最终结果链接。同时被 VikingBot 引用的任务保留通知。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 7f3a141: Allow Console hosts to open their local upload page from `ov add-resource` so users can choose files or folders and configure the import.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 7f3a141: 支持宿主在执行 `ov add-resource` 时打开本地上传页，让用户选择文件或文件夹并配置导入。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8769c9e: Allow empty additional instructions in the built-in VikingBot clarification flow, including when a prefilled instruction is cleared. Keep names and source, target and skill selections required, and submit the optional instruction as an empty string.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: VikingBot 内置澄清流程的补充要求可留空，清空预填指令后也能提交，并以空字符串传递答案；名称、来源、输出目录和 Skill 的必填校验保持不变。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- af1c240: Keep shortcuts above the terminal input after commands have been run. Selecting a shortcut fills and focuses the input without executing the command.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- af1c240: 执行命令后，终端输入框上方继续显示快捷命令。点击快捷命令会填入命令并聚焦输入框，等待用户提交。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- effca0d: Preserve regex escapes such as `\d` in double-quoted Console `grep` patterns so digit searches match the intended text.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- effca0d: 保留 Console `grep` 双引号模式中的 `\d` 等正则转义，使数字检索按输入的规则匹配。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 4e0d95c: Show background tasks and grep matches as lists in the Web Console. Grep results link to their files and display line numbers and any requested context.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 4e0d95c: Web Console 以列表展示后台任务和 grep 命中结果。grep 结果支持打开文件，并显示行号和请求的上下文。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: - Show copy confirmation as text in the popover, with the check icon on the copy button.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: - 复制成功时，复制按钮显示小勾，Popover 仅显示结果文案。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a52b5d4: Add `OpenVikingProvider.userRootMode="current"` so directory trees display the resolved current user without listing every user. Load the user's contents when expanded, inherit the mode through nested Providers, and keep native listings when no user identity is available. Changing the mode cancels navigation started in the previous mode.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a52b5d4: 新增 `OpenVikingProvider.userRootMode="current"`，目录树直接展示已解析的当前用户，展开具体用户目录时再加载内容，避免枚举全部用户。嵌套 Provider 继承此模式，缺少用户身份时仍使用原生目录请求。切换模式会取消旧模式下发起的目录定位。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- cfc32d6: Hide the ovpack export action for individual files, which the server does not support. Directory ovpack exports and regular file downloads remain available.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- cfc32d6: 隐藏内核不支持的单文件 ovpack 导出入口，保留目录 ovpack 导出和普通文件下载。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 15845c2: Open resource links from directory summaries and overviews in the file browser, including literal directory names containing `#` or `%` and targets with queries or fragments. Keep directory external links native, preserve explicit HTML heading IDs for local anchors without a host callback, and preserve file-tab `openUri` navigation.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 15845c2: 支持在文件浏览器中打开目录摘要和总览内含查询参数或锚点的资源链接，正确处理目录名中的字面 `#` 和 `%`。目录外链保留浏览器原生交互，显式 HTML 标题 ID 可供同文档锚点定位，无需宿主回调，并保留文件页签的 `openUri` 接管行为。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 15845c2: Add matching dark illustrations for all six built-in DirectoryTour steps and switch them with the host's dark theme.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 15845c2: 为 DirectoryTour 的六个内置步骤补充对应暗色插图，并随宿主暗色主题切换。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 5949a04: Distinguish compile dashboard actions in blue from experience dashboard actions in green, retaining conflict and unknown-status colors.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 5949a04: 目录树中的 compile 看板入口使用蓝色，经验看板入口保留绿色，并保留冲突和状态未知的提示颜色。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- e6dc971: Start a controlled file or directory preview while the root tree is still loading, so direct links no longer serialize independent tree and preview requests.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- e6dc971: 受控文件或目录预览不再等待根目录树加载完成，直达链接会并行请求目录树与预览内容。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- db91788: Show a success toast after saving node permissions instead of leaving the success message inside the permissions dialog.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- db91788: 节点权限保存成功后显示 Toast 提示，不再将成功文案留在权限弹窗内。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 2cae68e: Show stopping inherited node permissions in a separate confirmation dialog while keeping the permission list open. Cancelling leaves permissions unchanged.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 2cae68e: 停止继承节点权限时显示独立确认弹窗，并保留底层权限列表；取消后不修改权限。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- f5066cf: Add the optional `FileBrowser.hideDeniedEntries` setting to hide inaccessible tree entries while keeping traversal-only directories, pagination and permission checks. The default continues to show denied entries as disabled.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- f5066cf: 新增可选的 `FileBrowser.hideDeniedEntries` 配置，隐藏目录树中无权访问的节点，同时保留可穿透目录、分页和权限检查。默认仍显示禁用的无权限节点。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ae3952e: Set the default FileBrowser tree width to 500px in English and 352px in Chinese. The tree still adapts to the available container width.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ae3952e: FileBrowser 的目录树默认宽度为英文 500px、中文 352px。树宽仍随容器可用宽度调整。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 50c83b5: Restore folders using the latest saved open or close operation after alias identity recovery, preserve ordered pending edits across mounts, and retire obsolete directory subscriptions after a spelling change.

  Preserve a pending reopen when a refreshed listing changes only the trailing slash of a directory URI.

  Resume saved descendants on later pages after home identity resolves, and keep suspended account transitions from changing the expansion state of the committed tree.

  Rebuild saved-path groups when identity resolves during restoration, and persist manual edits before pending pages finish without dropping unresolved descendants.

  Keep an earlier pending resource reveal from reopening a folder after a later manual tree toggle.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 50c83b5: 别名身份恢复后按最新保存的展开或折叠操作恢复目录，跨挂载保留待确认操作的顺序，并在 URI 写法切换后释放过期目录订阅。

  目录列表刷新时仅改变 URI 尾部斜杠，仍保留待确认的重新展开操作。

  主目录身份确认后自动恢复后续页的已保存子目录，并防止挂起的账号切换影响当前已显示目录树的展开状态。

  身份在恢复中途确认时重新分组已保存路径；分页尚未完成时立即保存手动操作，同时保留待恢复的子目录。

  手动展开或折叠目录后，先前尚未完成的资源定位不会再将目录重新展开。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 72d8e48: Show raw resource names in the FileBrowser sidebar tree, including percent escapes already present in stored paths.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 72d8e48: FileBrowser 左侧目录树按原样展示资源名称，包括存储路径中已有的百分号编码。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 000f076: Refresh the active resource's permission label and edit action when the file tree is refreshed, including grants changed elsewhere. Outdated permission responses from earlier refreshes cannot overwrite the latest result.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 000f076: 刷新目录树时同步重新查询当前资源权限，使外部授权变更可更新权限标签和编辑入口。旧刷新请求的响应不会覆盖最新权限。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ae3952e: Resize the stacked FileBrowser tree by dragging the divider or pressing the up and down arrow keys when it has focus. The divider keeps at least 160px for the tree and 240px for the preview.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ae3952e: FileBrowser 在上下布局中支持拖动分隔条，或聚焦分隔条后按上下方向键调整树高。调整时为目录树保留至少 160px，为预览区保留至少 240px。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 50c83b5: Decode URI-derived names once for FileBrowser rows, preview tabs, search labels and FilePreview breadcrumbs. Keep original URIs for requests, selection and navigation; preserve explicit host labels and literal filesystem paths. Malformed escapes remain readable without throwing.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 50c83b5: FileBrowser 目录行、预览页签、搜索名称和 FilePreview 面包屑从 URI 派生名称时仅解码一次。请求、选择和导航保留原始 URI，宿主显式文案与普通文件路径保持原样；无效编码按原文显示，不抛出异常。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Ask before discarding a modified file when cancelling an edit or navigating in FilePreview and FileBrowser. Hosts can use `confirmLeave()` before changing a controlled selection or leaving the page.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: FilePreview 和 FileBrowser 在取消编辑或切换内容前确认是否放弃未保存的文件改动。宿主可在切换受控选项或离开页面前调用 `confirmLeave()`。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: - Show only Cancel and Save in the file preview toolbar while editing.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: - 文件预览进入编辑态后，工具栏只显示「取消编辑」和「保存编辑」。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Open relative Markdown links and `viking://` URIs from file previews in the file browser, while keeping external links native, preserving explicit HTML heading anchors, and allowing `viking://` links in standalone file-tab `openUri` callbacks.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 支持在文件浏览器的文件预览中打开相对路径 Markdown 链接与 `viking://` URI，保留外链的浏览器原生交互和显式 HTML 标题锚点定位，并放行独立文件页签 `openUri` 回调中的 `viking://` 链接。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 15845c2: Align search result spacing and selection colors, show localized active filter counts, and keep date calendars visible above dialogs with month and year navigation.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 15845c2: 统一搜索结果间距和选中颜色，本地化显示生效的筛选条件数量，修复日期弹层裁切和对话框层级并补全年月切换。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Refine file tree node popovers with clearer title and description spacing, icons beside field labels, and content-based width up to 480px. Long values wrap within the popover. A custom description label appears before the description when configured.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 优化文件树节点浮层的标题与描述排版，在字段标签旁展示图标。浮层宽度随内容变化，最大为 480px，较长的字段值会在浮层内换行。配置了自定义说明标签时，标签显示在说明正文前。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Show the file Wiki dashboard's current version, conflict types and resolvers when provided by OpenViking. Add a pending-status filter and refresh directory markers after saving.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 文件 Wiki 看板展示 OpenViking 提供的当前版本、冲突类型和处理方，增加待确认状态筛选，并在保存后刷新目录树标记。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b8ec376: Copy readable Unicode Viking paths while preserving reserved escapes, clear submitted references immediately for new messages and after acceptance for in-flight follow-ups, and show preview icons as soon as the resource type is known.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b8ec376: 复制路径时显示可读文字并保留保留字符的转义。发送新消息时立即移除已提交的引用，流式追问经确认后再移除。预览在资源类型确认后立即展示图标。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b2351cd: Keep Hermes custom-server setup instructions correct with the updated managed-service menu wording.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b2351cd: 适配更新后的托管服务菜单文案，确保 Hermes 自定义服务的配置指引正确。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 9acd185: Keep draft references removable while VikingBot is replying. Console provides a ref that lets its host replace the draft references while the conversation is idle.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 9acd185: VikingBot 回复期间仍可移除草稿引用。Console 提供一个 ref，供宿主在对话空闲时替换草稿引用。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Show clipboard results in the button, its popover, or the original menu item for two seconds. Keep the preview menu open while copying content and preserve feedback if the menu is reopened during a write. Escape dismisses a visible copy popover first. Scope copy feedback to the current directory level or error, and honor host copy labels for VikingBot messages and session IDs.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 复制结果在按钮、对应的 Popover 或原菜单项就地显示两秒。复制预览内容时保持菜单打开，剪贴板写入期间重新打开菜单也能看到反馈。按 Esc 优先关闭可见的复制 Popover。复制反馈对应当前目录层级或错误，VikingBot 消息和会话 ID 支持宿主覆盖复制文案。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 6a0fd46: Show formatted line numbers in ordinary JSON previews and keep nested fold state when a parent is collapsed and reopened.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 6a0fd46: 普通 JSON 预览按格式化后的内容显示连续行号，并在父节点折叠后重新展开时保留各子节点自身的折叠状态。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Keep the file search input usable on narrow screens by placing the search mode and advanced filters on a second row.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 窄屏下将文件搜索的检索模式和高级筛选移到第二行，为搜索输入框留出空间。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Use the default text color for untyped indented blocks in Markdown source view.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: Markdown 源码视图中的无语言缩进块使用默认文字颜色。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 51fe2b7: Pause automatic transcript scrolling while the mouse is over the transcript. Playback and transcript highlighting continue, and scrolling resumes when the mouse leaves.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 51fe2b7: 鼠标悬停在视频转录文稿上时，暂停文稿自动滚动。视频继续播放，当前句继续高亮，鼠标移开后恢复自动跟随。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- cca553a: Show an AI-generated label beside file preview metadata for summaries, Wiki Compile outputs with file metadata, memory documents, identity.md and soul.md.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- cca553a: 在摘要、带文件元数据的 Wiki 编译产物、记忆文档及 identity.md、soul.md 的预览底部元信息旁展示 AI 生成标识。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Resolve Markdown links in file previews without losing resource identity. Relative links decode their escapes so a directory stored as `Finance#Q4` opens from `Finance%23Q4/guide.md`, while absolute resource URIs keep `%2F`, `%23` and `%25` escaped. A cross-document fragment now belongs to one navigation: it is located only after the target layer is visible, and leaving the file or switching summary level discards it instead of replaying the old scroll. A home-alias link resolves its alias before the root check, so the first click inside a concrete user root succeeds.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 修复文件预览中的 Markdown 链接，避免丢失资源身份。相对链接的转义按作者原文解码，存储名为 `Finance#Q4` 的目录可以从 `Finance%23Q4/guide.md` 打开；绝对资源 URI 则保留 `%2F`、`%23`、`%25` 的转义。跨文档片段只属于一次导航：目标层可见后才定位，离开文件或切换摘要层级即丢弃，不再重放旧的滚动位置。home 别名链接先解析别名再做根目录校验，首次点击即可在具体 user 根内成功。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ced8e8e: Use consistent path-copy feedback in file, directory and history previews. Show a success bubble above the copy button with a green checkmark, remove inline copied text, and keep clipboard failures distinct from success.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ced8e8e: 统一文件、目录与历史预览的路径复制反馈。成功后在按钮上方显示带绿色勾号的提示气泡，移除行内已复制文案，并保留剪贴板复制失败的错误提示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- ea92f95: Preserve FileBrowser home-alias lookup errors and settle cancellation or timeouts while host identity resolution is pending. Apply the same system-directory rules to Compile source, destination, and confirmation. Keep the memory commit retry option optional. Keep Console task polling scoped to the hosts that still list a task. Keep keyboard focus on visible task notification controls and use the host theme for the history overlay. Let users confirm a retry of an unacknowledged VikingBot memory extraction, after checking for an existing task.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ea92f95: 保留 FileBrowser home 别名查询的错误，在宿主身份仍在解析时及时结束取消或超时的导航。Compile 的来源、目标和确认提交统一执行系统目录限制。记忆提交的重试选项保持可选。Console 只在仍有宿主登记任务时保留其轮询。任务通知的键盘焦点只进入可见控件，历史蒙层跟随宿主主题。VikingBot 记忆抽取请求结果未确认时，先检查已有任务，再允许用户确认重试。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8769c9e: Restore the search directory picker with an expandable selection tree, inherited and partial checks, and explicit confirm/cancel actions. Preserve supported roots and single-directory modes. Keep the active retrieval description synchronized with the mode menu.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: 搜索目录选择器支持展开目录树、继承选中和半选状态，通过确认或取消应用选择草稿，保留支持的目录范围和单目录模式限制。当前检索方式的说明与切换菜单同步。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 4a0e0fb: Selecting a root directory in advanced search removes its subdirectories from the selected filters and the search request.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 4a0e0fb: 在高级搜索中勾选根目录时，从筛选项和搜索请求中移除已选的下级目录。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 909ac00: Show readable Chinese directory names in search scope tooltips without changing resource URIs. Clarify Grep regular expression syntax and show localized guidance for invalid patterns, with the original server error available under Error details.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 909ac00: 搜索范围的目录悬浮提示显示可读的中文名称，并保留原始资源 URI。明确 Grep 正则表达式语法，无效表达式显示本地化说明，错误详情中保留服务端原始错误。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8769c9e: Keep session conversation previews when messages contain native image or context references. Show their original fields as readable text, including image URLs and detail, context URIs, types and abstracts, without loading images or opening resources. Unknown or malformed parts retain the JSON fallback.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: 会话消息包含原生图片或上下文引用时继续展示对话气泡，以可读文本保留图片 URL、detail、引用 URI、类型和摘要等原始字段，不自动加载图片或打开资源。未知或畸形 part 仍回退普通 JSON 预览。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8769c9e: Render fully readable session `messages.jsonl` previews as role-labelled conversation bubbles with timestamps and message IDs. Preserve original JSONL source mode, file admission limits, and normal JSON previews for other or unsupported records.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: 将完整可读的会话 `messages.jsonl` 预览展示为带角色、时间和消息 ID 的对话气泡；保留原始 JSONL 源码模式和文件准入限制，其他文件或不支持的记录继续使用普通 JSON 预览。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 33eb54b: Simplify the default Create Wiki shortcut prompt in the Console and its interactive example, and center shortcut icons alongside their labels.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 33eb54b: 将控制台创建 Wiki 快捷入口的默认文案简化为「将选中目录中的文件整理成 Wiki。」，并同步交互示例；统一快捷入口图标与文字的垂直对齐。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- caf0f21: Shorten the Console Wiki shortcut label from "Create Wiki" to "Wiki".

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- caf0f21: 将 Console 的「创建 Wiki」快捷入口文案简化为「Wiki」。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- aa885b9: Expand a FileBrowser directory's single-child directory chain after a user opens it. Stop at branching, files, incomplete pages, errors, or denied access; ignore stale expansion after a fold or scope change.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- aa885b9: 用户展开 FileBrowser 目录后，自动逐层展开唯一子目录；遇到分支、文件、未完成分页、错误或无权限时停止，折叠及切换作用域后不再继续旧展开。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: - Fit the copy popover to its current text and resize smoothly when it changes.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: - 复制提示的 Popover 贴合当前文案宽度，文案切换时平滑调整。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- e1233b3: Keep file previews visible when a restored directory tree confirms the resource type already returned by the server.

  Read Markdown before optional Wiki attributes resolve. Reuse directory timestamps and briefly cache ordinary memory previews within the current request scope.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- e1233b3: 恢复目录树时，如果目录列表确认了服务端已返回的资源类型，保留已显示的文件预览，避免重复读取。

  Markdown 正文优先读取，Wiki 属性在后台加载。复用目录列表的更新时间，并在当前请求作用域内短时缓存普通记忆正文。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Show a Shared badge on the agent root and a System badge on the system root in the file tree.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 文件树的 agent 根目录显示「共享」标签，system 根目录显示「系统」标签。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 5cf9388: Explain the configured attachment limit when hovering the disabled VikingBot add-file button. Removing an attachment restores the normal hint and file picker, keeping an open tooltip anchored to the button.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 5cf9388: VikingBot 的添加文件按钮达到附件上限后，悬停显示配置的数量限制；移除附件后恢复普通提示和文件选择，已打开的提示始终贴近按钮。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Console presents complete Wiki configurations for review before submission, shows progress through individual compile questions, and keeps output type selection explicit. Recommended directory paths and compile shortcuts expose keyboard-accessible hints. FileBrowser can edit supplementary instructions on a saved compile configuration.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: Console 在提交前展示完整 Wiki 配置供确认，逐项提问时显示步骤进度，并让用户确认产物类型。推荐目录路径和编译快捷入口支持键盘查看提示。FileBrowser 支持编辑已保存编译配置的补充指令。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 217b663: Keep VikingBot's add-file and reference icons neutral when hovered or pressed, including after sending finishes and the controls become available again.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 217b663: VikingBot 的添加文件和引用图标在悬停、按下时保持中性色，包括发送结束后按钮恢复可用的状态。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 4a0e0fb: Use the disabled text color for the VikingBot attachment and reference buttons while they are disabled.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 4a0e0fb: VikingBot 的添加资源和引用按钮在禁用时使用禁用文字色。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: - Use links for VikingBot resource references and keep navigation in the host app. Long reference paths in sent messages wrap at path separators where possible, align to the start, and have no border.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: - VikingBot 的资源引用统一使用链接，点击后仍在宿主应用内打开。已发送消息里的长路径去掉边框，优先在路径分隔符处换行，并保持起始侧对齐。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8769c9e: Copy diagnostic metadata from the original assistant message that supplies a merged reply's displayed timestamp. Keep message IDs paired with their own timestamps while preserving stable display rows, message actions and streaming boundaries.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8769c9e: 合并助手回复的日期排查信息改为使用提供展示时间的原始消息，确保消息 ID 与其时间成对，同时保留稳定展示行、消息动作和流式分组边界。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Let Console hosts enable automatic VikingBot memory commits when leaving a conversation or after one hour of inactivity. Resume unacknowledged page-exit submissions on the next visit with the same recovery scope, and show the extracted state for confirmed memory-writing tool results.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: Console 宿主可启用 VikingBot 自动记忆提交，在离开会话或空闲一小时后提交。下次进入同一恢复范围时补发离开页面前未确认的提交，工具结果确认写入记忆时显示已抽取状态。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 593ce7f: Show readable directory names in VikingBot output directory suggestions and confirmations, and improve the text contrast of shortcut buttons.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 593ce7f: 在 VikingBot 输出目录建议和确认回执中显示可读的目录名，并提高快捷按钮的文字对比度。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 6f0db1f: Restore the VikingBot session submission status when reopening conversation history and show a green check when submission completes.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 6f0db1f: 重新打开 VikingBot 会话历史时恢复提交状态，并在提交完成后显示绿色勾选图标。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 6a0fd46: Describe the VikingBot session action as extracting long-term memory in every state.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 6a0fd46: 将 VikingBot 会话动作统一表述为抽取长期记忆，并明确完成状态。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Share the VikingBot memory action's copy across hosts and show the extracted state after a confirmed memory write.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 不同宿主共用 VikingBot 的记忆抽取按钮文案，确认记忆写入后显示已抽取状态。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 6454707: Clarify weekly compilation schedules as recurring updates, such as “Every Thursday 02:33”.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 6454707: 编译配置中的每周更新时间显示为“每周四 02:33”等周期文案。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 7086caa: Align the built-in Create Wiki prompt with the simplified example copy.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 7086caa: 将组件内置 Wiki 默认提示补齐为「将选中目录中的文件整理成 Wiki。」，与示例保持一致。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Highlight Wiki conflicts across Markdown soft line breaks and keep native conflict metadata out of the editor. Code and escaped comment examples remain editable.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: Wiki 编辑器支持高亮跨 Markdown 软换行的冲突，并隐藏原生冲突元数据。代码和转义注释示例仍可编辑。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- d0eaa5d: Use the supplied transparent document illustration for empty Wiki conflict lists.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- d0eaa5d: 将 Wiki 冲突列表空态替换为提供的透明底文档插画。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 6e6a2af: Show a conflict count badge on Wiki dashboard tabs while viewing content or the dashboard. File badges count unresolved conflict records; directory badges count conflicting files. Hide unavailable and zero counts, cap the display at 99+, and refresh badges with the existing dashboard data.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 6e6a2af: Wiki 看板页签在内容和看板视图中均展示冲突数量角标。文件按待解决冲突条数计数，目录按冲突文件数计数；未知及零值不显示，超过 99 显示 99+，并随已有看板数据刷新。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: Remove the Wiki dashboard's inner header so the conflict summary appears first.
  `labels.title` now names the dashboard region for assistive technology, with a localized fallback for blank values. Hosts that need a visible title should render it outside the dashboard.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: 移除 Wiki 看板内部的「生成效果」标题，直接展示冲突概览。
  `labels.title` 现在用作看板区域的无障碍名称，留空时使用当前语言的默认名称。仍需可见标题的宿主可在看板组件外渲染标题。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c2cb080: - Keep version and experience copy buttons stable and show specific clipboard confirmations for VikingBot messages and session IDs.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c2cb080: - 保持版本和经验复制按钮稳定，并在 VikingBot 消息与会话 ID 的复制浮层中显示对应的确认文案。

<!-- /release-note:zh-CN -->

## 0.2.0

### Minor Changes

<!-- release-note:en-US -->

- 609baba: Let FileBrowser hosts load experience metrics and override individual experience dashboard sections.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 609baba: 支持 FileBrowser 宿主加载经验应用指标，并按区块覆盖经验看板的展示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 704bec6: Add optional FileBrowser props for hosts to save and restore expanded folders independently of the selected resource.

  Hosts can also persist explicit collapses across mounts when home alias resolution is temporarily unavailable.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 704bec6: FileBrowser 增加可选属性，支持宿主独立保存和恢复目录展开状态与选中资源。

  主目录别名暂时无法解析时，宿主也可通过完整快照跨挂载保存手动折叠记录。

<!-- /release-note:zh-CN -->

### Patch Changes

<!-- release-note:en-US -->

- 7a15a83: Make the AgentConnect full-instruction copy button more prominent and clarify its labels. Allow the instruction header and copy button to wrap in narrow containers regardless of component stylesheet import order. Unify rounded, theme-aware instruction cards, code blocks and tables, and keep a single table border even when only a header is present.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 7a15a83: 突出 AgentConnect 完整指令复制按钮并明确其文案，支持说明标题栏和复制按钮在窄容器内换行，不受组件样式引入顺序影响。统一说明卡片、代码块和表格的圆角及主题背景，仅有表头的表格也保持单层边框。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 9dd10ec: Consolidate compile help under one Console entry and document the model and schedule fields in `--args`.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 9dd10ec: 将编译指引集中到终端的一个入口，并补充 `--args` 的模型与定时字段说明。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8a52885: Support session auto-creation, memory policies, context token budgets, and retained message counts in Console. Send structured message parts, creation timestamps, and batch JSON. Session write commands accept boolean or JSON object telemetry options and display the server's telemetry summary with a label in the current Console language.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8a52885: Console 支持自动创建会话、配置记忆策略、设置上下文 Token 预算和保留消息数，并支持发送结构化消息片段、指定创建时间和批量写入 JSON 消息。会话写入命令接受布尔值或 JSON 对象类型的遥测参数，并展示服务端返回的遥测摘要，标签随 Console 语言切换。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 4c11e48: Console can restore read-only command history after a refresh in the same browser tab when the host provides a scoped `commandHistoryKey`.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 4c11e48: 宿主提供按身份范围隔离的 `commandHistoryKey` 后，Console 可在同一浏览器标签页刷新时恢复只读命令历史。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 9f03f45: Add Compile create before Compile in the Console quick-start actions and fill in the command syntax for both. Clarify the compile configuration and directory parameters in the built-in help, and keep parameter descriptions readable in narrow popovers.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 9f03f45: 在 Console 快速体验中将 compile create 放在 compile 前面，点击可填入对应的命令模板。补充终端帮助中的编译配置和目录参数说明，并避免窄浮窗将说明列挤得过窄。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 989e6c7: Show the error message directly when a command fails. If the API error message is blank, show its error code.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 989e6c7: 命令执行失败时，结果正文直接展示错误消息。接口返回的错误消息为空时，展示错误码。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 9f03f45: Keep Console command history in local storage for each configured library and user scope. The history menu and arrow-key recall restore the same submitted commands after a reload, including asynchronous resource imports.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 9f03f45: 按配置的库和用户作用域在本地存储中保存 Console 命令历史。刷新后，历史菜单和方向键可回查同一份已提交的命令，包括异步资源导入命令。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 61a0546: Keep resource URIs with spaces clickable in Console result URI fields and quoted URI arguments. In plain text, Markdown code, and free-text command arguments, link each URI token separately.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 61a0546: 终端结果的 URI 字段和带引号的 URI 参数会为含空格的资源路径保留完整链接。普通文本、Markdown 代码和自由文本参数按 URI 逐项生成链接。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8a52885: Keep the Deleted badge on confirmed file deletions in the history and comparison picker. The file must exist in the first parent. Older servers can confirm deletion through snapshot diff. Compare with an earlier version to see the removed content. Missing snapshot content for a tracked file appears as a read error.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8a52885: 确认文件删除的版本会在文件历史和对比下拉框中保留「已删除」标记。该路径在首父提交中必须是文件，旧版服务端也可以通过快照差异确认删除。与更早的版本对比可查看删除的内容。仍在快照中跟踪的文件如果缺失存储内容，则显示读取错误。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8a52885: Disable dates outside the selected search range and reject reversed ranges entered by hand.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8a52885: 置灰会导致范围倒序的日期，并阻止手动输入倒序范围。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 442638c: Restore `compile create` as a separate Console entry before `compile`, split their guidance, and align creation parameters with the latest product copy.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 442638c: 恢复独立的 `compile create` 终端入口并放在 `compile` 前，拆分两条命令的指引，按最新产品文案补齐创建参数。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 94b18d3: Switch retrieval modes at the top of the FileBrowser results area, including when the result count is zero. Switching modes retains the query and compatible filters.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 94b18d3: 文件浏览器在结果区顶部提供检索方式切换入口，检索到 0 条结果时也会显示条数并支持切换。切换时保留输入词和新模式支持的筛选。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8a52885: Show the resource name on the preview tab immediately when opening a Wiki compilation or conflict dashboard.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8a52885: 点击 Wiki 编译或冲突图标时，预览标签立即显示文件名或目录名。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- c16c4cc: VikingBot now uses dedicated controls for Wiki and scheduled update questions, supports submitting the current session for memory extraction, and presents rename and delete in a menu on each history entry.

  Console can also show a Bot activation screen and open the conversation when a host confirms the current library's Bot is ready.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- c16c4cc: VikingBot 为创建 Wiki 和配置定时更新提供专用澄清控件，支持提交当前会话以提取记忆，并在历史记录每一项的菜单中提供重命名和删除。

  Console 也可展示 Bot 启用页，并在宿主确认当前库的 Bot 就绪后打开对话。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 704bec6: Return focus to the VikingBot session history button when a session dialog closes and focus would otherwise fall back to the page. The tooltip stays hidden after mouse dismissal and remains available on hover and keyboard focus.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 704bec6: VikingBot 会话操作弹窗关闭后，如果焦点落到页面主体，会将焦点恢复到历史会话按钮。用鼠标关闭弹窗时保持提示隐藏，鼠标悬停和键盘聚焦时仍会显示提示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 8a52885: Keep Wiki conflict highlights visible while any part of a highlighted block remains. Open the selected conflict in the editor, close conflict tooltips when scrolling or leaving the editor, and show a success notice after saving a Wiki file.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 8a52885: 编辑 Wiki 冲突时，高亮保留到整段内容被删除。点击冲突的铅笔会定位到该条冲突，滚动编辑器或焦点离开时收起冲突说明。Wiki 文件保存成功后，右上角显示成功提示。

<!-- /release-note:zh-CN -->

## 0.1.14

### Minor Changes

<!-- release-note:en-US -->

- 128b63d: AgentConnect accepts `isEnterprise` to show English or Chinese team onboarding instructions for agents supported by the official installer, preserving API key masking and copying. Existing instructions remain the default.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 128b63d: AgentConnect 新增 `isEnterprise`，为支持官方安装器的 Agent 展示中英文团队接入文案，复用 API Key 脱敏和复制逻辑。默认继续使用原有文案。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 196fad5: Add OpenViking CLI session, file download, and OVPack commands to Console. Local inputs use the browser file picker. Administrator-only backup and restore require opting in through `commandOptions.allowAdminCommands`.

  With `--read-content`, Console search results display multiline file content and fall back to the abstract when content is unavailable or blank. Search result items support an optional `content` field for the multiline body.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 196fad5: Console 新增 OpenViking CLI 会话、文件下载和 OVPack 命令。本地输入通过浏览器文件选择器提供。管理员备份和恢复需要通过 `commandOptions.allowAdminCommands` 显式启用。

  Console 检索命令使用 `--read-content` 时展示多行正文，正文不可读或为空白时回退到摘要。检索结果项支持通过可选的 `content` 字段提供多行正文。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 81c42ac: Align the Console's built-in command options with the Volcengine terminal, including filesystem limits, search filters, ACL JSON, inline writes, resource import options, and task filters. Show the canonical names, aliases, and defaults in command help. `tree` now requires a directory URI, for example `ov tree viking://resources -L 2`.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 81c42ac: 对齐 Console 内置命令与火山引擎终端的参数，包括文件系统限制、检索过滤、ACL JSON、正文写入、资源导入和任务筛选。在命令帮助中展示规范参数名、别名和默认值。`tree` 现在需要传入目录 URI，例如 `ov tree viking://resources -L 2`。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- d510934: FileBrowser can show test materials, group source trajectories by update, and display trajectory documents and source messages when the host supplies the corresponding loaders.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- d510934: 宿主提供相应的数据源后，文件浏览区块可分页展示测试素材，按经验更新分组展示来源轨迹，并在详情中查看轨迹正文和来源消息。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a8d37f3: Show timestamped transcripts and extracted frames in FileBrowser for processed video segments. Select a transcript entry to seek the video, or open an extracted frame at full size.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a8d37f3: FileBrowser 支持展示已解析视频切片的带时间戳转录文稿和抽帧图片。点击文稿可跳转到对应播放位置，点击抽帧可放大图片。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b90eb2e: Show Create Wiki and Scheduled Report shortcuts in managed VikingBot. Use the toolbar @ or type @ in the draft to browse and search for files or directories to include with a message.

  After switching languages, select another shortcut to replace the previous preset draft.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b90eb2e: 内置 VikingBot 新增「创建 Wiki」和「定时日报」快捷入口；可点击工具栏的 @ 或在输入框键入 @ 浏览和搜索文件或目录，并随消息发送引用。

  切换语言后，点击快捷入口仍可替换之前填入的预设草稿。

<!-- /release-note:zh-CN -->

### Patch Changes

<!-- release-note:en-US -->

- 0019eb7: Keep the active video transcript entry highlighted and in view during playback. Show extracted frame filenames, keep thumbnails stable when resizing the preview, and expand the video and transcript together while preserving playback.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 0019eb7: 播放视频时高亮当前转录文稿并自动滚动。显示抽帧文件名，拖动预览分栏时保持缩略图尺寸稳定，并支持在弹窗中同步查看视频和文稿，保留播放进度。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b62b243: The command console accepts Han characters in compile configuration names, up to 32 characters in total. ASCII-only names allow up to 64 characters.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b62b243: 命令台支持使用汉字创建和运行编译配置，含汉字的名称总长最多 32 个字符，纯 ASCII 名称最多 64 个字符。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a961625: Allow Console hosts to control selected directory references while keeping the built-in picker and search. Reset the selection when switching or starting a conversation. Chat adapters can acknowledge accepted input before the reply arrives so a submitted clarification card can close promptly.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a961625: 允许宿主控制 Console 的目录引用选中项，同时保留内置目录树和搜索。切换或新建会话时清空引用。对话适配器可以在回复到达前确认输入已送达，让已提交的澄清卡及时关闭。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- d510934: FileBrowser shows the appropriate empty state when a directory has no L0 or L1 summary.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- d510934: 文件浏览区块对未生成摘要的目录显示对应的 L0 和 L1 空态。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 1c25783: Align the version history and copy icons in the FileBrowser editor with the console. Hide the dashboard tab during editing, show a folder-specific empty message, and label the shared resources root.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 1c25783: 对齐文件浏览区块编辑态的版本历史和复制图标，编辑时隐藏看板页签。展开空文件夹时显示专用提示，并为顶层资源目录添加共享标签。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 84e5f15: Keep retrieval mode selection beside the FileBrowser search field, including when there are no matches. Switching modes retains the query and compatible filters.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 84e5f15: 文件浏览器在搜索框旁常驻检索方式选择器，无匹配结果时也可以切换。切换时保留输入词和新模式支持的筛选。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 3e229d1: Prevent the copy-path tooltip from opening after a mouse-driven rollback when focus moves to the copy button. The tooltip still opens on hover or keyboard focus.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 3e229d1: 修复鼠标确认回滚后，焦点落到复制路径按钮时误弹提示的问题。悬停和键盘聚焦仍会显示提示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b90eb2e: Make selected text stand out in the file editor, including on Wiki conflict lines.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b90eb2e: 调整文件编辑器的文字选区颜色，使选区在 Wiki 冲突行上也清楚可见。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 85b3666: Hide in-progress resource import notifications in Console. Import progress stays visible in the command result, and Console still shows completion and failure notifications.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 85b3666: 隐藏 Console 中进行中的资源导入通知。命令结果仍显示导入进度，Console 仍会显示任务完成和失败通知。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 85b3666: Reveal the first conflict when opening the Wiki editor.

- 85b3666: Align the VikingBot reference picker with the file tree's root order.

- 85b3666: Close a submitted clarification when VikingBot resumes.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 85b3666: 打开 Wiki 编辑器时定位首个冲突。

- 85b3666: 统一 VikingBot 引用选择器与文件树的根目录顺序。

- 85b3666: VikingBot 继续运行后关闭已提交的澄清弹窗。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b90eb2e: Enable the Load more and Retry buttons in the VikingBot reference picker so users can continue browsing directory pages and recover from listing errors.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b90eb2e: 修复 VikingBot 引用选择器的「加载更多」和「重试」按钮，支持继续浏览目录分页并在目录加载失败后重试。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 13282ba: Show Rename and Delete in a per-session menu in VikingBot history.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 13282ba: VikingBot 历史会话将重命名和删除收拢到每行的更多操作菜单。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 85b3666: Keep the VikingBot history popover at a stable height during refresh, and show a centered diamond loader when switching conversations. Add session rename and delete actions when the session service supports them.

  Dismiss pending rename and delete confirmations when the session account or service changes. Standalone VikingBot hosts can provide `sessions.scopeKey` to identify their session scope.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 85b3666: 刷新时保持 VikingBot 历史会话弹层高度稳定，切换会话时居中显示菱形加载动画。会话服务支持相应操作时，提供会话改名和删除入口。

  切换会话账号或服务时关闭已打开的重命名和删除确认框。独立使用 VikingBot 时，宿主可通过 `sessions.scopeKey` 标识会话作用域。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b90eb2e: Show a progress notification while FileBrowser saves Wiki changes, including conflict resolutions.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b90eb2e: FileBrowser 保存 Wiki 改动时显示进度通知，包括冲突解决后的保存。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 1c25783: Highlight unresolved Wiki conflicts in the FileBrowser editor and show their explanations on hover. Conflict metadata stays out of the draft.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 1c25783: 在文件浏览区块的编辑器中高亮未解决的 Wiki 冲突，悬停时显示冲突说明。冲突元数据仍与草稿正文分离。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 6e8578d: Show the original Wiki conflict trailer in green at the end of the editor. The trailer is read-only, and saving still submits the editable body.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 6e8578d: 在 Wiki 编辑器末尾以绿色显示原始冲突尾注。尾注只读，保存继续提交可编辑正文。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a86d3a4: Align Markdown and YAML syntax colors and the Wiki conflict tooltip with the console editor. Load YAML front matter highlighting regardless of when the Markdown grammar is registered.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a86d3a4: 将 Markdown、YAML 语法配色及 Wiki 冲突气泡与控制台编辑器对齐。Markdown 语法提前注册时也能高亮 YAML 文件头。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- b90eb2e: Label versions created by a Wiki rollback and show a confirmation after restoring a version or selecting identical content.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- b90eb2e: 在版本历史中标记 Wiki 回滚生成的版本，并提示回滚完成或所选内容与当前文件一致。

<!-- /release-note:zh-CN -->

## 0.1.13

### Patch Changes

<!-- release-note:en-US -->

- ae0ce7a: Add the named compile workflow and its CLI guide. FileBrowser now reports selected tree entries so hosts can add directory references to VikingBot, whose send button uses a rounded square.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- ae0ce7a: 新增按名称创建和执行编译的流程及 CLI 指引。FileBrowser 支持上报选中的目录树条目，宿主可将目录引用传给 VikingBot，发送按钮采用圆角方形。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 62d5cd5: Support switching named compilation configurations through directory-style tabs, native Git snapshot history, and Wiki edits with explicit snapshots.

  Propagate pending Wiki conflicts from deeply nested files to every ancestor directory, including collapsed subtrees, and refresh cleared markers. Preserve conflict tags loaded after an older empty index, and let refreshed conflict results override historical compilation counts. Skip inaccessible directory placeholders while traversing containers with readable descendants. Respect write-permission changes in open configuration editors, compare the first version against an empty baseline, and refresh the current version after a restore conflict before allowing another confirmation.

  Align compilation settings with directory and Skill pickers, full-path tooltips, frequency radio cards and time selection. Add file selection, historical comparison and file restore to Wiki history in a full-width document panel with the FileViewer diff renderer, hide history for ordinary resource files and while editing, improve pack upload, and keep model names and dashboard tooltips readable.

  Keep history loading indicators centred, show initial picker loading immediately, reuse an Arco-derived Switch, keep target paths on one line and hide view switching while editing. Fix the selected background of the history Preview / Markdown tabs.

  Complete theme fallbacks on migrated workflow roots, align dark surfaces, schedule selection borders, history badges and diff legends, and apply the console theme to Switch sizes and unavailable states. Preserve the FileViewer's native diff colours. Show the empty state when a selected directory file has no historical versions, including after retrying a failed request.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 62d5cd5: 支持通过目录风格的页签切换编译配置、原生 Git 快照历史，以及显式保留 Wiki 编辑快照。

  Wiki 深层文件的待处理冲突沿祖先目录逐级显示，目录折叠时保留，刷新后清除已解决的标记；旧空索引不覆盖后来加载到的冲突标签，刷新结果优先于历史编译统计；跳过无权限目录占位，保留可展开目录的可读后代遍历。已打开的配置编辑器响应写权限变化，首个版本默认与空内容比较，版本回滚冲突后刷新当前版本，供用户再次确认。

  编译配置使用目录和 Skill 选择器，补充完整路径提示、频次单选卡片与时间选择。Wiki 历史使用全宽文档面板和 FileViewer 差异视图，支持文件选择、历史版本对比和文件回滚；普通资源文件及编辑状态隐藏历史入口，优化 pack 上传界面、模型名称换行与看板提示位置。

  历史加载状态保留内容高度并显示居中图标，目录和 Skill 选择器打开即进入加载态；查看变更复用迁移自 Arco 的共享 Switch，目标路径保持单行，编辑时隐藏视图切换。修复历史正文「预览 / Markdown」页签的选中背景色。

  在迁入流程的根节点补齐主题兜底，对齐暗色背景、更新频次选中边框、历史标记与差异图例，并让 Switch 的尺寸和不可用状态采用控制台主题；差异正文保留 FileViewer 原生配色；目录内文件暂无历史版本时展示空态，加载失败后重试同样正确展示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a08cec9: Fix Console showing a command-unavailable warning during execution. CommandConsole now accepts `busy` to lock input and submission while pending result cards show progress; `disabled` retains its unavailable message.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a08cec9: 修复 Console 执行命令时误显示不可用提示的问题。CommandConsole 新增 `busy`，在等待结果时锁定输入与提交，由执行中的结果卡片展示进度；`disabled` 保留不可用提示。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 63da276: Align the typography and colors of CommandConsole and VikingBot with the console design. Simplify completed resource import cards and add a result action to CLI completion notifications.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 63da276: 对齐 CommandConsole 和 VikingBot 与控制台的字体及配色，精简资源导入完成卡片，并在 CLI 完成通知中添加查看结果入口。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 63da276: Updating a mounted `FileBrowser`'s controlled `uri` opens the preview and reveals the resource in the directory tree. Hosts that need a preview-only update can call `openResource(uri, { reveal: false })`. Use `defaultExpandedUri` to set the initial tree expansion.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 63da276: 更新已挂载的 `FileBrowser` 的受控 `uri` 时，区块会打开预览并在目录树中定位资源。需要仅更新预览的宿主可调用 `openResource(uri, { reveal: false })`。用 `defaultExpandedUri` 设置初始展开位置。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- a4c0257: Allow FileBrowser hosts to override individual experience dashboard requests while retaining the built-in UI, pagination, retries, and cancellation.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- a4c0257: FileBrowser 支持由宿主替换经验看板的单项请求，并沿用内置界面、分页、重试和请求取消。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 0a7197c: After saving an editable ordinary file in FileBrowser, choose whether to keep a snapshot, then enter a description and save it. Snapshot failures retain the description for retry and do not undo the file save. Wiki compile files retain their automatic version history.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 0a7197c: FileBrowser 保存普通可编辑文件后，可选择是否保留快照，再填写描述并保存。快照失败会保留描述以供重试，不影响已保存的文件；Wiki 编译文件沿用自动版本历史。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 41108b0: Hide the Preview / Source switch during editing. FileBrowser keeps version history available and copies the current editor draft.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 41108b0: 编辑态隐藏「预览 / 源码」切换。文件浏览区块保留版本历史，复制正文时取当前编辑草稿。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 62d5cd5: Use the same theme background for the file tree panel, FileBrowser directory pane and sticky trailing actions. Keep normal, hover and selected surfaces consistent in light and dark themes without host-specific overrides, while preserving text masking during horizontal scrolling.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 62d5cd5: 统一文件树面板、FileBrowser 目录面板与行尾吸附操作区的主题背景，浅色、深色、悬停和选中态保持一致，无需宿主额外适配，并保留横向滚动时对文字的遮挡。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 41108b0: Replace the file path in Wiki conflict rows with a compact pencil button. File Browser opens the editor directly for pending conflicts when editing is allowed.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 41108b0: Wiki 冲突列表将文件路径替换为铅笔图标按钮。有编辑权限时，可从文件浏览器的待确认冲突直接进入编辑。

<!-- /release-note:zh-CN -->
<!-- release-note:en-US -->

- 41108b0: Use tagged data-plane search to list Wiki conflicts and mark directories with pending conflicts, even when the matching files are collapsed. Refresh conflict status after saving a Wiki file. Accept the current and legacy Compile registry response fields.

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 41108b0: 通过数据面标签检索列出 Wiki 冲突，即使冲突文件所在分支处于收起状态，也能标记待确认冲突目录。保存 Wiki 文件后更新冲突状态，同时兼容当前和旧版的编译配置响应字段。

<!-- /release-note:zh-CN -->

## 0.1.12

### Patch Changes

<!-- release-note:en-US -->

- Connect Console HITL question parsing, ordered answers and conversation continuation. Display and copy readable answer summaries while preserving protocol payloads for transport and storage.
- Support per-question field validators, control renderers and custom cards. Preserve input for retry after failed submissions and discard obsolete interactions when reloading or switching sessions.
- Unify HITL labels, help text, error tips and invalid-control icons. Clear local errors when input values change.
- Preserve drafts across HITL Previous/Next navigation and schedule-frequency changes, and submit all steps once.
- Provide themed, keyboard-accessible time selection with scrolling and wheel input, preserving HH:mm values, validation and disabled states. Prevent overlapping hour and minute updates from reverting one another.
- Standalone VikingBotInteraction no longer requires Ark Design. Import its dedicated stylesheet from `@openviking/react/components/viking-bot/interaction/style.css`.
- HITL text requests honor single-line and multiline modes.
- Export ContextPicker for controlled file and directory selection, search, single or independent multiple selection, asynchronous selection restoration and custom footer actions.
- Built-in directory interactions support ancestor expansion, pagination, child-directory creation, host-provided permissions and validation. Custom answers can delegate selection to the host.
- Reuse TanStack Query v5 clients through OpenVikingProvider, with per-endpoint concurrency and identity-scoped directory and search caches supplied by the default SDK runtime. Preserve rows after background refresh failures and invalidate caches after writes.
- Add optional, strongly typed analytics and frontend monitoring through OpenVikingProvider, both disabled by default. Cover interactions, outcomes, viewport exposure, component and request failures, resources, streams and tasks, with instance identification, bounded traces and bilingual integration guides and event catalogues.
- Make FileBrowser directory navigation expand and refresh its target, support root navigation and preserve pagination, expanded branches and cached children during refresh failures. Keep preview-only navigation available through `reveal: false`, and restore the initially loaded L0/L1 tab indicator.
- Keep FileTree trailing actions visible during horizontal scrolling.
- Add independent FileTree dashboard tooltips and row-name titles.
- Remove FileTree row permission badges while retaining preview ACL indicators and permission controls.
- Let FileBrowser hosts override individual experience-dashboard requests.
- Show preview character counts, modification times and localized model notices.
- Save ordinary file edits directly; create annotated snapshots from Version history.
- Align the FileBrowser ACL picker, allow host-selected principal types and restore inheritance through supported gateway updates. Correct effective-grant attribution when inherited permissions exceed direct permissions.
- Preserve theme danger colors on FileBrowser delete actions.
- Improve advanced search with directory scopes and date ranges, retain results until the close animation ends, and preserve selected preview-tab colors on hover.
- Support resource uploads when the Console service provides attachment uploads, and wait for completion before sending. Cancel uploads and clear managed attachments when the chat identity, explicit session or request lifetime changes, while preserving them when the host echoes a newly created session ID.
- Keep quick inputs above the VikingBot composer and focus the editor when its blank area is clicked.
- Refine conversation timelines, code blocks and session actions, and improve narrow command panels.
- Adapt AgentConnect and ScopeSwitcher to narrow containers.
- Unify themed Checkbox, Radio and focus states, and preserve forced-color focus visibility.
- Share illustrated empty and render-error states.
- Unify operation and request errors with dismissible Notifications and local feedback with Toast. Preserve server reasons, drafts, cancellation and retries without duplicate notices.
- Copy full diagnostics, including available error codes, HTTP status and request IDs, and support loading feedback and notice updates.

Migration: mount components in the browser; SSR and hydration paths are no longer supported. HITL text questions now require non-blank input by default; set `required: false` for optional text. Single-question answer shapes are unchanged; multi-step answers use `steps`.

Remove the obsolete `FileTreeLabels.readOnly`, `noAccess` and `traverseOnly` overrides. FileTree trailing content defaults to `rowTrailingPosition: 'viewport-end'`; set `'row-end'` to retain the previous horizontal-scrolling behavior.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.11...react@0.1.12)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- 接通 Console HITL 的问题解析、顺序作答、答案组装和继续对话。提交结果以可读摘要展示和复制，传输与存储保留协议原文。
- 支持按问题注入字段校验、控件渲染及自定义卡片。提交失败保留输入并允许重试，重载或切换会话时清除失效交互。
- 统一 HITL 标签、说明、错误 tips 和错误控件内的图标颜色，修改输入时清除本地错误。
- HITL 上一步、下一步及切换定时频次时保留草稿，最后一次性提交所有步骤。
- 时间选择支持主题、键盘、滚动列和滚轮操作，保留 HH:mm 值、校验及禁用状态。避免小时与分钟的交叠操作互相覆盖。
- 独立使用 VikingBotInteraction 不再需要 Ark Design，可从 `@openviking/react/components/viking-bot/interaction/style.css` 引入独立交互样式。
- HITL 文本请求按 multiline 配置显示单行或多行输入。
- 导出 ContextPicker，支持受控文件与目录选择、搜索、单选与独立多选、异步选中回显及自定义底部操作。
- 内置目录交互支持展开祖先、分页、新建子目录及宿主提供的权限和校验，自定义答案可将选择交给宿主。
- OpenVikingProvider 支持复用 TanStack Query v5 客户端、按接口配置并发，以及由 SDK 默认查询运行时提供的身份隔离目录与搜索缓存。后台刷新失败保留行数据，写入后使缓存失效。
- 通过 OpenVikingProvider 新增默认关闭、强类型的埋点与前端监控，覆盖操作、结果、可视曝光、组件与请求异常、资源、流和任务，提供实例标识、有容量限制的链路快照及双语接入指南和事件目录。
- FileBrowser 定位目录时自动展开并刷新目标，支持根目录定位，刷新失败时保留分页、展开分支和缓存子项。保留 `reveal: false` 的仅预览行为，并修复 L0/L1 页签首次加载后的选中指示条。
- FileTree 行尾操作在横向滚动时保持可见。
- FileTree 新增独立的看板图标提示和行名称 title。
- 移除 FileTree 行尾权限标识，保留预览 ACL 标签和权限控制。
- FileBrowser 允许宿主替换经验看板的单项请求。
- 预览页脚展示字符数、更新时间及本地化模型解析提示。
- 普通文件编辑直接保存，带备注的快照在「历史版本」中创建。
- 对齐 FileBrowser 权限选择器，允许宿主指定主体类型，并通过网关支持的更新接口恢复继承。修正继承权限高于直接权限时的有效授权来源。
- FileBrowser 删除操作保留主题警告色。
- 高级搜索支持目录范围与日期筛选，关闭动画结束后再清空结果，预览页签悬停时保留选中背景。
- Console 服务支持附件上传时，对话可添加资源，发送前等待上传完成。聊天身份、显式会话或请求生命周期变化时，取消上传并清空托管附件；宿主回写新建会话 ID 时保留正常上传。
- VikingBot 快捷输入常驻输入框上方，点击输入区空白处聚焦编辑器。
- 调整对话执行时间线、代码块和会话操作，改进窄屏命令面板。
- AgentConnect 和 ScopeSwitcher 适应窄容器。
- 统一跟随主题的 Checkbox、Radio 和焦点状态，保留高对比度焦点提示。
- 共用插画空态与渲染错误状态。
- 操作与请求错误统一使用可关闭的 Notification，本地反馈使用 Toast。保留服务端原因、草稿、取消和重试，避免重复通知。
- 支持复制完整诊断信息及已有的错误码、HTTP 状态码和 Request ID，并支持加载反馈和提示更新。

迁移说明：请在浏览器中挂载组件，不再支持 SSR 与 hydration 路径。HITL 文本题默认要求非空输入，可设置 `required: false` 保留可选文本行为。单题答案结构保持不变，多步骤答案使用 `steps`。

请删除已移除的 `FileTreeLabels.readOnly`、`noAccess` 和 `traverseOnly` 文案覆盖。FileTree 行尾内容默认采用 `rowTrailingPosition: 'viewport-end'`，如需保留原先随整行横向滚动的行为，请设置为 `'row-end'`。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.11...react@0.1.12)

<!-- /release-note:zh-CN -->

## 0.1.11

### Patch Changes

<!-- release-note:en-US -->

- Add Console mode selection for conversations, commands, or both, plus independent `command.onOpenUri` routing. Track asynchronous tasks across both modes with status snapshots, notifications, and optional query adapters.
- Recover Console inputs after session creation or delivery failures, preserve undelivered questions, and show theme-aware red error notices without storing client errors in conversation history or sending them to the model.
- Open `.abstract.md` and `.overview.md` links at their parent directory's L0 and L1 preview. Fix file-only system directory listings by omitting retrieval tags.
- Align FileBrowser search with the console design, remove the result preview panel, and retain keyboard result navigation. Keep preview bodies mounted across L0/L1/L2 transitions and update the level indicator without flashing the content.
- Render sanitized HTML and recover imported images in Markdown previews. Show a Next action when a directory-guide target is unavailable.
- Refine ExperienceDashboard with Updated tags, accessible metric explanations, loading skeletons, one-decimal injection rates, scroll-based trajectory pagination, sliding tab indicators, and configurable rounded outcome bars. Open trajectories through their row action and use secondary retry buttons in shared dashboard states.
- Isolate rendering failures in blocks, file previews, command results, and conversation regions. Add `slots.errorFallback`, local reset callbacks, and retryable lazy content while preserving healthy regions and drafts.
- Unify FileTree scrollbar colors, themed form controls, and dropdown/select keyboard behavior. Show full quick-command descriptions when summaries or truncation hide them. Add bilingual release notes to the documentation.

Migration: the public `@openviking/react/modules/viking-bot` hook entry is removed; use Console with `modes={['conversation']}` and its conversation services. Remove imports of `TabImpactIcon`, `TabSourceIcon`, and `TabTestIcon`. Remove the obsolete `FileBrowserLabels.searchPreview`, `searchPreviewEmpty`, and `searchPreviewFailed` overrides.

FileBrowser now reads effective permissions from `access` in filesystem `ls`/`stat` responses. Upgrade the backend or adapt custom gateway responses from `permission` to `access`; returning only `permission` no longer supplies the read-only indicator or effective ACL level.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.10...react@0.1.11)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

- Console 支持选择对话、命令或双模式，并新增独立的 `command.onOpenUri` 路由。两种模式统一跟踪异步任务，提供状态快照、通知和可选的查询适配器。
- 会话创建或消息送达失败后恢复 Console 输入，保留未送达的提问，并显示跟随主题的红色错误提示；客户端错误不保存到会话历史，也不发送给模型。
- 点击 `.abstract.md` 和 `.overview.md` 时定位到父目录的 L0、L1 预览。列出仅包含文件的系统目录时不再请求检索标签。
- FileBrowser 搜索对齐控制台设计，移除结果预览面板，保留键盘导航。L0/L1/L2 切换时保持预览正文挂载，更新层级指示器时避免内容闪烁。
- Markdown 预览支持经过安全清理的 HTML，并恢复导入图片。目录引导目标不可用时显示“下一步”操作。
- ExperienceDashboard 新增“已更新”标签、可访问的指标说明、加载骨架屏、保留一位小数的注入率、滚动加载轨迹、滑动页签指示器及可配置圆角的结果分布条。轨迹统一通过行尾操作打开，共用看板状态使用次级重试按钮。
- 隔离区块、文件预览、命令结果和对话区域的渲染错误。新增 `slots.errorFallback`、局部重置回调和懒加载重试，保留正常区域及草稿。
- 统一 FileTree 滚动条颜色、跟随主题的表单控件和下拉选择的键盘交互。快捷命令配置摘要或描述被截断时展示完整提示。文档站新增双语发布日志。

迁移说明：移除公开的 `@openviking/react/modules/viking-bot` Hook 入口，请改用 `modes={['conversation']}` 的 Console 及其对话服务。请移除 `TabImpactIcon`、`TabSourceIcon`、`TabTestIcon` 导入，以及已废弃的 `FileBrowserLabels.searchPreview`、`searchPreviewEmpty`、`searchPreviewFailed` 文案覆盖。

FileBrowser 改为从文件系统 `ls`/`stat` 响应的 `access` 字段读取有效权限。请升级后端，或在自定义网关中将旧 `permission` 响应适配为 `access`；仅返回 `permission` 将无法提供只读标识或有效 ACL 级别。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.10...react@0.1.11)

<!-- /release-note:zh-CN -->

## 0.1.10

<!-- release-note:en-US -->

### Patch Changes

- Replace the FilePreview textarea with a lazily loaded CodeMirror editor, including line numbers, undo/redo and keyboard focus outlines. Share Prism syntax highlighting with FileViewer.
- Align ExperienceDashboard with the console: add time-range shortcuts, outcome-colored trajectories, source details, test-material cards and pagination through pageSize and data.total. Add ExperienceTrajectory.outcome and update the dashboard label contract.
- Rename FileTree.renderDashboard to renderRowTrailing and .ov-file-tree__dashboard to .ov-file-tree__trailing. Update the prop and targeted CSS; FileBrowser.renderDashboard is unchanged. The row-end slot now aligns itself to the right.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.9...react@0.1.10)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- FilePreview 使用按需加载的 CodeMirror 编辑器替代文本框，支持行号、撤销重做和键盘焦点轮廓，与 FileViewer 共用 Prism 语法高亮。
- ExperienceDashboard 与控制台对齐，新增快捷时间范围、按结果着色的轨迹、来源详情、测试材料卡片，以及通过 pageSize 和 data.total 控制的分页。新增 ExperienceTrajectory.outcome，并调整看板文案接口。
- FileTree.renderDashboard 更名为 renderRowTrailing，.ov-file-tree__dashboard 更名为 .ov-file-tree__trailing，需同步更新属性及相关 CSS；FileBrowser.renderDashboard 保持不变。行尾插槽自动靠右对齐。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.9...react@0.1.10)

<!-- /release-note:zh-CN -->

## 0.1.9

<!-- release-note:en-US -->

### Patch Changes

- Add public VikingBot chat and session hooks at `@openviking/react/modules/viking-bot` with native streaming, history persistence, and optional interrupt and in-flight follow-up capabilities.
- Display streamed thinking in VikingBot and let Console manage its conversation requests, messages, and editor internally.
- Support host session navigation in Console without interrupting a response when its new ID is reflected in the URL; prevent cancelled requests from restoring old drafts and notify each explicit history selection (including the active session) and New action.
- Use icon-only VikingBot message copy buttons with accessible labels.
- Report conversation persistence errors separately from successful replies.
- Improve FileBrowser URI navigation and add read-only version history and comparison.
- Allow hosts to control the AgentConnect drawer in FileBrowser and FileBrowserActionBar, and keep directory-guide cards aligned during horizontal scrolling.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.8...react@0.1.9)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 新增公开的 VikingBot 对话和会话 Hook，入口为 `@openviking/react/modules/viking-bot`，支持原生流式响应、历史持久化，以及可选的中断和响应中补充消息能力。
- VikingBot 展示流式思考过程，Console 内部管理对话请求、消息和编辑器。
- Console 支持宿主会话导航，将新会话 ID 同步到 URL 时不中断响应；取消请求后不再恢复旧草稿，每次显式选择历史会话（包括当前会话）或新建会话时通知宿主。
- VikingBot 消息复制按钮改为带有可访问名称的图标按钮。
- 会话持久化失败单独提示，保留已经成功的回复。
- 改进 FileBrowser 的 URI 导航，新增只读版本历史与对比。
- 宿主可控制 FileBrowser 和 FileBrowserActionBar 的 AgentConnect 抽屉，目录引导卡片在横向滚动时保持对齐。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.8...react@0.1.9)

<!-- /release-note:zh-CN -->

## 0.1.8

<!-- release-note:en-US -->

### Patch Changes

- Ship the file tree and preview updates from fork main, including console preview controls.
- Keep authentication validation independent of translated display text.
- Localize experience injection rate formatting.
- Publish source changes as betas based on the next patch after npm's last stable release; keep stable releases manual.
- Add FileBrowser search with find, search, grep and glob modes, directory and date filters, and navigation from search results.
- Rename Tui to CommandConsole and FileBrowserEntries to FileBrowserActionBar, including subpaths, types and styles. Move the six authentication forms under components/auth and stop exporting FilePreview LoadingState.
- Replace the legacy preview menu and host history/ovpack callbacks with FilePreview actions and FileBrowser previewActions/previewSlots. Add native history, compile configuration, ovpack import/export and file deletion.
- Use { name, value } quick-command entries instead of strings and WikiDashboard.defineActions instead of dedicated edit and discussion callbacks.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.7...react@0.1.8)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 更新文件树和预览，包括 Console 预览控制。
- 认证校验不再依赖翻译后的界面文案。
- 经验注入率按界面语言格式化。
- 源码变更自动发布 beta，版本基于 npm 最新稳定版的下一个补丁版本；稳定版仍需手动发布。
- FileBrowser 新增 find、search、grep 和 glob 四种检索模式，支持目录、日期筛选及从结果定位资源。
- Tui 更名为 CommandConsole，FileBrowserEntries 更名为 FileBrowserActionBar，同步调整子路径、类型和样式。六个认证表单移至 components/auth，FilePreview 不再导出 LoadingState。
- 使用 FilePreview actions 和 FileBrowser previewActions/previewSlots 替代旧预览菜单及宿主历史、ovpack 回调，新增原生历史、编译配置、ovpack 导入导出和文件删除。
- 快捷命令从字符串迁移为 { name, value } 对象；WikiDashboard 使用 defineActions 替代专用编辑和讨论回调。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.7...react@0.1.8)

<!-- /release-note:zh-CN -->

## 0.1.7

<!-- release-note:en-US -->

### Patch Changes

- Add native node permission management to FileBrowser, including principal paging and inherited-permission checks.
- Preserve pending permission confirmations and in-flight saves when locale or equivalent request options change.
- Align file-tree toolbar defaults and shared form controls with the console theme.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.6...react@0.1.7)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- FileBrowser 新增原生节点权限管理，支持权限主体分页和继承权限校验。
- 切换语言或传入等价请求配置时，保留待确认的权限操作和进行中的保存。
- 文件树工具栏默认项与共用表单控件对齐控制台主题。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.6...react@0.1.7)

<!-- /release-note:zh-CN -->

## 0.1.6

<!-- release-note:en-US -->

### Patch Changes

- Add WikiDashboard and ExperienceDashboard with native data loading in FileBrowser.
- Make business-block hooks and scope controllers internal. Consume Console, FileBrowser and ScopeCascade through their composed components.
- Keep internal memory metadata out of file previews and include default scope-level icons.
- Anchor file-tree cards to the visible row edge and improve narrow Tui empty states and result rows.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.5...react@0.1.6)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 新增 WikiDashboard 和 ExperienceDashboard，FileBrowser 通过原生接口加载看板数据。
- 业务区块 Hook 和作用域控制器改为内部实现，宿主通过 Console、FileBrowser 和 ScopeCascade 组合组件接入。
- 文件预览过滤内部记忆元数据，并内置默认的作用域层级图标。
- 文件树浮层对齐可见行边缘，改进窄屏下 Tui 空状态和结果行的显示。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.5...react@0.1.6)

<!-- /release-note:zh-CN -->

## 0.1.5

<!-- release-note:en-US -->

### Patch Changes

- Make locale optional and inherit it from the nearest block or Provider, falling back to en-US.
- Improve AgentConnect guide rendering and credential controls.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.4...react@0.1.5)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- locale 改为可选，继承最近的区块或 Provider，均未配置时默认使用 en-US。
- 改进 AgentConnect 指南渲染和凭证操作。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.4...react@0.1.5)

<!-- /release-note:zh-CN -->

## 0.1.4

<!-- release-note:en-US -->

### Patch Changes

- Implement Console and VikingBot interactions, including native commands, command history and conversation controls.
- Embed AgentConnect and resource import in FileBrowser. Replace FileBrowser.toolbarActions with agentConnect, onImportResources and renderImportResources.
- Add built-in bilingual copy. Views with built-in text require locale; migrate AgentConnect from zh/en to zh-CN/en-US.
- Add the Tui quick-command empty state. Replace labels.empty with the built-in labels or a custom emptyState.
- Default client fetch requests to credentials=include. Set credentials to same-origin or omit to retain the previous cookie policy.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.3...react@0.1.4)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 实现 Console 和 VikingBot 交互，包括原生命令、命令历史和对话操作。
- FileBrowser 内置 AgentConnect 和资源导入，使用 agentConnect、onImportResources 和 renderImportResources 替代 FileBrowser.toolbarActions。
- 新增内置双语文案。有内置文案的视图要求传入 locale，AgentConnect 的 zh/en 需迁移为 zh-CN/en-US。
- Tui 新增快捷命令空状态，使用内置文案或自定义 emptyState 替代 labels.empty。
- 客户端 fetch 请求默认使用 credentials=include；设置为 same-origin 或 omit 可保留原有 Cookie 策略。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.3...react@0.1.4)

<!-- /release-note:zh-CN -->

## 0.1.3

<!-- release-note:en-US -->

### Patch Changes

- Implement FileBrowser with native tree loading, resource selection and file and directory previews.
- Support dragging or keyboard controls to resize the tree column, with horizontal scrolling for long filenames.
- Add FileBrowserEntries for connecting agents and importing resources.
- Extend the request client with SSE streaming and binary downloads, preserving server errors and request cancellation.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.2...react@0.1.3)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 实现 FileBrowser，通过原生接口加载文件树、选择资源，以及预览文件和目录。
- 文件树列宽支持拖动和键盘调整，长文件名支持横向滚动。
- 新增 FileBrowserEntries，提供连接 Agent 和导入资源的操作。
- 请求客户端支持 SSE 流式响应和二进制下载，保留服务端错误及请求取消行为。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.2...react@0.1.3)

<!-- /release-note:zh-CN -->

## 0.1.2

<!-- release-note:en-US -->

### Patch Changes

- Implement FileTree keyboard navigation and file previews for text, documents, images, audio and video.
- Implement the Tui command console and AgentConnect integration guides, and align ScopeSwitcher with the console design.
- Introduce shared --ov-ui-color-* theme variables and dark styling controlled by the host html.dark class.
- Add the VikingBot public interface and placeholder view. Remove the TaskCenter block entry.

[Full changes](https://github.com/volcengine/OpenViking/compare/react@0.1.1...react@0.1.2)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 实现 FileTree 键盘导航，以及文本、文档、图片、音频和视频的文件预览。
- 实现 Tui 命令控制台和 AgentConnect 接入指南，ScopeSwitcher 与控制台设计对齐。
- 新增共用的 --ov-ui-color-* 主题变量，暗色样式由宿主的 html.dark 类控制。
- 新增 VikingBot 公开接口和占位视图，移除 TaskCenter 区块入口。

[完整变更](https://github.com/volcengine/OpenViking/compare/react@0.1.1...react@0.1.2)

<!-- /release-note:zh-CN -->

## 0.1.1

<!-- release-note:en-US -->

### Patch Changes

- Establish the public interfaces for file browsing, file preview, the Tui command console, AgentConnect and scope selection, with matching Chinese and English integration documentation.
- Add the OpenViking request client and Provider, independently subscribed scope selectors and ScopeCascade.
- Separate asynchronous file operations from success notifications. Migrate FileTree execution to operations and FilePreview execution to operations and editing; on... callbacks report successful operations.
- Use ov-prefixed BEM classes and narrow root exports. Import specialized types and utilities from the corresponding component or block subpath.

[Full changes](https://github.com/volcengine/OpenViking/compare/b801b6f43dd5d9801e3c29eae9cc1bf216dec8d6...react@0.1.1)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 建立文件浏览、文件预览、Tui 命令控制台、AgentConnect 和作用域选择的公开接口，并提供中英文接入文档。
- 新增 OpenViking 请求客户端和 Provider、独立订阅的作用域选择器及 ScopeCascade。
- 将异步文件操作与成功通知分离。FileTree 操作迁至 operations，FilePreview 操作迁至 operations 和 editing，on... 回调用于通知操作成功。
- 样式使用 ov 前缀的 BEM 类名，并收窄根入口导出；专用类型和工具从对应业务组件或区块子路径引入。

[完整变更](https://github.com/volcengine/OpenViking/compare/b801b6f43dd5d9801e3c29eae9cc1bf216dec8d6...react@0.1.1)

<!-- /release-note:zh-CN -->

## 0.1.0

<!-- release-note:en-US -->

### Patch Changes

- Publish the initial React package with StatusBadge, file-type icons, component subpaths and separately imported stylesheets.
- Support React 18 and React 19 through peer dependencies.

[Release source](https://www.npmjs.com/package/@openviking/react/v/0.1.0)

<!-- /release-note:en-US -->

<!-- release-note:zh-CN -->

### Patch Changes

- 首次发布 React 包，提供 StatusBadge、文件类型图标、业务组件子路径和可独立导入的样式。
- 通过 peer dependencies 支持 React 18 和 React 19。

[发布来源](https://www.npmjs.com/package/@openviking/react/v/0.1.0)

<!-- /release-note:zh-CN -->
