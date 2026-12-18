# @openviking/react

[English](README.md) / 中文

用于在 OpenViking（面向 AI 智能体的上下文数据库）之上构建应用界面的 React 业务组件与区块。

## 安装

```bash
pnpm add react@^19 react-dom@^19 @openviking/react @arco-design/web-react@2.66.15
```

使用匹配的 React 和 React DOM 19。TypeScript 工程安装 `@types/react@^19` 和 `@types/react-dom@^19`。先在宿主入口加载适配器和一份主题，随后只导入所用组件的样式。

```ts
import '@arco-design/web-react/es/_util/react-19-adapter';
import '@arco-design/web-react/dist/css/arco.css';
```

使用 Vite 时保留 `vite/client` 类型。其他严格模式工程如遇第三方 CSS 缺声明，在应用的 `.d.ts` 中精确声明 `declare module '@arco-design/web-react/dist/css/arco.css';`，以便编译器继续检查组件库样式路径。

标准控件使用宿主提供的 Arco Design。在应用入口加载一份 Arco 样式。使用默认主题时，引入 `@arco-design/web-react/dist/css/arco.css`。暗色模式下同时给 `<html>` 加 `.dark`、给 `<body>` 加 `arco-theme="dark"`。React 19 宿主还需要在入口引入 `@arco-design/web-react/es/_util/react-19-adapter`。

`react` 与 `react-dom` 是 peer 依赖（`^19.0.0`）。FilePreview 与 VikingBot 已内置所需的 Agentic UI 组件。

## 快速开始

### 业务组件

`AgentConnect` 会加载公开目录。这里的 `FileTree` 使用本地数据。引入组件和样式，并给容器设置高度：

```tsx
import { useState } from 'react';
import {
  FileTree,
  type FileTreeRow,
} from '@openviking/react/components/file-tree';
import '@openviking/react/components/file-tree/style.css';

const rows: FileTreeRow[] = [
  {
    kind: 'entry',
    id: 'viking://resources',
    uri: 'viking://resources',
    name: 'resources',
    type: 'directory',
    depth: 0,
    expanded: true,
  },
  {
    kind: 'entry',
    id: 'viking://resources/intro.md',
    uri: 'viking://resources/intro.md',
    name: 'intro.md',
    type: 'file',
    depth: 1,
  },
];

export function Tree() {
  const [selectedId, setSelectedId] = useState<string>();
  return (
    <div style={{ height: 320 }}>
      <FileTree
        rows={rows}
        selectedKey={selectedId}
        onRowSelect={(row) => setSelectedId(row.id)}
      />
    </div>
  );
}
```

### 区块

区块自己从 OpenViking API 取数。把它放进 `OpenVikingProvider`，由 Provider 持有服务地址和凭证：

```tsx
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import '@openviking/react/modules/file-browser/style.css';

export function Browser({ apiKey }: { apiKey: string }) {
  return (
    <OpenVikingProvider baseUrl="https://ov.example.com" apiKey={apiKey}>
      <div style={{ height: 600 }}>
        <FileBrowser />
      </div>
    </OpenVikingProvider>
  );
}
```

`baseUrl` 是不含 `/api/v1` 的服务地址。其余身份字段、各区块的 `requestOptions` 覆盖，以及 Provider 的完整规则见[区块概览](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/zh/modules/index.mdx)。

## 入口

所有 JavaScript 入口都是 ESM。不提供 `@openviking/react/components`、`@openviking/react/modules` 这类整类聚合的入口。

