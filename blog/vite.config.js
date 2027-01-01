import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { ViteImageOptimizer } from 'vite-plugin-image-optimizer';

export default defineConfig({
  plugins: [
    {
      name: 'preference-bootstrap',
      transformIndexHtml(html) {
        const source = (file) => readFileSync(new URL(file, import.meta.url), 'utf8').replace('export function', 'function');
        return html
          .replace('/* __LANGUAGE_BOOTSTRAP__ */', () => source('./src/language-preference.js'))
          .replace('/* __THEME_BOOTSTRAP__ */', () => source('./src/theme-preference.js'));
      },
    },
    react(),
    ViteImageOptimizer({
      // Keep the small, versioned brand card lossless (including its SVG source).
      exclude: /og-openviking-blog[^/]*\.(png|svg)$/,
      png: { quality: 80 },
      jpeg: { quality: 80 },
    }),
  ],
  root: '.',
  build: {
    outDir: 'dist',
  },
});
