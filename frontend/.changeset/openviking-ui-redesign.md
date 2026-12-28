---
'@openviking/react': minor
---

## en-US

**Breaking Changes — Major Public API Redesign & React 19 Upgrade**

This release consolidates the public API surface of `@openviking/react`, upgrades the runtime contract to React 19, and delivers major `FileTree` / `FileBrowser` performance improvements.

### Breaking changes & migration

- **Peer dependencies & bundle boundaries**:
  - Require `react@^19.0.0` and `react-dom@^19.0.0`, and widen `@arco-design/web-react` peer compatibility to `^2.66.15`.
  - Unify internal UI controls (`Button`, `Checkbox`, `Radio`, `Pagination`, `Drawer`, `Tabs`, `DatePicker`, `TimePicker`, `Tooltip`, `Popover`, `Dropdown`, `Select`, `Input`) on native `@arco-design/web-react` components (including `MiddleEllipsisPath` tooltips) and remove the internal forked control primitives and `react-focus-lock` dependency.
  - Remove the optional `@ark-design/ui` peer dependency by bundling the required preview/chat primitives directly, and move CAD/3D file-viewer assets out of the default package to host-side adapters.
  - **Global default theme tokens (`:root` / `.dark`)**: Move private fallback theme variables (`--ov-ui-*-default`) from per-component root selectors to global `:root` and `html.dark, .dark` rules so component trees, body portals, and host-rendered slots share the same theme defaults. Public `--ov-ui-color-*` variables remain unassigned by the library and continue to take precedence when set on `:root` or any ancestor.
- **Public export consolidation**:
  - Remove standalone public entries for `ContextPicker`, `FileBrowserActionBar`, `ScopeSwitcher` / `ScopeSelector`, `DirectoryTour`, `WikiDashboard`, `ExperienceDashboard`, `UserAvatar`, and the six `components/auth/*` forms. `ExperienceDataSource` and its related experience types are re-exported from `@openviking/react/modules/file-browser`.
  - Import `ScopeCascade` exclusively from `@openviking/react/modules/scope-cascade`.
  - Add typed `.d.ts` declarations to all public `style.css` exports for strict TypeScript `noUncheckedSideEffectImports`, plus standalone entries for `@openviking/react/components/error-content` and `@openviking/react/modules/console/activation-card/style.css`.
- **Component & block prop contracts**:
  - **OpenVikingProvider & Request Client**: Standardize service-address naming to `baseUrl` across both `OpenVikingProvider` and `createOvClient` (replacing `baseURL`), and internalize the default `fs/ls` request concurrency policy (removing `requestConcurrency`).
  - **FileTree**: Remove embedded toolbars, `rowTrailingPosition`, and retention-specific callbacks in favor of host-composed toolbars, built-in horizontal scrolling with pinned trailing actions, `operations.loadMore` / `operations.retry`, `slots.rowTrailing`, and `selectedKeys` multi-selection. Export `toFileTreeRows` for static tree input.
  - **FileBrowser**: Standardize controlled/uncontrolled navigation and expansion on `uri`, `defaultUri`, `onNavigate`, `defaultExpansion`, and `onExpansionSnapshotChange`; group editing lifecycle options (`confirmLeave`, `onStateChange`, `systemFile`) into `editing`; default `acl.deniedEntries` to `'hide'` and remove `acl.readOnly`, `acl.resolvePermission`, and `acl.onChange`; consolidate preview controls into `previewActions.items` (removing `previewActions.exportPackEnabled`, `previewActions.excludedActions`, `slots.actions`, and `slots.extraActions`); expose imperative `FileBrowserHandle` via `ref`.
  - **VikingBot & Console**: Replace `VikingBotMessageList` with `VikingBot` (`messages`), move `VikingBotInteraction` to `@openviking/react/components/viking-bot/interaction`, and compose controlled inputs via `VikingBotComposer` in `slots.composer`. On `Console`, unify link handling under `onOpenUri` (removing `command.onOpenUri` and `conversation.onOpenUri`), group `commandHistoryKey` under `commandOptions` and remove `quickCommands`, `hostCommandGroups`, and `files`, group `taskService`, `trackedTasks`, and `taskNotices` under `tasks`, move `activationStartDisabled` and `onBeforeActivationStart` onto `ConsoleBotActivation` (`startDisabled`, `onBeforeStart`, `media`, shared with `ConsoleActivationPanel` while removing duplicate panel props and `labels`), unify `TaskNoticeCenter` on the shared stacked notification view (removing `notificationStyle`, `translationRevision`, and the legacy stack renderer), retract `ConsoleSkeleton` to internal use, inherit request configuration exclusively from `OpenVikingProvider` (removing `requestOptions` and `chatOptions.requestOptions`), remove `chatOptions.taskService`, `chatOptions.persistenceDisabled`, `chatOptions.memoryCommit`, `slots.conversationContext`, `slots.activationIntro`, `labels`, `commandTaskNotificationsDisabled`, `onTaskTrackingChange`, and `commandOptions.preserveHistoryOnNewSession` (new sessions always preserve scoped command history), enforce mutually exclusive managed vs. host-owned conversation options at the type level, and rename `chatOptions.onQuickInputSelect` to `onQuickInputUsed`.
  - **CommandConsole, AgentConnect, MiddleEllipsisPath, ScopeCascade & i18n**: Remove deprecated `inputDisabled`, `commandGroups`, `onCopy`, and `inputRef` props from `CommandConsole` (omit `onSubmit` to disable submission). On `AgentConnect`, simplify `overseasTagMode` to `showOverseasTag?: boolean` (default `false`). On `MiddleEllipsisPath`, remove `collapseFromEnd` (always collapse segments before the leaf while keeping prefix and leaf visible), default `focusable` to `false`, and consolidate `tooltipContent`, `tooltipPosition`, and `tooltipDisabled` into `tooltip?: boolean | MiddleEllipsisPathTooltipOptions`. On `ScopeCascade`, group `loadLibraries`, `loadSpaces`, and `loadUsers` under `loaders` and remove component-level `labels` / `retryLabel` (unified on i18n). `initI18n` now applies synchronously and returns `void`; switch languages at runtime via `getI18n().changeLanguage(...)`.