| 导入路径                              | 提供                                                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@openviking/react`                   | 业务组件和区块，以及各自的主 Props 类型，例如 `FileTree` 与 `FileTreeProps`。`FilePreview` 除外，需要从它的子路径导入。                                                           |
| `@openviking/react/components/<名称>` | 单个组件及其相关类型（行、选项、句柄、文案），例如 `components/file-tree`。                                                                                                       |
| `@openviking/react/modules/<名称>`    | `file-browser`、`console`、`experience-dashboard` 和 `scope-cascade`。Wiki 冲突处理内置于 `FileBrowser`。                                                                         |
| `@openviking/react/client`            | `OpenVikingProvider` 与请求客户端（`createOvClient`、`OvClientError` 等）。                                                                                                       |
| `@openviking/react/icons`             | 图标组件与文件类型图标函数。                                                                                                                                                      |
| `…/style.css`                         | 样式。JavaScript 不会引入 CSS，用到什么引入什么：整包用 `@openviking/react/style.css`，一类用 `components/style.css` 或 `modules/style.css`，单个组件或区块用各自的 `style.css`。 |

每个样式入口都可以独立使用，并包含所依赖组件的样式。

## 文档

- [快速开始](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/zh/guide/getting-started.mdx)
- [国际化](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/zh/guide/i18n.mdx)：应用语言与 `labels`
- [业务组件](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/zh/components/index.mdx)：概览页链接到每个业务组件的页面
- [区块](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/zh/modules/index.mdx)：概览页介绍 `OpenVikingProvider` 与 `requestOptions`，每个区块一个页面
- [请求客户端](https://github.com/volcengine/OpenViking/blob/main/frontend/packages/react/src/client/README_CN.md)：`createOvClient`、事件流、错误与接口路径

## 许可证

`@openviking/react` 使用 AGPL-3.0-only 许可证，与 OpenViking 仓库一致（[LICENSE](https://github.com/volcengine/OpenViking/blob/main/LICENSE)）。图标的来源与授权（包括 Apache-2.0 的文件类型图标）记录在 [`packages/icons`](https://github.com/volcengine/OpenViking/blob/main/frontend/packages/icons/README.md)。

## 在已有面板中嵌入作用域列表

从 `@openviking/react/modules/scope-cascade` 引入 `ScopeCascade` 和相应的 `style.css`。单级使用 `levels={[{ options, selectedKey, onSelectionChange }]}`。已有弹层时为该层级加上 `inline: true`。选项过滤和选择提交由宿主负责。

## 选项与插槽

作用域单选传 `options`、`selectedKey` 和 `onSelectionChange`。回调先给选中 ID，再给完整选项。导航使用 `activeKey/onActiveChange`，输入框使用 `value/onChange`。需要组件上下文的插槽请使用稳定的组件引用。Provider 使用 `baseUrl`，请求配置保留 `requestOptions.baseURL`。

## 最小接入

- VikingBot 只显示消息时传 `messages`。加上 `onSend` 即可启用本地草稿。异步发送请返回 Promise，成功后清空已发送的文本。消息与服务由宿主管理。
- Console 使用原生服务，或通过 `chatOptions.service` 提供 `createSession` 和 `stream`。历史与删除按能力接入。
- CommandConsole 传 records 和 onSubmit，独立 VikingBotComposer 传 onSend 即可托管文本。异步提交需返回 Promise。
- 静态 FileTree 使用 file-tree 子路径的 toFileTreeRows。FileBrowser 挂载时读取初始展开路径。
- 权限管理由 FileBrowser 承载，独立激活使用 ConsoleActivationPanel。文件树管理加载图标。可切换作用域需传 onSelectionChange。

## TypeScript 编辑器提示

悬停在组件名上可查看 TSX 示例和导入路径。启用 `noUncheckedSideEffectImports` 时可以直接导入公开的 CSS，无需通配声明。托管对话服务可从 `@openviking/react/modules/console` 导入 `ConsoleChatService`，同一作用域复用同一实例。宿主自行收发时省略该服务。根元素公开布局、标识、无障碍、焦点与键盘属性。其他原生事件由外层容器处理。草稿更新用 `onDraftChange`，命令提交用 `CommandConsole.onSubmit`。

## 独立样式

宿主统一加载一次 Arco 主题。按当前渲染的组件选择一份样式。只展示激活面板时可这样引入。

```tsx
import { ConsoleActivationPanel } from '@openviking/react/modules/console';
import '@openviking/react/modules/console/activation-card/style.css';
```

完整 Console 已包含激活面板。VikingBot 和 Console 均包含计划表单及浮层，只有单用表单才需要单独引入 interaction 样式。FilePreview 支持通用文档格式，CAD 和三维模型由宿主的完整查看器加载。

生产构建根据 `exports` 清理已撤下的组件和区块入口文件。迁移后在干净的 `dist` 上打包，检查归档内的 JS、声明及样式。

文件树只需 `rows`。需要完整工具栏和预览时使用 `FileBrowser`。受控作用域通过 `levels` 传入。

对话用 `VikingBot` 展示消息，提供 `onSend` 后托管本地草稿。只读历史直接传 `messages`。外控输入使用 `VikingBotComposer` 的 `value` 和 `onChange`，文件使用 `files`。独立表单与其类型从 `@openviking/react/components/viking-bot/interaction` 引入。完整托管对话使用 `Console`。

## 目录选择与终端模式

目录选择使用 VikingBotInteraction 的 `customOption.directoryPicker`，独立目录树使用 FileTree。受控 Console 传 `mode` 和 `onModeChange`，只需初值时使用 `defaultMode`。

## Console 接入

已有 Provider 时直接挂载 `<Console />`。仅终端传 `modes={['command']}`。自定义对话服务使用 `chatOptions.service`，自管消息使用 `conversation.messages`，两者互斥。快捷输入使用后通知为 `chatOptions.onQuickInputUsed`。上传进度在 TaskNoticeCenter 下读取 TaskNoticeHandleContext。

使用 `chatOptions.service` 时，如果服务在首个事件前确认收到消息，请调用 `onAccepted`。若消息流无法确认是否送达，请抛出带有 `code: "BOT_DELIVERY_UNKNOWN"` 的 `Error`。Console 会保留历史记录，后续发送不会自动重发这一批消息，包括合并的旧输入、附件和引用。

选择 Skill 上传目录时，用方向键移动、Enter 确认。按 Escape 会收起选项并将焦点返回目录选择框，上传弹窗保持打开。
