# MessageList

`MessageList` 是基于 `@tanstack/react-virtual` 的受控、headless 动态高度消息列表。`items` 始终是唯一数据源；组件只管理测量、视口锚点和滚动，不持有或裁剪消息数据。

## 核心能力

- stable typed key、动态高度、viewport + overscan 有界渲染。
- prepend、两端裁剪和离屏高度变化时保持阅读锚点。
- append 只在更新前位于末尾时 follow；流式尾行增长不会抢走历史阅读位置。
- 普通 header/footer、sticky header/footer，以及参与可见范围和定位的 viewport insets。
- 初始定位、短列表底部对齐、`listKey` 切换、inactive surface。
- 按 index、key、offset、相对距离和末尾定位，并公开滚动 owner/cause/activity。
- 显式 capture/restore 测量与视口状态；可选外部有界 LRU store 支持跨卸载恢复。
- empty、ARIA、相邻消息上下文与可覆盖的行 className。

所有命令返回判别结果对象：`settled`、`not-found`、`timeout`、`failed`，或带明确 reason 的 `cancelled`。新命令、真实滚动输入、停用、切换列表或卸载都会可靠地结束旧命令。

```tsx
const stateStore = createMessageListStateStore<string>({
  maxEntries: 20,
});

<MessageList
  ref={listRef}
  listKey={conversationId}
  layoutKey={fontScale}
  items={messages}
  getItemKey={(message) => message.id}
  estimateItemSize={() => 120}
  renderItem={({ item, previousItem }) => (
    <MessageRow item={item} grouped={previousItem?.role === item.role} />
  )}
  slots={{
    header: <ConversationHeader />,
    stickyFooter: <Composer />,
  }}
  stateStore={stateStore}
/>;
```

`maxEntries` 必填，组件不会创建隐藏的全局缓存。自定义 store 的 `get` 必须是纯读取；如需维护 LRU 访问顺序，请在可选的 `touch` 中处理。字体、宽度策略或 renderer 的测量语义变化时应更新 `layoutKey`；旧测量会失效，但仍会尽量按稳定 key 恢复阅读锚点。

## 虚拟行内的业务状态

虚拟窗口之外的行会真正卸载，因此 `renderItem` 子树中的局部 React state、原生视频播放进度等 DOM 状态不会由列表自动保存。`stateStore` 只负责列表的测量、滚动位置和视口锚点，不负责业务组件状态。

需要跨卸载恢复的状态应提升到虚拟行之外，并使用与 `getItemKey` 相同的稳定 key 索引：

- 展开/收起、选择、reaction、输入草稿等状态使用受控 props 写回消息模型或外部 store。
- 视频在 `timeupdate`、`pause`、`volumechange` 以及卸载 cleanup 时保存 `currentTime`、音量、倍速和播放意图；重挂载并完成 metadata 加载后恢复。自动续播仍应遵守浏览器媒体策略。
- 大数据集宜使用按 key 订阅的 store，避免视频进度更新导致整个列表重渲染；会话或消息淘汰时同步清理，或使用有界 LRU。
- 不建议缓存 React 节点或把离屏 DOM 隐藏起来，这会抵消虚拟化的内存收益，并不能可靠保存媒体资源状态。


## MessageList.Simple

消息较少、需要保留离屏消息局部 React state 或媒体 DOM 时，使用 `MessageList.Simple`。它使用内部原生滚动容器，全量渲染普通文档流；必填 `listKey`、`items`、`getItemKey`、`renderItem`，无需高度估计。

父容器必须提供确定高度。首次显示与切换 `listKey` 后定位末尾；默认短内容底部对齐，`followOutput="auto"`、末尾阈值 80px。追加、流式增长、媒体加载和视口变化仅在更新前接近末尾时跟随；阅读历史暂停，返回末尾恢复。`followOutput={false}` 关闭后续跟随。

`SimpleMessageListHandle` 提供 `scrollToIndex`（支持 `"LAST"`）、`scrollToKey`、`scrollToEnd`、`getScrollElement`、`getItemElement`。定位支持 `align`、`behavior`、`offset`，返回 `void`，忽略不存在的目标。`onScrollLocationChange` 返回 `scrollOffset`、`distanceFromEnd`、`isAtEnd`。

