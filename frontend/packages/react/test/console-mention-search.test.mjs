import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { mentionSearchRows, compileSkillQueries } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-mention-search.js'))
);

test('search rows mark direct hits and keep inferred ancestors unselectable', () => {
  const rows = mentionSearchRows([
    'viking://resources/PRD/',
    'viking://resources/PRD/sample-quarter/DemoProject/产品需求示例.md',
    'viking://resources/PRD/sample-quarter/示例文档.md',
  ]);
  const byUri = new Map(rows.map((row) => [row.uri, row]));
  assert.equal(byUri.get('viking://resources').selectable, false);
  assert.equal(byUri.get('viking://resources').matched, undefined);
  // The matched directory carries the match marker and stays selectable.
  assert.equal(byUri.get('viking://resources/PRD').matched, true);
  assert.equal(byUri.get('viking://resources/PRD').type, 'directory');
  assert.notEqual(byUri.get('viking://resources/PRD').selectable, false);
  // Ancestors of deeper matches stay unselectable without a match marker.
  assert.equal(
    byUri.get('viking://resources/PRD/sample-quarter').selectable,
    false,
  );
  assert.equal(
    byUri.get('viking://resources/PRD/sample-quarter').matched,
    undefined,
  );
  assert.equal(
    byUri.get('viking://resources/PRD/sample-quarter/DemoProject').selectable,
    false,
  );
  assert.equal(
    byUri.get('viking://resources/PRD/sample-quarter/示例文档.md').matched,
    true,
  );
  assert.notEqual(
    byUri.get('viking://resources/PRD/sample-quarter/示例文档.md').selectable,
    false,
  );
});

test('search rows honor entry access like browsed rows', () => {
  const rows = mentionSearchRows([
    {
      uri: 'viking://resources/shared-container/readable.md',
      access: 'read',
      isDir: false,
    },
    {
      uri: 'viking://resources/shared-container/',
      access: 'container',
      isDir: true,
    },
    {
      uri: 'viking://resources/denied-dir/secret.md',
      access: 'denied',
      isDir: false,
    },
  ]);
  const byUri = new Map(rows.map((row) => [row.uri, row]));
  // A readable child of a container directory is selectable; its inferred
  // parent is not.
  const child = byUri.get('viking://resources/shared-container/readable.md');
  assert.equal(child.matched, true);
  assert.equal(child.access, 'read-only');
  assert.notEqual(child.selectable, false);
  // A container directory hit stays unselectable, matching browse rows.
  const container = byUri.get('viking://resources/shared-container');
  assert.equal(container.matched, true);
  assert.equal(container.access, 'container');
  assert.equal(container.selectable, false);
  // A denied hit is disabled and unselectable.
  const denied = byUri.get('viking://resources/denied-dir/secret.md');
  assert.equal(denied.disabled, true);
  assert.equal(denied.selectable, false);
});

test('search rows expand directories that lead to deeper matches', () => {
  const rows = mentionSearchRows([
    'viking://resources/PRD/',
    'viking://resources/PRD/sample-quarter/DemoProject/产品需求示例.md',
  ]);
  const byUri = new Map(rows.map((row) => [row.uri, row]));
  assert.equal(byUri.get('viking://resources/PRD').hasChildren, true);
  assert.equal(
    byUri.get('viking://resources/PRD/sample-quarter').hasChildren,
    true,
  );
  assert.equal(
    byUri.get('viking://resources/PRD/sample-quarter/DemoProject').hasChildren,
    true,
  );
  assert.equal(
    byUri.get(
      'viking://resources/PRD/sample-quarter/DemoProject/产品需求示例.md',
    ).hasChildren,
    false,
  );
});

test('search rows stay a contiguous depth-first traversal', () => {
  const rows = mentionSearchRows([
    'viking://resources/a/leaf-one.md',
    'viking://resources/a/leaf-two.md',
    'viking://user/x/leaf-three.md',
  ]);
  assert.deepEqual(
    rows.map((row) => [row.depth, row.uri]),
    [
      [0, 'viking://resources'],
      [1, 'viking://resources/a'],
      [2, 'viking://resources/a/leaf-one.md'],
      [2, 'viking://resources/a/leaf-two.md'],
      [0, 'viking://user'],
      [1, 'viking://user/x'],
      [2, 'viking://user/x/leaf-three.md'],
    ],
  );
});

test('search rows ignore hidden segments and non-viking matches', () => {
  const rows = mentionSearchRows([
    'viking://resources/.hidden/PRD.md',
    'file:///tmp/PRD.md',
    'viking://resources/PRD.md',
    { uri: 'viking://resources/dict-hit.md', access: 'write', isDir: false },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.uri, row.type, row.matched ?? false]),
    [
      ['viking://resources', 'directory', false],
      ['viking://resources/PRD.md', 'file', true],
      ['viking://resources/dict-hit.md', 'file', true],
    ],
  );
  // Writable hits stay selectable without a read-only badge.
  const writable = rows.find(
    (row) => row.uri === 'viking://resources/dict-hit.md',
  );
  assert.equal(writable.access, undefined);
  assert.notEqual(writable.selectable, false);
});

test('a denied hit never disables its matched directory or ancestors', () => {
  const rows = mentionSearchRows([
    { uri: 'viking://resources/PRD/', access: 'manage', isDir: true },
    { uri: 'viking://resources/PRD/secret.md', access: 'denied', isDir: false },
    {
      uri: 'viking://resources/PRD/leaf.md',
      access: 'container',
      isDir: false,
    },
  ]);
  const byUri = new Map(rows.map((row) => [row.uri, row]));
  const dir = byUri.get('viking://resources/PRD');
  assert.equal(dir.matched, true);
  assert.equal(dir.disabled, undefined);
  assert.notEqual(dir.selectable, false);
  // Ancestors only carry structure; they never inherit a descendant's access.
  assert.equal(byUri.get('viking://resources').selectable, false);
  assert.equal(byUri.get('viking://resources').disabled, undefined);
  assert.equal(byUri.get('viking://resources/PRD/secret.md').disabled, true);
  assert.equal(byUri.get('viking://resources/PRD/secret.md').selectable, false);
  assert.equal(byUri.get('viking://resources/PRD/leaf.md').selectable, false);
});

test('compile skill queries keep their original request shape', () => {
  const queries = compileSkillQueries('memory');
  assert.ok(queries.length > 0);
  for (const query of queries) {
    assert.deepEqual(Object.keys(query).sort(), [
      'node_limit',
      'pattern',
      'uri',
    ]);
  }
});
