import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rsbuild } from '@rslib/core';
import { pluginReact } from '@rsbuild/plugin-react';
import { JSDOM, ResourceLoader } from 'jsdom';

/** Exercise lazy browser renderers through the bundled public preview entry. */
export async function withBundledPreview(
  fixture,
  run,
  searchOrConfig = '',
  { holdViewer = false } = {},
) {
  const search = typeof searchOrConfig === 'string' ? searchOrConfig : '';
  const config =
    searchOrConfig && typeof searchOrConfig === 'object' ? searchOrConfig : {};
  const output = await mkdtemp(join(tmpdir(), 'ov-preview-'));
  let dom;
  try {
    const builder = await rsbuild.createRsbuild({
      cwd: fileURLToPath(new URL('../../../..', import.meta.url)),
      rsbuildConfig: {
        mode: 'production',
        performance: { printFileSize: false, buildCache: false },
        source: {
          entry: { index: `./packages/react/test/fixtures/${fixture}.tsx` },
        },
        output: { distPath: { root: output }, cleanDistPath: false },
        ...config,
        plugins: [pluginReact(), ...(config.plugins ?? [])],
      },
    });
    await builder.build();
    dom = new JSDOM(await readFile(join(output, 'index.html'), 'utf8'), {
      url: `https://preview.test/${search}`,
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      resources: new (class extends ResourceLoader {
        fetch(url) {
          const { origin, pathname } = new URL(url);
          if (holdViewer && pathname.startsWith('/static/js/async/')) {
            const pending = new Promise(() => {});
            pending.abort = () => {};
            return pending;
          }
          return origin === 'https://preview.test' &&
            pathname.startsWith('/static/js/')
            ? super.fetch(pathToFileURL(join(output, pathname)).href)
            : null;
        }
      })(),
      beforeParse(window) {
        window.TextEncoder = class extends TextEncoder {
          encode(text) {
            return window.Uint8Array.from(super.encode(text));
          }
        };
        window.TextDecoder = TextDecoder;
        window.structuredClone = structuredClone;
        window.Blob = Blob;
        window.File = File;
        window.Response = Response;
        window.fetch = (input) =>
          Promise.reject(new Error(`Unexpected browser fetch: ${input}`));
        window.CSS = { escape: (value) => value };
        window.HTMLElement.prototype.scrollIntoView = () => {};
        window.ResizeObserver = class {
          observe() {}
          unobserve() {}
          disconnect() {}
        };
        window.matchMedia = () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        });
      },
    });
    return await run(dom);
  } finally {
    dom?.window.close();
    await rm(output, { recursive: true, force: true });
  }
}
