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
    assert.ok(!/ark-agentic-file-viewer-cad\b/.test(style), name);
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
      'ov-viking-bot__schedule-mode.arco-radio-checked',
      'ov-viking-bot__schedule .ov-viking-bot__schedule-time',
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
  assert.ok(panel?.includes('--ov-ui-activation-preview-sky-default:'));
  assert.ok(panel?.includes(':root {'));
  assert.ok(panel?.includes('html.dark, .dark {'));
  assert.ok(!/ov-viking-bot__sender|ark-agentic-/.test(panel));
  assert.ok(
    !css
      .get('modules/console/style.css')
      .includes('ark-agentic-file-viewer-pdf'),
  );
  assert.ok(
    !css
      .get('modules/console/style.css')
      .includes('ark-agentic-file-viewer-3d'),
  );
  assert.ok(
    css
      .get('components/file-preview/style.css')
      .includes('ark-agentic-file-viewer-pdf'),
  );
  assert.ok(
    css
      .get('components/file-preview/style.css')
      .includes('ark-agentic-file-viewer-3d'),
  );
  assert.ok(
    css
      .get('modules/file-browser/style.css')
      .includes('ark-agentic-file-viewer-3d'),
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
    '.ov-compile-schedule__choice.arco-radio-checked',
    '.ov-file-browser-search__menu .ov-file-browser-search__menu-item',
    '.ov-file-browser-search__menu-check',
  ])
    assert.ok(files.includes(selector), selector);
});

test('aggregate stylesheets include every public component and module stylesheet', () => {
  const barrels = {
    components: read('src/components/style.css'),
    modules: read('src/modules/style.css'),
  };
  for (const key of Object.keys(entries)) {
    const match = /^\.\/(components|modules)\/([^/]+)\/style\.css$/.exec(key);
    if (!match) continue;
    assert.ok(
      barrels[match[1]].includes(`'./${match[2]}/style.css'`),
      `src/${match[1]}/style.css must import ${key}`,
    );
  }
  for (const aggregate of ['style.css', 'components/style.css']) {
    assert.ok(
      css.get(aggregate)?.includes('.ov-error-content__inline-card'),
      `${aggregate} must include ErrorContent styles`,
    );
  }
});

test('FilePreview level tabs and VikingBot history menu buttons keep borderless reset and alignment styles', () => {
  const preview = css.get('components/file-preview/style.css') ?? '';
  assert.match(
    preview,
    /\.ov-file-preview__levels\s*\{[^}]*padding-inline:\s*8px/,
    'file-preview console stylesheet must align level tabs with header padding',
  );
  const rules = [
    /\.ov-viking-bot__history-action:not\(\.arco-btn\)\s*\{([^}]*)\}/,
    /\.ov-viking-bot__history-action-item\s*\{([^}]*)\}/,
  ];
  for (const name of [
    'components/viking-bot/style.css',
    'modules/console/style.css',
  ]) {
    const style = css.get(name) ?? '';
    for (const pattern of rules) {
      const match = pattern.exec(style);
      assert.ok(match, `${name} missing rule ${pattern}`);
      assert.match(match[1], /\bborder:\s*0\b/, `${name} missing border: 0`);
      assert.match(
        match[1],
        /\bbackground:\s*(?:none|transparent|0\s+0)\b/,
        `${name} missing transparent background reset`,
      );
    }
  }
});
