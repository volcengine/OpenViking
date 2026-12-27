/// <reference types="vitest/config" />

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { devtools } from '@tanstack/devtools-vite'
import tsconfigPaths from 'vite-tsconfig-paths'

import { tanstackRouter } from '@tanstack/router-plugin/vite'

import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const config = defineConfig({
  resolve: {
    // Shared UI lives in the sibling workspace and must use Studio's Arco and React instances.
    dedupe: ['@arco-design/web-react', 'react', 'react-dom'],
    alias: {
      '#legacy': fileURLToPath(new URL('./legacy', import.meta.url)),
      react: fileURLToPath(new URL('./node_modules/react', import.meta.url)),
      'react-dom': fileURLToPath(
        new URL('./node_modules/react-dom', import.meta.url),
      ),
    },
  },
  server: {
    // The provider catalog is imported from the docs, outside this project.
    fs: { allow: ['.', '../docs/images/providers'] },
  },
  optimizeDeps: {
    esbuildOptions: {
      plugins: [
        {
          name: 'studio-prism-grammar-order',
          setup(build) {
            // Prism grammars register on a shared global. CommonJS wrappers
            // preserve Ark's registration order when esbuild splits chunks.
            build.onLoad(
              { filter: /[/\\]prismjs[/\\]components[/\\]prism-[^/\\]+\.js$/ },
              async ({ path: filePath }) => ({
                contents: `${await readFile(filePath, 'utf8')}\nmodule.exports = {}\n`,
                loader: 'js',
              }),
            )
          },
        },
      ],
    },
  },
  plugins: [
    devtools(),
    tsconfigPaths({ projects: ['./tsconfig.json'] }),
    tailwindcss(),
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: true,
      routeFileIgnorePattern: '(resource-upload|task-model|route\\.test)\\.',
    }),
    viteReact(),
  ],
  test: {
    setupFiles: ['./src/test/setup.ts'],
    server: {
      deps: { inline: [/@arco-design\/web-react/] },
    },
    alias: [
      {
        find: /^@arco-design\/web-react$/,
        replacement: new URL(
          './node_modules/@arco-design/web-react/es/index.js',
          import.meta.url,
        ).pathname,
      },
      {
        // Load icons through Vite so they use Studio's React runtime in tests.
        find: /^@arco-design\/web-react\/icon(?:\/index\.js)?$/,
        replacement: new URL(
          './node_modules/@arco-design/web-react/icon/index.es.js',
          import.meta.url,
        ).pathname,
      },
    ],
  },
})

export default config
