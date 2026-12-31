import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { withBundledPreview } from './helpers/bundled-preview.mjs';

const loading = (document) =>
  document.querySelector('.ov-file-preview__layers-loading');
const layers = (document) => [
  ...document.querySelectorAll('.ov-file-preview__layer'),
];
const visibleText = (document) =>
  layers(document).find((layer) => !layer.hasAttribute('aria-hidden'))
    ?.textContent ?? '';
const level = (document, key) =>
  [...document.querySelectorAll('.ov-file-preview__levels [role="tab"]')].find(
    (button) => button.textContent === key,
  );

async function waitFor(check, message) {
  const deadline = Date.now() + 4000;
  do {
    if (check()) return;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(message);
}

function assertPathControls(path, name) {
  assert.equal(path.getAttribute('aria-hidden'), null);
  assert.equal(path.querySelector('[aria-current="page"]')?.textContent, name);
  assert.ok(path.querySelector('button[title="viking://resources/deep"]'));
  assert.ok(path.querySelector('button[aria-label="Copy path"]'));
}

test('file and directory paths are available when the default toolbar is hidden', () =>
  withBundledPreview(
    'file-preview-transition',
    async ({ window }) => {
      const paths = () =>
        window.document.querySelectorAll('.ov-file-preview__path-row');
      await waitFor(() => paths().length === 2, 'both paths should render');
      assertPathControls(paths()[0], 'pending.md');
      assertPathControls(paths()[1], 'pending');
    },
    '?case=no-actions',
    { holdViewer: true },
  ));

test('the path stays available while editing loads and after its read fails', () =>
  withBundledPreview(
    'file-preview-transition',
    async ({ window }) => {
      const { document } = window;
      const edit = () => document.querySelector('button[aria-label="Edit"]');
      const path = () => document.querySelector('.ov-file-preview__path-row');
      await waitFor(edit, 'the Edit button should render');
      assert.equal(path().getAttribute('aria-hidden'), 'true');
      edit().click();
      await waitFor(
        () => window.__rejectEdit && edit().disabled,
        'editing should wait for the source to load',
      );
      assertPathControls(path(), 'pending.md');
      window.__rejectEdit();
      await waitFor(
        () => document.querySelector('[role="alert"]'),
        'the read failure should render',
      );
      assertPathControls(path(), 'pending.md');
    },
    '?case=edit-load',
    { holdViewer: true },
  ));

test('a large-file confirmation replaces the old preview and reveals its path controls', () =>
  withBundledPreview(
    'file-preview-transition',
    async ({ window }) => {
      const { document } = window;
      const button = (label) =>
        [...document.querySelectorAll('button')].find(
          (node) => node.textContent === label,
        );
      const path = () => document.querySelector('.ov-file-preview__path-row');
      const confirmation = () => button('Continue preview');
      await waitFor(
        () =>
          level(document, 'L1') && path()?.getAttribute('aria-hidden') === null,
        'the initial file should show its path',
      );
      level(document, 'L1').click();
      await waitFor(
        () =>
          confirmation()
            ?.closest('.ov-file-preview__layer')
            ?.getAttribute('aria-hidden') === null,
        'the confirmation should come to the foreground',
      );
      assertPathControls(path(), 'large.md');
      assert.equal(confirmation().disabled, false);
      confirmation().click();
      await waitFor(() => !confirmation(), 'the confirmation should close');
      await waitFor(
        () => document.querySelector('h1')?.textContent === 'Large file',
        'the large file should render',
      );
      assertPathControls(path(), 'large.md');
    },
    '?case=confirm',
  ));

test('returning to the visible level cancels the loading transition', () =>
  withBundledPreview(
    'file-preview-transition',
    async ({ window }) => {
      const { document } = window;
      await waitFor(
        () => visibleText(document).includes('A body'),
        'the initial level did not finish loading',
      );

      level(document, 'L1').click();
      await waitFor(() => loading(document), 'loading overlay did not appear');
      level(document, 'L0').click();

      await waitFor(
        () => !loading(document) && layers(document).length === 1,
        'the loading overlay and pending preview should disappear',
      );
      assert.match(visibleText(document), /A body/);
    },
    '?case=cancel',
  ));

test('a late preview replaces its placeholder and stays visible until the next level loads', () =>
  withBundledPreview(
    'file-preview-transition',
    async ({ window }) => {
      const { document } = window;
      await waitFor(
        () => visibleText(document).includes('A body'),
        'the initial level did not finish loading',
      );

      level(document, 'L1').click();
      await waitFor(() => loading(document), 'loading overlay did not appear');
      window.__setBReady();
      await waitFor(
        () => !loading(document) && visibleText(document).includes('B body'),
        'the loaded body should replace its placeholder',
      );

      level(document, 'L2').click();
      await waitFor(() => loading(document), 'loading overlay did not appear');
      assert.match(visibleText(document), /B body/);
      window.__setCReady();
      await waitFor(() => {
        const text = visibleText(document);
        assert.match(text, /B body|C body/);
        return text.includes('C body');
      }, 'the next level did not finish loading');
      assert.equal(layers(document).length, 1);
    },
    '?case=snapshot',
  ));
