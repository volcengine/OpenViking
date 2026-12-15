import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));

test('React 19 package exposes only portable declarations', () => {
  for (const peer of ['react', 'react-dom'])
    assert.equal(manifest.peerDependencies[peer], '^19.0.0');
  for (const dir of ['dist', 'src', '../agentic-ui/src']) {
    const base = join(pkg, dir);
    for (const path of readdirSync(base, { recursive: true })) {
      if (!/\.tsx?$/.test(path) || path.startsWith('docs/')) continue;
      const source = readFileSync(join(base, path), 'utf8');
      assert.ok(
        !/\b(?:forwardRef|ForwardRefExoticComponent)\b/.test(source),
        path,
      );
      if (dir === 'dist')
        assert.ok(!source.includes('@openviking/agentic-ui'), path);
    }
  }
});

test('retired helpers cannot be imported through any of their former entries', () => {
  const removed = {
    'components/viking-bot': [
      'DEFAULT_LABELS',
      'DEFAULT_INTERACTION_LABELS',
      'InteractionLabels',
    ],
    'components/viking-bot/interaction': [
      'DEFAULT_INTERACTION_LABELS',
      'InteractionLabels',
    ],
    'modules/scope-cascade': [
      'SCOPE_SWITCHER_SEARCH_THRESHOLD',
      'ScopeSelector',
      'ScopeOptionList',
    ],
    'components/file-tree': [
      'splitVikingUri',
      'resolveFileTreeInfoKey',
      'showsInlineDescription',
      'resolveInfoCopy',
    ],
    'modules/file-browser/wiki-metadata': ['markWikiBodyEnd'],
    'modules/console': ['isVikingBotMemoryWriteResult'],
  };
  for (const [name, keys] of Object.entries(removed)) {
    const decl = readFileSync(
      join(pkg, manifest.exports['./' + name].types),
      'utf8',
    );
    for (const key of keys)
      assert.ok(!new RegExp('\\b' + key + '\\b').test(decl), name + ' ' + key);
  }
});
