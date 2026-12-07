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
    // Ark's file viewer is loaded from the sibling frontend workspace.
    // Keep its optimized dependencies on the same React runtime as Studio.
    dedupe: ['react', 'react-dom'],
    alias: {
      react: fileURLToPath(new URL('./node_modules/react', import.meta.url)),
      'react-dom': fileURLToPath(
        new URL('./node_modules/react-dom', import.meta.url),
      ),
    },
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
      deps: { inline: [/@ark-design\/ui/, /@arco-design\/web-react/] },
    },
    alias: [
      {
        find: /^@arco-design\/web-react$/,
        replacement: new URL(
          '../frontend/node_modules/@arco-design/web-react/es/index.js',
          import.meta.url,
        ).pathname,
      },
      {
        // Load icons through Vite so they use Studio's React runtime in tests.
        find: /^@arco-design\/web-react\/icon(?:\/index\.js)?$/,
        replacement: new URL(
          '../frontend/node_modules/@arco-design/web-react/icon/index.es.js',
          import.meta.url,
        ).pathname,
      },
    ],
  },
})

export default config
