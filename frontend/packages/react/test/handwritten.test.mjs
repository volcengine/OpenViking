import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const cli = join(
  dirname(require.resolve('typescript/package.json')),
  'bin',
  'tsc',
);
const root = fileURLToPath(new URL('../', import.meta.url));

// Type-check the actual TSX examples shipped by the declaration emitter.
// Give each snippet its own module to prevent imports leaking across examples.
async function writeExamples(dir) {
  const dist = join(root, 'dist');
  const files = [];
  const required = new Set([
    'FileTree',
    'CommandConsole',
    'AgentConnect',
    'VikingBot',
    'FileBrowser',
    'Console',
    'ExperienceDashboard',
    'OpenVikingProvider',
    'OpenVikingThemeProvider',
    'FilePreview',
    'MiddleEllipsisPath',
    'VikingBotComposer',
    'VikingBotInteraction',
    'ConsoleActivationPanel',
    'TaskNoticeCenter',
    'ConsoleSkeleton',
    'StackedNotification',
    'ScopeCascade',
    'LibraryIcon',
    'VikingBotIcon',
  ]);
  for (const path of await readdir(dist, { recursive: true })) {
    if (!path.endsWith('.d.ts') || path.startsWith('docs/')) continue;
    const source = await readFile(join(dist, path), 'utf8');
    const blocks = source.matchAll(
      /@example\s*\n\s*\* ```tsx\n([\s\S]*?)\n\s*\* ```/g,
    );
    for (const [, block] of blocks) {
      for (const [, name] of block.matchAll(/<([A-Z]\w*)\b/g))
        required.delete(name);
      const name = join(dir, 'example-' + files.length + '.tsx');
      await writeFile(name, block.replace(/^ *\* ?/gm, ''));
      files.push(name);
    }
  }
  assert.deepEqual([...required], [], 'Missing public TSX examples');
  return files;
}

test('published types support hand-written JSX and only exported stylesheet paths', async () => {
  const { exports } = JSON.parse(
    await readFile(join(root, 'package.json'), 'utf8'),
  );
  const css = Object.keys(exports).filter((path) => path.endsWith('.css'));
  assert.ok(css.includes('./style.css'));
  const dir = await mkdtemp(join(tmpdir(), 'ov-types-'));
  try {
    const scope = join(dir, 'node_modules', '@openviking');
    await mkdir(scope, { recursive: true });
    await symlink(root, join(scope, 'react'), 'junction');
    const types = join(dir, 'node_modules', '@types');
    await mkdir(types);
    await symlink(
      dirname(require.resolve('@types/react/package.json')),
      join(types, 'react'),
      'junction',
    );
    const examples = await writeExamples(dir);
    const file = join(dir, 'styles.ts');
    await writeFile(
      file,
      [
        ...css.map(
          (path) => "import '@openviking/react" + path.slice(1) + "';",
        ),
        '// @ts-expect-error Unpublished CSS must not match a wildcard module.',
        "import '@openviking/react/components/not-a-component/style.css';",
      ].join('\n'),
    );
    const result = spawnSync(
      process.execPath,
      [
        cli,
        '--ignoreConfig',
        '--noEmit',
        '--strict',
        '--target',
        'es2022',
        '--module',
        'esnext',
        '--moduleResolution',
        'bundler',
        '--jsx',
        'react-jsx',
        '--noUncheckedSideEffectImports',
        '--typeRoots',
        join(dir, 'empty-types'),
        file,
        join(root, 'test/fixtures/handwritten.tsx'),
        join(root, 'test/fixtures/file-browser-types.tsx'),
        ...examples,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('public exports exclude the internal picker and its stylesheet', async () => {
  const entry = await import('@openviking/react');
  assert.equal('ContextPicker' in entry, false);
  for (const path of [
    '@openviking/react/components/context-picker',
    '@openviking/react/components/context-picker/style.css',
  ]) {
    assert.throws(() => import.meta.resolve(path), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    });
  }
});