支持普通 header/footer、相邻消息上下文、行/容器样式、空态和 ARIA。全量 DOM 适合较小数据集；不包含虚拟化、sticky slots、恢复、历史锚点管理或 ChatMessageList 的业务编排。

## ChatMessageList

`ChatMessageList` 在 headless 内核之上提供 Agent/IM 常用业务编排：

- `estimateItemSize` 默认 120px，并提供默认消息间距、empty/loading 与滚到最新按钮。
- `pagination.before` 和 `pagination.after` 独立加载、按边界去重，并在列表切换或卸载时 abort；加载时内置悬浮 loading 图标，通过各端的 `loadingState` 可完整替换。
- `run + turnAnchor` 在新 Agent run 开始时将用户消息锚到顶部或底部；顶部模式支持超长 prompt clamp，且每个 `runKey` 只执行一次。
- `missingKeyResolver` 可先加载缺失页，再由 `scrollToKey` 按 stable key 定位。
- `sideMenu` 提供虚拟化时间轴；普通列表/rail 滚动不改变高亮，只有用户激活或受控 `activeKey` 会改变选择。

```tsx
<ChatMessageList
  ref={chatRef}
  listKey={conversationId}
  items={messages}
  getItemKey={(message) => message.id}
  renderItem={({ item }) => <MessageBubble message={item} />}
  run={activeRun}
  turnAnchor={{ mode: 'top' }}
  pagination={{
    before: {
      hasMore: hasOlder,
      isLoading: loadingOlder,
      onLoad: ({ boundaryKey, signal }) => loadOlder(boundaryKey, signal),
    },
    after: {
      hasMore: hasNewer,
      isLoading: loadingNewer,
      onLoad: ({ boundaryKey, signal }) => loadNewer(boundaryKey, signal),
    },
  }}
  missingKeyResolver={{
    resolve: ({ key, signal }) => loadPageContaining(key, signal),
  }}
  sideMenu
/>
```

历史请求和 missing-key resolver 只负责请求数据；调用方仍通过受控 `items` 提交结果。分页加载一端并裁剪另一端时，只要当前 anchor key 仍在数据窗口内，内核会保持其 viewport offset。

分页 Promise 完成只表示请求结束，不表示受控数据已经提交。每次成功加载后，调用方必须推进对应边界 key，或把该端 `hasMore` 提交为 `false`；同边界长期保持 `hasMore=true` 会保留去重锁，避免无进展请求循环。终点之后再次提交 `false -> true` 会开启新的同边界加载周期。

缺失 key 的定位只在 key 与归一化滚动意图（`align`、`behavior`、`offset`、`cause`）都相同时共享 resolver 和 Promise。同 key 但意图变化属于新命令，旧命令会以 `cancelled/superseded` 结束。

## 独立 SideMenu

`ChatMessageListSideMenu` 可以与自定义列表独立组合。公开控制面完全按 stable key 工作：`activeKey`、`defaultActiveKey`、`onActiveKeyChange`、`scrollToKey` 和 `navigateToKey`。上下文仍包含当前 index，方便渲染序号，但 index 不作为选择身份。

SideMenu 保留旧版 rail/marker/preview 视觉，可覆盖 label、description、preview、marker class 或完整 renderer。键盘使用 roving focus；方向键/Home/End/PageUp/PageDown 只移动预览焦点，Enter/Space 才激活并更新高亮。

## 约束与非目标

- `getItemKey` 在 prepend、append、trim、排序和流式更新期间必须稳定且唯一，并使用 TanStack Virtual 支持的 `string | number | bigint`。
- `estimateItemSize` 应返回稳定正数；真实高度由 ResizeObserver 持续修正。
- 未进入 viewport + overscan 的行没有 DOM；需要先定位，再调用 `getItemElement`。
- `active=false` 会取消当前滚动/加载并停止 follow 与回调，但保留可复用测量。
- 不包含 debug 管线、Provider/store、imperative data mutation、`scrollModifier`，也不拥有 selection/reaction/date/group 等产品状态。
- 自定义滚动父元素、window scroll、sticky 日期/分组和普通文档流 virtualization 仍属于后续增强。

聊天业务使用 `ChatMessageList`；需要直接控制虚拟列表时使用 `MessageList`。
