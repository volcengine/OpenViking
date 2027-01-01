# @openviking/react

English / [中文](README_CN.md)

React 19 business components and ready-to-use blocks for building context-database interfaces on [OpenViking](https://github.com/volcengine/OpenViking).

## Install

```bash
pnpm add react@^19 react-dom@^19 @openviking/react @arco-design/web-react@^2.66.15
```

Add `@types/react@^19` and `@types/react-dom@^19` for TypeScript. Keep React and React DOM on matching 19.x versions.

Load the Arco React 19 adapter once at your application entry. If your app does not already ship a custom Arco theme package, also load the default Arco stylesheet once; then import the stylesheet matching the components or blocks you render:

```ts
import '@arco-design/web-react/es/_util/react-19-adapter';
// Optional: omit if your host app already loads an Arco theme package
import '@arco-design/web-react/dist/css/arco.css';
```

> **TypeScript strict mode**: Public `style.css` subpath exports from `@openviking/react` include typed declarations and pass `noUncheckedSideEffectImports` without global CSS wildcards. If your app does not include `vite/client`, add `declare module '@arco-design/web-react/dist/css/arco.css';` in a local `.d.ts` file.

## Quick start

### 1. Business component (host-owned data)

Import a component and its standalone stylesheet. Give scrollable trees and panels an explicit container height:

```tsx
import { useState } from 'react';
import {
  FileTree,
  toFileTreeRows,
} from '@openviking/react/components/file-tree';
import '@openviking/react/components/file-tree/style.css';

const rows = toFileTreeRows([
  {
    uri: 'viking://resources',
    name: 'resources',
    children: [{ uri: 'viking://resources/intro.md', name: 'intro.md' }],
  },
]);

export function TreeDemo() {
  const [selectedKey, setSelectedKey] = useState<string>();
  return (
    <div style={{ height: 320 }}>
      <FileTree
        rows={rows}
        selectedKey={selectedKey}
        onRowSelect={(row) => setSelectedKey(row.id)}
      />
    </div>
  );
}
```

### 2. Data-connected block (OpenViking API)

Wrap blocks in `OpenVikingProvider` with your server `baseUrl` (without `/api/v1`) and credentials:

```tsx
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import '@openviking/react/modules/file-browser/style.css';

export function BrowserDemo({ apiKey }: { apiKey: string }) {
  return (
    <OpenVikingProvider baseUrl="https://ov.example.com" apiKey={apiKey}>
      <div style={{ height: 600 }}>
        <FileBrowser />
      </div>
    </OpenVikingProvider>
  );
}
```

### 3. Internationalization & dark mode

- **Language**: Components share an isolated i18next instance (default `'zh'`) and never mutate your app's own `i18next` instance. Call `initI18n('en')` or `initI18n('zh')` from `@openviking/react/i18n` at app startup or on language switch.
- **Dark mode**: Components read `--ov-ui-color-*` tokens and follow `.dark` on `<html>`. Without `OpenVikingThemeProvider`, the library never mutates `html` or `body`. Mount `OpenVikingThemeProvider` from `@openviking/react/theme` to let it manage `.dark` on `<html>`, or toggle `.dark` on `<html>` and `arco-theme="dark"` on `<body>` yourself.

```ts
import { initI18n } from '@openviking/react/i18n';

initI18n('en');
```

## Choosing the right entry

| Need                                              | Recommended entry                                        | Ownership                                                                          |
| ------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Complete filesystem browser, preview & dashboards | `FileBrowser` (`modules/file-browser`)                   | Loads tree, search, preview, ACL, Wiki conflicts, and experience dashboard via API |
| Managed chat + CLI console                        | `Console` (`modules/console`)                            | Native or custom `chatOptions.service`, plus command mode                          |
| Scope / library / space / user picker             | `ScopeCascade` (`modules/scope-cascade`)                 | Pass `loaders` for auto-cascade, or `levels` for host control                      |
| Standalone tree / preview / chat / CLI            | `FileTree`, `FilePreview`, `VikingBot`, `CommandConsole` | Pure UI components; your app owns data and transport                               |
| Narrow-layout URI truncation & errors             | `MiddleEllipsisPath`, `ErrorContent`                     | Reusable display primitives with built-in accessibility                            |

## Public exports

All JavaScript entries are ESM. JavaScript never imports CSS implicitly—import the stylesheet for each surface you use, or `@openviking/react/style.css` for the full bundle.

| Import path                                              | Exports                                                                                                               | Stylesheet                                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `@openviking/react`                                      | `FileTree`, `CommandConsole`, `AgentConnect`, `VikingBot`, `FileBrowser`, `Console` & main `*Props`                   | `@openviking/react/style.css`                                                  |
| `@openviking/react/components/file-tree`                 | `FileTree`, `toFileTreeRows`, `FILE_TREE_ROW_ATTRIBUTE`, row/handle/label types                                       | `@openviking/react/components/file-tree/style.css`                             |
| `@openviking/react/components/file-preview`              | `FilePreview`, tab/action/editing/handle types (common formats and STEP/STP 3D built-in; other CAD/3D stay host-side) | `@openviking/react/components/file-preview/style.css`                          |
| `@openviking/react/components/viking-bot`                | `VikingBot`, `VikingBotComposer`, message/session/draft types                                                         | `@openviking/react/components/viking-bot/style.css`                            |
| `@openviking/react/components/viking-bot/interaction`    | `VikingBotInteraction` standalone confirmation/clarification forms                                                    | `@openviking/react/components/viking-bot/interaction/style.css`                |
| `@openviking/react/components/command-console`           | `CommandConsole`, record/command/shortcut types                                                                       | `@openviking/react/components/command-console/style.css`                       |
| `@openviking/react/components/agent-connect`             | `AgentConnect`, `AgentConnectTabId`, `AgentConnectItem`, `AgentConnectProps`                                          | `@openviking/react/components/agent-connect/style.css`                         |
| `@openviking/react/components/error-content`             | `ErrorContent` (`default`, `compact`, `inline`, `inline-card`)                                                        | `@openviking/react/components/error-content/style.css`                         |
| `@openviking/react/components/middle-ellipsis-path`      | `MiddleEllipsisPath`, `MiddleEllipsisPathProps`, `MiddleEllipsisPathTooltipOptions`                                   | `@openviking/react/components/middle-ellipsis-path/style.css`                  |
| `@openviking/react/modules/file-browser`                 | `FileBrowser`, `FileBrowserHandle`, ACL/navigation/slot/experience-data-source types                                  | `@openviking/react/modules/file-browser/style.css`                             |
| `@openviking/react/modules/file-browser/wiki-metadata`   | Wiki metadata helpers (`splitWikiMetadata`, `joinWikiBodyAndFooter`, `removeWikiFooterSeparator`)                     | —                                                                              |
| `@openviking/react/modules/console`                      | `Console`, `ConsoleActivationPanel`, `TaskNoticeCenter`, `ConsoleChatService`, task notice & bot helpers              | `@openviking/react/modules/console/style.css` (or `activation-card/style.css`) |
| `@openviking/react/modules/console/stacked-notification` | `StackedNotification` shared stacked toast/notice host                                                                | `@openviking/react/modules/console/stacked-notification/style.css`             |
| `@openviking/react/modules/scope-cascade`                | `ScopeCascade`, cascade level/loader/selection types                                                                  | `@openviking/react/modules/scope-cascade/style.css`                            |
| `@openviking/react/client`                               | `OpenVikingProvider`, `createOvClient`, `OvClientError`, `markRequestErrorReported`                                   | —                                                                              |
| `@openviking/react/i18n`                                 | `initI18n`, `getI18n`                                                                                                 | —                                                                              |
| `@openviking/react/theme`                                | `OpenVikingThemeProvider`, `OpenVikingThemeProviderProps`                                                             | —                                                                              |
| `@openviking/react/icons`                                | Shared SVG icon components & `getFileTypeIcon`                                                                        | —                                                                              |

Category bundles `@openviking/react/components/style.css` and `@openviking/react/modules/style.css` are also available.

## API conventions

- **Controlled pairs**: Inputs use `value` / `onChange`, selections use `selectedKey` with `onRowSelect` (`FileTree`) or `onSelectionChange` (`AgentConnect`), and tabs use `activeKey` / `onActiveChange`.
- **Slots**: Structural replacements (`emptyFallback`, `errorFallback`, `rowTrailing`, `toolbar`, etc.) live under `slots`. Pass stable component references for contextual component slots.
- **Editor hints**: Hover any public component in your IDE for a standalone `@example` TSX snippet with imports and styles.
- **Delivery safety (`Console`)**: When implementing a custom `chatOptions.service`, call `onAccepted` once the backend accepts the turn; throw an `Error` with `code: 'BOT_DELIVERY_UNKNOWN'` when delivery cannot be confirmed so history is preserved without silent duplicate resends.

## Documentation

- [Getting started](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/guide/getting-started.mdx)
- [Internationalization](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/guide/i18n.mdx)
- [Business components](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/components/index.mdx)
- [Blocks](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/modules/index.mdx)
- [Request client](https://github.com/volcengine/OpenViking/blob/main/frontend/packages/react/src/client/README.md)

## License

`@openviking/react` is licensed under AGPL-3.0-only, matching the OpenViking repository ([LICENSE](https://github.com/volcengine/OpenViking/blob/main/LICENSE)). Adapted Arco Design primitives (MIT) ship their notice in `LICENSE.arco-design`. Icon sources and licenses (including Apache-2.0 file-type icons) are documented in [`packages/icons`](https://github.com/volcengine/OpenViking/blob/main/frontend/packages/icons/README.md).
