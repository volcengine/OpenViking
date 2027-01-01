import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readdir } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const manifest = JSON.parse(
  await readFile(new URL('packages/react/package.json', root), 'utf8'),
);
const processSource = await readFile(
  new URL('scripts/test-process.mjs', root),
  'utf8',
);
const packageScript = manifest.scripts.test;
const fullSuiteScript = manifest.scripts['test:all'];

const requiredGroups = [
  'console-minimal-service.test.mjs',
  'bot-delivery-recovery.test.mjs',
  'console-bot-query-display.test.mjs',
  'console*activation*.test.mjs',
  'console-host-shell.test.mjs',
  'file-browser-expand-target.test.mjs',
  'file-preview-level-navigation.test.mjs',
  'console-hitl*.test.mjs',
  'file-browser-search-scope.test.mjs',
  'modal-inactive.test.mjs',
  'wiki-dashboard-filter*.test.mjs',
  'file-browser-native-history*.test.mjs',
];

test('package scripts keep critical public-flow tests collected', () => {
  for (const file of requiredGroups) {
    assert.ok(packageScript.includes(`packages/react/test/${file}`), file);
  }
});

test('the default frontend runner keeps the full test glob and a bounded worker count', () => {
  assert.match(processSource, /packages\/react\/test\/\*\.test\.mjs/u);
  assert.match(
    processSource,
    /--test-concurrency=(?:4|\$\{process\.env\.OV_UI_TEST_CONCURRENCY \?\? '4'\})/u,
  );
  assert.doesNotMatch(processSource, /--test-concurrency=auto/u);
});

test('the repository keeps an explicit full-suite entry point', async () => {
  assert.match(fullSuiteScript, /node \.\.\/\.\.\/scripts\/test\.mjs/u);
  assert.match(fullSuiteScript, /--test-concurrency=1/u);
  const testFiles = (await readdir(new URL('test/', import.meta.url)))
    .filter((file) => file.endsWith('.test.mjs'))
    .sort();
  assert.ok(
    testFiles.length > 400,
    `unexpectedly small test inventory: ${testFiles.length}`,
  );
  assert.match(processSource, /packages\/react\/test\/\*\.test\.mjs/u);
});