### Performance, reliability & documentation

- **FileTree / FileBrowser performance**: Isolate row selection state, stabilize slot references, hoist shared trailing-column metrics to CSS variables, and eliminate scroll-time layout thrashing (`layoutCount = 0`), reducing selection click JS time by ~93% and boosting rapid scroll to 90+ FPS on 3,000-row trees.
- **Reliability & delivery safety**: Prevent duplicate resends in `Console` when delivery is uncertain (`stream(..., onAccepted)` and `BOT_DELIVERY_UNKNOWN`), harden React 19 dialog/focus restoration, and provide regional `slots.errorFallback` across components and blocks.
- **Documentation & Agent readiness**: Add standalone Request Client documentation, clean up API contracts and copy-pasteable examples, and generate `/ui/llms.txt`, `/ui/llms-full.txt`, and per-page Markdown for Coding Agents.

## zh-CN

**破坏性更新 — 公开 API 体系重构与 React 19 升级**

本版本对 `@openviking/react` 的公开导出与 Props 契约做了系统性收敛，升级至 React 19 运行时，并显著优化了大目录树场景下的交互与滚动性能。

### 破坏性变更与迁移说明

- **Peer 依赖与包边界**：
  - 要求 `react@^19.0.0` 与 `react-dom@^19.0.0`，并将 `@arco-design/web-react` 的 peer 依赖放宽为 `^2.66.15`。
  - 将内部基础控件（`Button`、`Checkbox`、`Radio`、`Pagination`、`Drawer`、`Tabs`、`DatePicker`、`TimePicker`、`Tooltip`、`Popover`、`Dropdown`、`Select`、`Input` 及 `MiddleEllipsisPath` 气泡）统一迁移至 `@arco-design/web-react` 原生组件，移除旧自研基础原语与 `react-focus-lock` 依赖。
  - 移除可选的 `@ark-design/ui` peer 依赖（内置所需预览与对话基础控件），并将 CAD / 3D 预览资产移出默认包体，交由宿主按需扩展。
  - **默认主题变量全局注入（`:root` / `.dark`）**：将私有默认主题变量（`--ov-ui-*-default`）从各组件根选择器提升为 `:root` 与 `html.dark, .dark` 全局声明，使组件本体、Portal 浮层及宿主自定义插槽共享统一主题基线；公开的 `--ov-ui-color-*` 仍由宿主按需覆盖，优先级不变。
- **公开导出收敛**：
  - 移除 `ContextPicker`、`FileBrowserActionBar`、`ScopeSwitcher` / `ScopeSelector`、`DirectoryTour`、`WikiDashboard`、`ExperienceDashboard`、`UserAvatar` 及 6 个 `components/auth/*` 独立公开入口；经验看板内置于 `FileBrowser`，`ExperienceDataSource` 等相关类型由 `@openviking/react/modules/file-browser` 统一导出。
  - `ScopeCascade` 统一仅从 `@openviking/react/modules/scope-cascade` 导入。
  - 为全部公开 `style.css` 导出补充精确 `.d.ts` 声明，原生兼容 TypeScript 严格模式 `noUncheckedSideEffectImports`；新增 `@openviking/react/components/error-content` 与 `@openviking/react/modules/console/activation-card/style.css` 独立入口。
