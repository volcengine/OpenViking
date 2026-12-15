import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) =>
  readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const { exports: entries } = JSON.parse(read('package.json'));
const css = new Map(
  Object.entries(entries)
    .filter(([key]) => key.endsWith('.css'))
    .map(([key, entry]) => [key.slice(2), read(entry.default)]),
);

test('each published stylesheet is compiled CSS with scoped editor nodes', () => {
  const invalid =
    /@agentic-|@\{agentic-|&-[a-z]|(?:^|})\s*\.node-(?:media|longText|link)TagSlot\b/m;
  for (const [name, style] of css) {
    const definitions = new Set(
      [...style.matchAll(/(--ov-ui-[\w-]+-default)\s*:/g)].map(
        (match) => match[1],
      ),
    );
    const required = [
      ...style.matchAll(/var\(\s*(--ov-ui-[\w-]+-default)\s*\)/g),
    ].map((match) => match[1]);
    assert.deepEqual(
      [...new Set(required.filter((token) => !definitions.has(token)))],
      [],
      name,
    );
    assert.ok(style.trim().length && !invalid.test(style), name);
    assert.ok(!/ark-agentic-file-viewer-(?:cad|3d)\b/.test(style), name);
    assert.ok(
      (style.match(/--ov-ui-tour-shadow-default\s*:/g) ?? []).length <= 1,
      name,
    );
  }
});

const chat = [
  'style.css',
  'components/style.css',
  'modules/style.css',
  'components/viking-bot/style.css',
  'modules/console/style.css',
];
test('a standalone chat entry supplies its own loading animation', () => {
  for (const name of chat) {
    const style = css.get(name);
    assert.equal(
      style.match(/@keyframes\s+ark-agentic-spin\b/g)?.length,
      1,
      name,
    );
  }
});
test('all chat entries cover the schedule form, time popup and validation', () => {
  for (const name of [...chat, 'components/viking-bot/interaction/style.css']) {
    for (const selector of [
      'ov-form-field',
      'ov-form-field__error',
      'ov-radio',
      'ov-select__popover',
      'ov-time-picker__panel',
      'ov-viking-bot__schedule-mode.ov-radio--checked',
      'ov-viking-bot__schedule .ov-time-picker',
    ]) {
      assert.ok(
        css.get(name).includes('.' + selector + ' {'),
        name + ' / ' + selector,
      );
    }
  }
});
test('activation is self-contained and chat does not bundle the document viewer', () => {
  const panel = css.get('modules/console/activation-card/style.css');
  assert.ok(panel?.includes('.ov-console-activation {'));
  for (const root of [
    '.ov-console-activation',
    '.dark .ov-console-activation',
  ]) {
    assert.ok(
      panel.includes(root + ' {\n  --ov-ui-activation-preview-sky-default:'),
      root,
    );
  }
  assert.ok(!/ov-viking-bot__sender|ark-agentic-/.test(panel));
  assert.ok(
    !css
      .get('modules/console/style.css')
      .includes('ark-agentic-file-viewer-pdf'),
  );
  assert.ok(
    css
      .get('components/file-preview/style.css')
      .includes('ark-agentic-file-viewer-pdf'),
  );
});

test('FileBrowser supplies the native schedule choices and search options', () => {
  const files = css.get('modules/file-browser/style.css');
  assert.ok(
    /\.ov-file-browser-search__menu-item\[aria-selected=["']true["']\]/.test(
      files,
    ),
  );
  for (const selector of [
    '.ov-compile-schedule__choice.ov-radio--checked',
    '.ov-file-browser-search__menu-item.ov-select__option',
    '.ov-file-browser-search__menu .ov-select__check',
  ])
    assert.ok(files.includes(selector), selector);
});
