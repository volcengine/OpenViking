import assert from 'node:assert/strict';
import test from 'node:test';

import { measureBreadcrumbLayout } from '../src/components/file-preview/file-preview-breadcrumb-layout.ts';

test('long ancestor labels and separators both count toward the folding threshold', () => {
  const ancestors = Array.from({ length: 6 }, () => ({
    label: 400,
    separator: 12,
  }));
  const previous = {
    parent: 'viking://resources/deep',
    title: 'previous.md',
    headerWidth: 1200,
    layout: { overflowing: true, rootHidden: false, hiddenCount: 0 },
  };
  const expected = { overflowing: true, rootHidden: false, hiddenCount: 1 };
  assert.deepEqual(
    measureBreadcrumbLayout(ancestors, 96, 1056, 1200),
    expected,
  );
  assert.deepEqual(
    measureBreadcrumbLayout(ancestors, 96, 1056, 1200, previous),
    expected,
  );
  assert.equal(
    measureBreadcrumbLayout(ancestors, 96, 1128, 1200).hiddenCount,
    0,
  );
});