- **组件与区块 Props 契约**：
  - **OpenVikingProvider 与请求客户端**：将 `OpenVikingProvider` 与 `createOvClient` 的服务地址字段统一命名为 `baseUrl`（移除 `baseURL`）；将默认目录并发策略（`fs/ls` 上限 3）收归内部并移除 `requestConcurrency`。
  - **FileTree**：移除内置工具栏、`rowTrailingPosition` 及保留策略专用回调，默认提供长文件名横滚与吸右渐隐行尾，统一由宿主在外部组合工具栏，并通过 `operations.loadMore` / `operations.retry` 与 `slots.rowTrailing` 扩展；支持 `selectedKeys` 多选，导出 `toFileTreeRows` 静态转换辅助函数。
  - **FileBrowser**：统一受控/非受控导航与目录展开快照为 `uri`、`defaultUri`、`onNavigate`、`defaultExpansion`、`onExpansionSnapshotChange`；编辑生命周期（`confirmLeave`、`onStateChange`、`systemFile`）收口至 `editing`；`acl.deniedEntries` 默认改为 `'hide'` 并移除 `acl.readOnly`、`acl.resolvePermission`、`acl.onChange`；预览区操作统一收敛至 `previewActions.items`（移除 `previewActions.exportPackEnabled`、`previewActions.excludedActions`、`slots.actions`、`slots.extraActions`）；通过 `ref` 暴露 `FileBrowserHandle` 命令式句柄。
  - **VikingBot 与 Console**：移除 `VikingBotMessageList`（统一使用 `VikingBot` 传入 `messages`）；`VikingBotInteraction` 独立至 `@openviking/react/components/viking-bot/interaction`；外部可控草稿/附件/引用改为在 `slots.composer` 中组合 `VikingBotComposer`。`Console` 统一使用 `onOpenUri`（移除 `command.onOpenUri` 与 `conversation.onOpenUri`），将 `commandHistoryKey` 并入 `commandOptions` 并移除 `quickCommands`、`hostCommandGroups`、`files`，将 `taskService`、`trackedTasks`、`taskNotices` 并入 `tasks`，将 `activationStartDisabled`、`onBeforeActivationStart` 与 `media` 收进 `ConsoleBotActivation`（`ConsoleActivationPanel` 同步复用并移除重复 Props 与 `labels`），`TaskNoticeCenter` 统一使用共享堆叠通知并移除 `notificationStyle`、`translationRevision` 与旧版通知栈，`ConsoleSkeleton` 收回内部使用，请求配置统一继承 `OpenVikingProvider`（移除 `requestOptions` 与 `chatOptions.requestOptions`），移除 `chatOptions.taskService`、`chatOptions.persistenceDisabled`、`chatOptions.memoryCommit`、`slots.conversationContext`、`slots.activationIntro`、`labels`、`commandTaskNotificationsDisabled`、`onTaskTrackingChange` 与 `commandOptions.preserveHistoryOnNewSession`（新建会话统一保留当前作用域命令历史），在类型层隔离托管模式与宿主自管模式参数，并将 `chatOptions.onQuickInputSelect` 更名为 `onQuickInputUsed`。
  - **CommandConsole、AgentConnect、MiddleEllipsisPath、ScopeCascade 与国际化**：移除 `CommandConsole` 过期的 `inputDisabled`、`commandGroups`、`onCopy` 与 `inputRef`（省略 `onSubmit` 即可禁用提交）；`AgentConnect` 将 `overseasTagMode` 简化为 `showOverseasTag?: boolean`（默认 `false`）；`MiddleEllipsisPath` 移除 `collapseFromEnd`（统一从末段之前逐级折叠并保留前缀与末段）、`focusable` 默认改为 `false`，并将 `tooltipContent`、`tooltipPosition`、`tooltipDisabled` 收敛为 `tooltip?: boolean | MiddleEllipsisPathTooltipOptions`；`ScopeCascade` 将 `loadLibraries`、`loadSpaces`、`loadUsers` 收敛为 `loaders` 并移除组件级 `labels` / `retryLabel`（统一走 i18n）；`initI18n` 改为同步执行并返回 `void`，运行时切换语言统一调用 `getI18n().changeLanguage(...)`。

### 性能、稳定性与文档

- **FileTree / FileBrowser 性能治理**：隔离行选中状态、稳定插槽引用、将共享行尾宽度提升为容器 CSS 变量并消除滚动期间布局回流（`layoutCount = 0`）；3,000 行大目录树下选中点击 JS 耗时降低约 93%，快速滚动帧率提升至 90+ FPS。
- **稳定性与防重发保护**：新增 `Console` 对话送达确认机制（`stream(..., onAccepted)` 与 `BOT_DELIVERY_UNKNOWN`）防止送达未知时静默重复携带历史发送；加固 React 19 弹窗与焦点恢复；各组件和区块统一支持 `slots.errorFallback` 区域错误兜底。
- **文档与 Agent 支持**：补齐请求客户端独立文档页，修正 API 契约与独立可复制示例，并新增面向 Coding Agent 的 `/ui/llms.txt`、`/ui/llms-full.txt` 与单页纯净 Markdown 生成管线。
