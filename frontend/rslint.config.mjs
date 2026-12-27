import {
  defineConfig,
  globalIgnores,
  globals,
  js,
  jsxA11yPlugin,
  reactHooksPlugin,
  reactPlugin,
  ts,
} from '@rslint/core';

import propsContracts from './rslint-plugins/props-contracts.mjs';

export default defineConfig([
  globalIgnores([
    '**/dist/**',
    '**/doc_build/**',
    '**/.rspress/**',
    '**/.rspress-cache/**',
    'packages/agentic-ui/**',
  ]),
  js.configs.recommended,
  ...ts.configs.recommendedTypeChecked,
  {
    rules: {
      'max-lines': [
        'error',
        { max: 200, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  {
    // 文档示例以数据为主：一棵示例树、它的渲染、演示用的产品图标和少量样式
    // 都放在同一个文件里，而 rspress 的虚拟 demo 只打包入口文件、无法解析
    // 相对导入的兄弟模块。上限放宽到 1000 行，仍保留限制以免示例无限膨胀。
    files: ['docs/docs/_demos/**/*.tsx'],
    rules: {
      'max-lines': [
        'error',
        { max: 1000, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      parserOptions: {
        project: [
          './packages/react/tsconfig.json',
          './packages/react/tsconfig.config.json',
          './docs/tsconfig.json',
        ],
      },
    },
  },
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: { globals: globals.node },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: [
      'packages/react/src/{components,modules}/**/types.ts',
      'packages/react/src/{client/provider,theme/theme-provider,icons/index,icons/viking-bot-icons}.tsx',
      'packages/react/src/shared/{error-content/types.ts,primitives/notification/stacked-notification.tsx}',
      'packages/react/src/components/{scope-selector/scope-option-list,middle-ellipsis-path/middle-ellipsis-path,viking-bot/session-actions}.tsx',
      'packages/react/src/components/file-preview/viewer-types.ts',
      'packages/react/src/components/viking-bot/capabilities.ts',
      'packages/react/src/modules/{file-browser/acl/acl-modal,console/activation-card/*,console/task-notice-center,console/console-skeleton}.tsx',
      'packages/react/src/modules/file-browser/preview-types.ts',
    ],
    ignores: ['packages/react/src/components/file-browser-action-bar/**'],
    plugins: { 'ov-ui': propsContracts },
    rules: {
      'ov-ui/props-order': 'error',
      'ov-ui/props-boolean': 'error',
      'ov-ui/props-controlled': 'error',
      'ov-ui/props-slots': 'error',
      'ov-ui/props-naming': 'error',
    },
  },
  reactPlugin.configs.recommended,
  reactHooksPlugin.configs.recommended,
  jsxA11yPlugin.configs.recommended,

  {
    files: ['**/*.{jsx,tsx}'],
    rules: {
      // TypeScript props and the automatic JSX runtime replace these checks.
      'react/prop-types': 'off',
      'react/react-in-jsx-scope': 'off',
    },
  },
  {
    files: ['packages/react/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@arco-design/web-react',
              importNames: ['Notification'],
              message:
                '严禁使用 Arco Notification，请统一使用自研共享堆叠通知组件（StackedNotification / primitives/notification）。',
            },
          ],
          patterns: [
            {
              group: [
                '@arco-design/web-react/*/Notification*',
                '@arco-design/web-react/Notification*',
              ],
              message:
                '严禁使用 Arco Notification，请统一使用自研共享堆叠通知组件。',
            },
          ],
        },
      ],
    },
  },
]);
