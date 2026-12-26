import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RsbuildPlugin } from '@rsbuild/core';
import { generateDocsVectorsIfChanged } from './docs-vector-generator';
import { generateVectorsIfChanged } from './icons-vector-generator';

const WASM_ROUTE_PREFIX = '/ui/ort-wasm/';
const WASM_FILE_PATTERN = /^ort-wasm-[a-z0-9.-]+\.(?:mjs|wasm)$/;

const require = createRequire(import.meta.url);

function resolveOrtDistDir(): string | null {
  try {
    return dirname(require.resolve('onnxruntime-web'));
  } catch {
    return null;
  }
}

export function pluginIconsSemantic(): RsbuildPlugin {
  return {
    name: 'ov-docs-icons-semantic',
    setup(api) {
      const docsRoot = fileURLToPath(new URL('..', import.meta.url));
      const vectorsPath = join(docsRoot, 'docs/_demos/icons-vectors.json');
      const ortDistDir = resolveOrtDistDir();

      api.onBeforeStartDevServer(async () => {
        await generateVectorsIfChanged(vectorsPath);
        await generateDocsVectorsIfChanged(docsRoot);
      });
      api.onBeforeBuild(async () => {
        await generateVectorsIfChanged(vectorsPath);
        await generateDocsVectorsIfChanged(docsRoot);
      });

      api.modifyRsbuildConfig((config) => {
        if (!ortDistDir) return config;
        const raw = config.dev?.setupMiddlewares;
        const setupMiddlewares = Array.isArray(raw) ? raw : raw ? [raw] : [];
        config.dev = {
          ...config.dev,
          setupMiddlewares: [
            ...setupMiddlewares,
            (middlewares) => {
              middlewares.unshift((req, res, next) => {
                const urlPath = (req.url ?? '').split('?')[0] ?? '';
                if (!urlPath.startsWith(WASM_ROUTE_PREFIX)) return next();
                const fileName = urlPath.slice(WASM_ROUTE_PREFIX.length);
                if (!WASM_FILE_PATTERN.test(fileName)) {
                  return next();
                }
                const fullPath = join(ortDistDir, fileName);
                if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
                  return next();
                }
                res.setHeader(
                  'Content-Type',
                  fileName.endsWith('.wasm')
                    ? 'application/wasm'
                    : 'text/javascript; charset=utf-8',
                );
                res.setHeader(
                  'Cache-Control',
                  'public, max-age=31536000, immutable',
                );
                res.end(readFileSync(fullPath));
              });
            },
          ],
        };
        return config;
      });

      api.onAfterBuild(() => {
        if (!ortDistDir) return;
        const outDir = api.context.distPath || join(docsRoot, 'doc_build');
        const targetDir = join(outDir, 'ort-wasm');
        mkdirSync(targetDir, { recursive: true });
        for (const fileName of readdirSync(ortDistDir)) {
          if (!WASM_FILE_PATTERN.test(fileName)) continue;
          copyFileSync(join(ortDistDir, fileName), join(targetDir, fileName));
        }
      });
    },
  };
}
