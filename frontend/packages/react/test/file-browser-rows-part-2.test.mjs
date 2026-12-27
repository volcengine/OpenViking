import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

const { flattenTree } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'directory-rows.js'))
);

test('an expanded directory with no children gets an empty row', () => {
  const dirs = {
    'viking://root': {
      entries: [{ uri: 'viking://root/empty-dir', isDir: true }],
      hasMore: false,
      loading: false,
      error: null,
    },
    'viking://root/empty-dir': {
      entries: [],
      ready: true,
      hasMore: false,
      loading: false,
      error: null,
    },
  };

  const rows = flattenTree(
    'viking://root',
    0,
    dirs,
    new Set(['viking://root', 'viking://root/empty-dir']),
  );

  assert.deepEqual(
    rows.map((row) => row.kind),
    ['entry', 'empty'],
  );
  // 空态行挂在被展开的那个目录下，缩进比它深一级。
  assert.equal(rows[1].parentId, 'viking://root/empty-dir');
  assert.equal(rows[1].depth, 1);
  assert.equal(rows[0].expanded, true);
  assert.notEqual(rows[0].hasChildren, false);
  const closed = flattenTree('viking://root', 0, dirs, new Set());
  assert.deepEqual(
    closed.map((row) => row.kind),
    ['entry'],
  );
  assert.equal(closed[0].expanded, false);
  assert.notEqual(closed[0].hasChildren, false);
});
