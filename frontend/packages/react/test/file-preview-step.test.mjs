import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withBundledPreview } from './helpers/bundled-preview.mjs';

test('explicit fileType=text previews a .stp file as text', async () => {
  await withBundledPreview(
    'file-preview-step',
    async ({ window }) => {
      const { document } = window;
      const deadline = Date.now() + 5000;
      while (
        !document.body.textContent?.includes('ISO-10303-21;') &&
        Date.now() < deadline
      ) {
        await delay(20);
      }
      assert.match(document.body.textContent ?? '', /ISO-10303-21;/);
      assert.equal(document.querySelector('[data-fallback="step"]'), null);
    },
    '?mode=explicit-text',
  );
});

test('unspecified fileType with string STEP content falls back to unsupported state', async () => {
  await withBundledPreview(
    'file-preview-step',
    async ({ window }) => {
      const { document } = window;
      const deadline = Date.now() + 5000;
      while (
        !document.querySelector('[data-fallback="step"]') &&
        Date.now() < deadline
      ) {
        await delay(20);
      }
      assert.ok(document.querySelector('[data-fallback="step"]'));
      assert.doesNotMatch(document.body.textContent ?? '', /ISO-10303-21/);
    },
    '?mode=string-fallback',
  );
});

test('binary STEP file routes to built-in 3D preview and falls back cleanly without WebGL', async () => {
  await withBundledPreview(
    'file-preview-step',
    async ({ window }) => {
      const { document } = window;
      const deadline = Date.now() + 5000;
      while (
        !document.querySelector('[data-download-reason]') &&
        Date.now() < deadline
      ) {
        await delay(20);
      }
      const el = document.querySelector('[data-download-reason]');
      assert.equal(
        el?.getAttribute('data-download-reason'),
        'webgl-unavailable',
      );
      assert.equal(document.querySelector('[data-fallback="step"]'), null);
      assert.doesNotMatch(document.body.textContent ?? '', /ISO-10303-21/);
    },
    '?mode=binary',
  );
});
