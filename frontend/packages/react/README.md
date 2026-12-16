# @openviking/react

English / [中文](README_CN.md)

React business components and blocks for building interfaces on OpenViking, the context database for AI agents.

## Install

```bash
pnpm add react@^19 react-dom@^19 @openviking/react @arco-design/web-react@2.66.15
```

Use matching React and React DOM 19 versions. Add `@types/react@^19` and `@types/react-dom@^19` for TypeScript. Load the adapter and one theme at the app entry, then import the stylesheet of the component you use.

```ts
import '@arco-design/web-react/es/_util/react-19-adapter';
import '@arco-design/web-react/dist/css/arco.css';
```

Keep `vite/client` types in Vite. For a missing third-party stylesheet declaration in other strict projects, add `declare module '@arco-design/web-react/dist/css/arco.css';` in an application `.d.ts` file. This keeps SDK stylesheet paths checked.

Standard controls use Arco Design from the host. Load one Arco stylesheet at the application entry. For the default Arco theme, import `@arco-design/web-react/dist/css/arco.css`. Set `arco-theme="dark"` on `<body>` alongside `.dark` on `<html>` in dark mode. For React 19, import `@arco-design/web-react/es/_util/react-19-adapter` at the host entry.

`react` and `react-dom` are peer dependencies (`^19.0.0`). FilePreview and VikingBot bundle the built-in Agentic UI components.

## Quick start

### A business component

`AgentConnect` fetches the public catalog. This `FileTree` uses local rows. Import the component and its stylesheet, and give its container a height:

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

### A block

A block loads its own data from the OpenViking API. Wrap it in `OpenVikingProvider`, which holds the server address and credentials:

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

`baseUrl` is the server address without `/api/v1`. The other identity fields, the per-block `requestOptions` override and the rest of the Provider rules are in the [blocks overview](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/modules/index.mdx).

## Entries

All JavaScript entries are ESM. There is no `@openviking/react/components` or `@openviking/react/modules` entry that re-exports a whole category.

