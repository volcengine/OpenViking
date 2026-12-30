import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withBundledPreview } from './helpers/bundled-preview.mjs';

test('published FilePreview falls back for STEP even with text/plain and mixed case', async () => {
  await withBundledPreview('file-preview-step', async ({ window }) => {
    const { document } = window;
    const deadline = Date.now() + 5000;
    while (
      !document.querySelector('[data-fallback="step"]') &&
      Date.now() < deadline
    ) {
      await delay(20);
    }
    assert.ok(document.querySelector('[data-fallback="step"]'));
    assert.equal(document.querySelector('canvas'), null);
    assert.doesNotMatch(document.body.textContent, /ISO-10303-21/);
  });
});
