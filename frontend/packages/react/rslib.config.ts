import { readFileSync } from 'node:fs';
import { pluginLess } from '@rsbuild/plugin-less';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginSvgr } from '@rsbuild/plugin-svgr';
import { defineConfig } from '@rslib/core';

const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

export default defineConfig({
  source: { define: { __OV_UI_VERSION__: JSON.stringify(version) } },
  lib: [
    {
      id: 'javascript',
      format: 'esm',
      dts: true,
      source: {
        entry: {
          index: './src/index.ts',
          i18n: './src/i18n/index.ts',
          theme: './src/theme/index.ts',
          'components/context-picker':
            './src/components/context-picker/index.ts',
          'components/directory-tour':
            './src/components/directory-tour/index.ts',
          icons: './src/icons/index.tsx',
          client: './src/client/index.ts',
          'components/auth/invitation-confirmation':
            './src/components/auth/invitation-confirmation/index.ts',
          'components/auth/login-method-selector':
            './src/components/auth/login-method-selector/index.ts',
          'components/auth/password-setup-form':
            './src/components/auth/password-setup-form/index.ts',
          'components/auth/password-reset-request-form':
            './src/components/auth/password-reset-request-form/index.ts',
          'components/auth/api-key-login-form':
            './src/components/auth/api-key-login-form/index.ts',
          'components/auth/email-login-form':
            './src/components/auth/email-login-form/index.ts',
          'modules/scope-cascade': './src/modules/scope-cascade/index.ts',
          'components/file-tree': './src/components/file-tree/index.ts',
          'components/middle-ellipsis-path':
            './src/components/middle-ellipsis-path/index.ts',
          'components/user-avatar': './src/components/user-avatar/index.ts',
          'components/file-preview': './src/components/file-preview/index.ts',
          'components/file-browser-action-bar':
            './src/components/file-browser-action-bar/index.ts',
          'components/command-console':
            './src/components/command-console/index.ts',
          'components/scope-switcher':
            './src/components/scope-switcher/index.ts',
          'components/agent-connect': './src/components/agent-connect/index.ts',
          'components/viking-bot': './src/components/viking-bot/index.ts',
          'components/viking-bot/interaction':
            './src/components/viking-bot/interaction/index.ts',
          'modules/file-browser': './src/modules/file-browser/index.ts',
          'modules/file-browser/wiki-metadata':
            './src/modules/file-browser/wiki-metadata.ts',
          'components/wiki-dashboard':
            './src/components/wiki-dashboard/index.ts',
          'components/experience-dashboard':
            './src/components/experience-dashboard/index.ts',
          'modules/console': './src/modules/console/index.ts',
          'modules/console/stacked-notification':
            './src/modules/console/workbench-task-notice-stack.tsx',
        },
      },
      // Small shared bitmaps travel with each public entry; consumers need no extra asset setup.
      output: {
        copy: [
          {
            from: '../agentic-ui/src/components/file-viewer/adapters/pdf/assets/licenses',
            to: 'licenses/pdf',
          },
        ],
        emitCss: false,
        dataUriLimit: { image: 64 * 1024 },
        // Normalize the CommonJS default once for consistent consumer interop.
        // React and ReactDOM remain external peer dependencies.
        autoExternal: {
          exclude: [
            'react-focus-lock',
            'xlsx',
            /^@openviking\/agentic-ui(\/.*)?$/,
          ],
        },
      },
      tools: {
        rspack: {
          optimization: { splitChunks: { chunks: 'all', minSize: 0 } },
        },
      },
    },
    // Docs chrome is private and must not become a shared entry of the SDK graph.
    {
      id: 'docs-controls',
      format: 'esm',
      dts: { distPath: './dist/docs' },
      source: {
        entry: {
          'client/analytics/events': './src/client/analytics/events.ts',
        },
      },
      output: { distPath: { root: './dist/docs' }, emitCss: true },
    },
    // Build each stylesheet independently so every public CSS entry is complete.
    ...Object.entries({
      style: [
        './src/components/file-preview/agentic-styles.less',
        './src/components/viking-bot/agentic-styles.less',
        './src/style.css',
      ],
      'components/context-picker/style':
        './src/components/context-picker/style.css',
      'components/directory-tour/style':
        './src/components/directory-tour/style.css',

      'components/auth/invitation-confirmation/style':
        './src/components/auth/invitation-confirmation/style.css',
      'components/auth/login-method-selector/style':
        './src/components/auth/login-method-selector/style.css',
      'components/auth/password-setup-form/style':
        './src/components/auth/password-setup-form/style.css',
      'components/auth/password-reset-request-form/style':
        './src/components/auth/password-reset-request-form/style.css',
      'components/auth/api-key-login-form/style':
        './src/components/auth/api-key-login-form/style.css',
      'components/auth/email-login-form/style':
        './src/components/auth/email-login-form/style.css',
      'modules/scope-cascade/style': './src/modules/scope-cascade/style.css',
      'components/style': [
        './src/components/file-preview/agentic-styles.less',
        './src/components/viking-bot/agentic-styles.less',
        './src/components/style.css',
      ],
      'components/file-tree/style': './src/components/file-tree/style.css',
      'components/middle-ellipsis-path/style':
        './src/components/middle-ellipsis-path/style.css',
      'components/user-avatar/style': './src/components/user-avatar/style.css',
      'components/file-preview/style': [
        './src/components/file-preview/agentic-styles.less',
        './src/components/file-preview/style.css',
      ],
      'components/file-browser-action-bar/style':
        './src/components/file-browser-action-bar/style.css',
      'components/command-console/style':
        './src/components/command-console/style.css',
      'components/scope-switcher/style':
        './src/components/scope-switcher/style.css',
      'components/agent-connect/style':
        './src/components/agent-connect/style.css',
      'components/viking-bot/style': [
        './src/components/viking-bot/agentic-styles.less',
        './src/components/viking-bot/style.css',
      ],
      'components/viking-bot/interaction/style':
        './src/components/viking-bot/interaction/style.css',
      'modules/style': [
        './src/components/file-preview/agentic-styles.less',
        './src/components/viking-bot/agentic-styles.less',
        './src/modules/style.css',
      ],
      'modules/file-browser/style': [
        './src/components/file-preview/agentic-styles.less',
        './src/modules/file-browser/style.css',
      ],
      'components/wiki-dashboard/style':
        './src/components/wiki-dashboard/style.css',
      'components/experience-dashboard/style':
        './src/components/experience-dashboard/style.css',
      'modules/console/style': [
        './src/components/file-preview/agentic-styles.less',
        './src/components/viking-bot/agentic-styles.less',
        './src/modules/console/style.css',
      ],
      'modules/console/stacked-notification/style':
        './src/modules/console/stacked-notification/style.css',
    }).map(([name, entry]) => ({
      id: name.replaceAll('/', '-'),
      format: 'esm' as const,
      dts: false,
      source: { entry: { [name]: entry } },
    })),
  ],
  output: {
    target: 'web',
    // 默认的 `'auto'` 会在每次构建前清空 `dist/`，重建期间产物短暂消失。文档站的
    // dev server 正盯着这个目录，一旦在那几毫秒里解析模块就会报「找不到模块」，
    // 且文件回来后不会自动恢复。产物文件名稳定、就地覆盖，因此这里不清空；需要
    // 干净构建时用 `npm run clean:lib`。
    //
    // The default `'auto'` empties `dist/` before every build, so the output is
    // briefly absent while it rebuilds. The docs dev server watches that
    // directory and fails with "module not found" if it resolves during those
    // milliseconds, without recovering once the file returns. Output names are
    // stable and overwritten in place, so skip the clean; use `npm run clean:lib`
    // when a from-scratch build is needed.
    cleanDistPath: false,
  },
  plugins: [
    pluginReact(),
    pluginSvgr({ mixedImport: true }),
    pluginLess({
      lessLoaderOptions: {
        lessOptions: {
          math: 'parens-division',
        },
      },
    }),
  ],
});