| Import path                           | Provides                                                                                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@openviking/react`                   | Business components and blocks with their main `<Name>Props` types, such as `FileTree` and `FileTreeProps`. `FilePreview` is the exception: import it from its subpath.                                                        |
| `@openviking/react/components/<name>` | One component with its related types (rows, options, handles, labels), such as `components/file-tree`.                                                                                                                         |
| `@openviking/react/modules/<name>`    | `file-browser`, `console`, `experience-dashboard` and `scope-cascade`. Wiki conflict handling is built into `FileBrowser`.                                                                                                     |
| `@openviking/react/client`            | `OpenVikingProvider` and the request client (`createOvClient`, `OvClientError` and others).                                                                                                                                    |
| `@openviking/react/icons`             | Icon components and the file-type icon helpers.                                                                                                                                                                                |
| `…/style.css`                         | Stylesheets. JavaScript never imports CSS, so import what you use: `@openviking/react/style.css` for everything, `components/style.css` or `modules/style.css` for one category, or the `style.css` of one component or block. |

Every stylesheet entry works on its own and includes the styles of the components it depends on.

## Documentation

- [Getting started](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/guide/getting-started.mdx)
- [Internationalization](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/guide/i18n.mdx): application language and `labels`
- [Business components](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/components/index.mdx): the overview links to one page per business component
- [Blocks](https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/en/modules/index.mdx): the overview covers `OpenVikingProvider` and `requestOptions`, with one page per block
- [Request client](https://github.com/volcengine/OpenViking/blob/main/frontend/packages/react/src/client/README.md): `createOvClient`, event streams, errors and endpoint paths

## License

`@openviking/react` is licensed under AGPL-3.0-only, the license of the OpenViking repository ([LICENSE](https://github.com/volcengine/OpenViking/blob/main/LICENSE)). The internal Button, Input, Modal, Drawer, Notification and TimePicker adapt Arco Design (MIT), whose notice ships in `LICENSE.arco-design`; the visual rules of Button and Input adapt `@arco-design/theme-ve-o-aml-design@0.0.36` (MIT). Icon sources and their licenses, including the Apache-2.0 file-type icons, are recorded in [`packages/icons`](https://github.com/volcengine/OpenViking/blob/main/frontend/packages/icons/README.md).

## Embedding a scope list

Import `ScopeCascade` from `@openviking/react/modules/scope-cascade` and its `style.css`. Supply `levels={[{ options, selectedKey, onSelectionChange }]}` for one level. Add `inline: true` to that level inside an existing panel. The host provides visible options and commits the selection.

## Selection and slots

Pass `options`, `selectedKey` and `onSelectionChange` to each selectable level. The callback receives the ID first and the option second. Use `activeKey/onActiveChange` for navigation and `value/onChange` for inputs. Pass stable component references for contextual slots. The Provider accepts `baseUrl` and request overrides use `requestOptions.baseURL`.

## Minimal integration

- Start with VikingBot messages. Add onSend to enable a local draft. Return a promise for asynchronous delivery. A successful send clears only the submitted text. Your app owns messages and transport.
- Console uses the native service or a custom chatOptions.service with createSession and stream. Add history and deletion as needed.
- A local CommandConsole needs records and onSubmit. A standalone VikingBotComposer needs onSend. Return a promise for asynchronous submissions.
- Use toFileTreeRows from the file-tree entry for static trees. FileBrowser reads the initial directory path once per mount.
- Use FileBrowser for permissions and ConsoleActivationPanel for activation. The tree owns its loading indicator. A selectable scope requires onSelectionChange.

## TypeScript editor support

Hover over a component for a TSX example and its imports. Public CSS paths support `noUncheckedSideEffectImports` without an ambient CSS wildcard. For managed chat, type the service as `ConsoleChatService` from `@openviking/react/modules/console` and keep the same instance across renders. For host-owned chat, omit that service. Root HTML props cover layout, identity, accessibility, focus and keyboard events. Use a wrapper for other native events. Use `onDraftChange` for text edits and `CommandConsole.onSubmit` to execute commands.

## Standalone styles

Load the host's Arco theme once and import one stylesheet for the surface you render. For a standalone activation panel use:

```tsx
import { ConsoleActivationPanel } from '@openviking/react/modules/console';
import '@openviking/react/modules/console/activation-card/style.css';
```

The full Console already includes this panel. VikingBot and Console include the schedule form and its popups. Import the interaction stylesheet only when rendering the form on its own. FilePreview includes the common document formats. CAD and 3D belong to the host's full viewer.

Production builds prune retired component and block entry bundles using `exports`. After an entry migration, pack from a clean `dist` and verify the JavaScript, types and styles in the archive.

Pass `rows` to FileTree. Use `FileBrowser` for a toolbar and preview. For host-controlled scope choices, pass `levels`.

Use `VikingBot` with `messages` for a transcript. Add `onSend` for a local draft. Use `VikingBotComposer` with `value` and `onChange` for a controlled editor and `files` for attachments. Import standalone forms and their types from `@openviking/react/components/viking-bot/interaction`. Use `Console` for managed chat.

### File browser selection and drafts

Use `defaultUri` for a starting resource or pair `uri` with `onNavigate` for routing. Pass `null` to clear a controlled selection. Persist the complete `onExpansionSnapshotChange` value per account and root. Supply it as `defaultExpansion` or pass an initial directory path. Store selectedUri with the snapshot to distinguish new links from a restored selection.

`confirmResourceLeave` covers resource, dashboard and preview tab changes. Read `ref.current?.getEditor()` inside a save shortcut or draft recovery handler. Menu renderers must stay pure. Use the built-in `agentConnect` drawer or the host's `slots.connectAgent` flow.


`onNavigate` receives a single intent. Commit `intent.uri` only for `row` and `resource`. Keep the view on `reselect`. Handle `missing` only if the controlled selection still targets that file. Only `row` and `reselect` carry an entry. Pass preview regions through `slots`. Use `previewActions.exportPackEnabled` to offer directory exports. To hide denied rows without enabling grant management, pass `acl={{ enabled: false, deniedEntries: 'hide' }}`.

## Directory selection and console mode

Use `customOption.directoryPicker` on VikingBotInteraction or use FileTree for a standalone tree. Pair `Console.mode` with `onModeChange`. For an initial mode use `defaultMode`.

## Console integration

Use `<Console />` under your Provider. For a terminal only, pass `modes={['command']}`. Choose either `chatOptions.service` for managed chat or `conversation.messages` for a host transcript. Observe shortcuts with `chatOptions.onQuickInputUsed`. Use TaskNoticeHandleContext under TaskNoticeCenter for host-managed progress.

With `chatOptions.service`, call `onAccepted` when the service confirms receipt before the first event. If the stream cannot determine whether the message reached the service, throw an `Error` with `code: "BOT_DELIVERY_UNKNOWN"`. Console keeps the history and skips automatic replay of the entire batch, including earlier inputs, attachments and references.

When selecting a Skill upload directory, use the arrow keys to move between options and Enter to confirm. Escape closes the list and returns focus to the field without closing the upload dialog.
