# Docs Agent Guide

适用于 `docs/**`，同时遵循 [Frontend Agent Guide](../AGENTS.md)。

## 交互控件

- 文档示例使用 Arco Design 的基础控件。
- 文档展示的交互示例遵循同一规则，不以示例简单、临时演示或浏览器默认样式为由使用原生控件。
- 缺少所需控件时，先补齐内部基础件再接入示例，不在 docs 中另写一套控件或覆盖其内部元素来模拟外观。
- 库组件内部为实现语义和键盘行为使用的原生元素由组件维护；docs 使用组件接口，布局和正文保留合适的语义 HTML。

## 手写接入

区分独立 TSX 和站点演示。独立示例只用公开入口，给出完整变量和类型。站点辅助模块和语言环境只在演示中使用。React 19 适配器和主题由应用入口加载。同步验证中英文、键盘路径与控件名称。

## 公开入口边界

先核验独立使用场景，再新增组件、区块或配套导出。Wiki 冲突视图随 `FileBrowser` 交付，会话操作使用 `VikingBot.sessions` 和 `slots.headerActions`，两者不设独立入口。独立经验分析使用 `modules/experience-dashboard`，用 data 展示快照或 source 按需查询，导航归应用。入口调整同步核验类型、样式、消费方、双语文档及打包结果。

应用在入口通过 `@openviking/react/i18n` 统一切换语言。组件、区块、Provider 及嵌套配置不接收 `locale`，文案、格式和布局跟随同一实例。业务文案、可访问名称和向宿主报告的当前语言按真实用途保留。公开入口还需核对领域独特性、宿主替代成本及维护收益。作用域统一从 `modules/scope-cascade` 引入 `ScopeCascade`。已有选项使用 `levels`，自动三级联动使用三个加载函数。身份与权限留在宿主。

消息列表和归并逻辑只供内部使用。公开入口保留 VikingBot、VikingBotComposer 和 interaction 子路径，托管对话使用 Console。公开参数按入口和嵌套实际成本复核。内部组件仅豁免 Props 数量要求，必要性、类型、命名、可访问性及回归要求不变。

ContextPicker 仅供目录和编译交互内部组合。文档示例从 VikingBotInteraction 的 `customOption.directoryPicker` 接入。Console 的受控 mode 需配对 onModeChange。

Console 区块使用应用语言。会话消息与发送归宿主时不配置托管能力。快捷输入通知用 `chatOptions.onQuickInputUsed`，替换填入用 `conversation.onQuickInputSelect`。自管进度使用 TaskNoticeCenter 的句柄上下文。
