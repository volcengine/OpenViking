import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { linkTestNodeModules, runFrontendTests } from './test-process.mjs';

// The build toolchain is declared by packages/react. Resolve it from there so the
// script also runs under pnpm's strict node_modules, where nothing is hoisted.
const requireFromReact = createRequire(
  fileURLToPath(new URL('../packages/react/package.json', import.meta.url)),
);
const { createRslib } = await import(requireFromReact.resolve('@rslib/core'));
const { pluginReact } = await import(
  requireFromReact.resolve('@rsbuild/plugin-react')
);
const { pluginSvgr } = await import(
  requireFromReact.resolve('@rsbuild/plugin-svgr')
);

// Test private orchestration without adding exports to the published package.
const root = fileURLToPath(new URL('../', import.meta.url));
const output = await mkdtemp(join(tmpdir(), 'ov-ui-private-tests-'));
try {
  const builder = await createRslib({
    cwd: join(root, 'packages/react'),
    config: {
      lib: [
        {
          format: 'esm',
          dts: false,
          source: {
            entry: {
              monitoring: './test/fixtures/monitoring.tsx',
              'preview-links': './src/modules/file-browser/preview-links.ts',
              'overview-links': './src/shared/markdown/overview-links.ts',
              'wiki-codec': './src/modules/file-browser/wiki-metadata-codec.ts',
              'tree-info': './test/fixtures/tree-info.ts',
              'error-boundary':
                './src/shared/error-boundary/error-boundary.tsx',
              'lazy-content': './src/shared/lazy-content.tsx',
              'browser-tree-pane':
                './src/modules/file-browser/file-browser-tree-pane.tsx',
              'browser-preview-pane':
                './src/modules/file-browser/file-browser-preview-pane.tsx',
              'browser-search':
                './src/modules/file-browser/file-browser-search.tsx',
              'browser-search-results':
                './src/modules/file-browser/file-browser-search-results.tsx',
              'fs-tree': './src/modules/file-browser/use-fs-tree.ts',
              'fs-page': './src/shared/directory-tree/fs-page.ts',
              'directory-rows': './src/shared/directory-tree/rows.ts',
              'directory-row-view':
                './src/shared/directory-tree/use-directory-rows.ts',
              'browser-preview-model': './src/modules/file-browser/fs-model.ts',
              'scope-page':
                './src/modules/file-browser/use-search-scope-page.ts',
              'query-runtime': './src/client/query-client.tsx',
              'fs-search': './src/modules/file-browser/use-fs-search.ts',
              'browser-labels':
                './src/modules/file-browser/file-browser-labels.ts',
              'ui-i18n': './src/i18n/index.ts',
              'agent-connect-instructions':
                './src/components/agent-connect/agent-connect-instructions.ts',
              'console-copy': './src/modules/console/labels.ts',
              'console-record-time':
                './src/components/command-console/command-console-record-time.tsx',
              'console-record-labels':
                './src/components/command-console/command-console-labels.ts',
              'console-quick-inputs':
                './src/modules/console/compile-quick-inputs.tsx',
              'ui-locale-context': './src/shared/locale-context.tsx',
              clipboard: './src/shared/clipboard.ts',
              modal: './src/shared/feedback/scoped-modal.tsx',
              'breadcrumb-menu':
                './src/components/file-preview/file-preview-breadcrumb-menu.tsx',
              'browser-entries':
                './src/components/file-browser-action-bar/file-browser-action-bar.tsx',
              'file-browser': './src/modules/file-browser/use-file-browser.ts',
              console: './src/modules/console/use-console.ts',
              'task-context': './src/shared/task-tracking/context.tsx',
              'task-tracker': './src/shared/task-tracking/tracker.ts',
              'task-references':
                './src/shared/task-tracking/read-references.ts',
              'bot-chat-hook':
                './src/modules/console/chat/use-viking-bot-chat.ts',
              'bot-chat': './src/modules/console/chat/chat-controller.ts',
              'latest-memory-commit-turn':
                './src/modules/console/chat/latest-memory-commit-turn.ts',
              'bot-sessions':
                './src/modules/console/chat/sessions-controller.ts',
              'bot-aggregate': './src/modules/console/chat/aggregate.ts',
              'bot-events': './src/modules/console/chat/native-events.ts',
              'bot-client': './src/client/client.ts',
              'bot-service': './src/modules/console/chat/native-service.ts',
              'bot-submit': './src/components/viking-bot/composer-controls.tsx',
              'bot-composer-tools':
                './test/fixtures/viking-bot-composer-tools.ts',
              'bot-composer-events':
                './src/components/viking-bot/composer-events.ts',
              'bot-message-debug': './test/fixtures/viking-bot-debug.ts',
              'bot-message-groups':
                './src/components/viking-bot/message-groups.ts',
              'bot-markdown-links':
                './src/components/viking-bot/markdown-links.ts',
              'console-hitl-protocol': './src/modules/console/hitl/protocol.ts',
              'console-hitl-summary': './src/modules/console/hitl/summary.ts',
              'console-hitl-fields': './src/modules/console/hitl/fields.tsx',
              'viking-bot-interaction':
                './src/components/viking-bot/interaction/index.ts',
              'console-native-input':
                './src/modules/console/chat/native-input.ts',
              'console-draft-parts':
                './src/modules/console/chat/draft-parts.ts',
              'query-resources':
                './test/fixtures/viking-bot-query-resources.ts',
              'console-bot-message':
                './src/modules/console/chat/viking-bot-message.ts',
              'console-native-messages':
                './src/modules/console/chat/native-messages.ts',
              'console-mention-search':
                './src/modules/console/mention-search.ts',
              'console-conversation':
                './src/modules/console/use-conversation.tsx',
              'console-bot-activation':
                './src/modules/console/use-bot-activation.ts',
              'console-overlays': './test/fixtures/console-overlays.tsx',
              provider: './src/client/provider.tsx',
              'request-errors': './src/client/error-events.ts',
              'observe-errors': './src/client/observe-errors.ts',
              'error-feedback': './src/shared/feedback/error-notification.tsx',
              'notification-scope':
                './src/shared/feedback/notification-scope.tsx',
              'reference-picker':
                './src/components/viking-bot/reference-picker.tsx',
              'reference-tags':
                './src/components/viking-bot/composer-reference-tags.tsx',
              'resource-link': './src/shared/resource-link/resource-link.tsx',
              'wiki-view':
                './src/modules/file-browser/wiki-dashboard/wiki-dashboard.tsx',
              'session-actions':
                './src/components/viking-bot/session-actions.tsx',
              'confirmation-interaction':
                './src/components/viking-bot/confirmation/viking-bot-confirmation.tsx',
              'wiki-pane': './src/modules/file-browser/wiki-dashboard-pane.tsx',
              'wiki-conflicts': './src/modules/file-browser/wiki-conflicts.ts',
              'wiki-manual-conflict-save':
                './src/modules/file-browser/wiki-manual-conflict-save.ts',
              'private-picker': './src/components/context-picker/index.ts',
              'experience-view': './src/modules/experience-dashboard/index.ts',
              'experience-content':
                './src/modules/experience-dashboard/experience-dashboard-content.tsx',
              'experience-pane':
                './src/modules/experience-dashboard/experience-dashboard-pane.tsx',
            },
          },
          tools: {
            rspack: {
              optimization: { splitChunks: { chunks: 'all', minSize: 0 } },
            },
          },
        },
      ],
      plugins: [pluginReact(), pluginSvgr({ mixedImport: true })],
      performance: { buildCache: false },
      output: {
        target: 'node',
        emitCss: false,
        distPath: { root: output },
        dataUriLimit: { image: 64 * 1024 },
      },
    },
  });
  await builder.build();
  await writeFile(join(output, 'package.json'), '{"type":"module"}');
  await linkTestNodeModules(root, output);
  process.exitCode = await runFrontendTests(
    root,
    output,
    process.argv.slice(2),
  );
} finally {
  await rm(output, { recursive: true, force: true });
}
