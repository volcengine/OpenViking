import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(
  new URL('../../../package.json', import.meta.url),
);
const plugin = new URL(
  '../../../rslint-plugins/props-contracts.mjs',
  import.meta.url,
).href;
const rules = [
  'props-order',
  'props-boolean',
  'props-controlled',
  'props-slots',
  'props-naming',
];
test('public contracts: check interfaces, aliases, inherited groups and inline component props with Rslint', async (t) => {
  // Some runners set TMPDIR inside node_modules, which Rslint always ignores.
  const cwd = await mkdtemp(join(process.cwd(), '.ov-contracts-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(
    join(cwd, 'rslint.config.mjs'),
    `import plugin from '${plugin}';
    export default [{files:['**/*.ts'],plugins:{'ov-ui':plugin},rules:${JSON.stringify(Object.fromEntries(rules.map((k) => ['ov-ui/' + k, 'error'])))}}]`,
  );
  await writeFile(
    join(cwd, 'valid.ts'),
    `
    interface PrivateProps { isPrivate?:boolean; renderHeader?:()=>string }
    export interface GoodProps {
      expanded?:boolean; defaultExpanded?:boolean; onExpandedChange?:(open:boolean)=>void;
      query?:string; onQueryChange?:(query:string)=>void;
      disabled?:boolean; canEdit?:boolean; showCloseButton?:boolean;
      load: () => Promise<string>; renderItem?:(item:string)=>string;
      onXChange?:()=>void; onEditingStateChange?:(editing:boolean)=>void;
    }
  `,
  );
  await writeFile(
    join(cwd, 'invalid.ts'),
    `
    interface Base { isBusy?:boolean }
    export interface PickerProps extends Base { value:string; disabled?:boolean; onChange?:(text:string)=>void }
    export type PreviewProps = { slots?: { renderPanel?: ()=>string } } | { baseURL:string }
    export function Editor(props:{ style: string; rows:string[]; onValueChange?:()=>void }){}
  `,
  );
  const result = spawnSync(
    process.execPath,
    [
      require.resolve('@rslint/core/bin'),
      '--format',
      'jsonline',
      'valid.ts',
      'invalid.ts',
    ],
    { cwd, encoding: 'utf8' },
  );
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.ok(result.stdout.trim(), output);
  const reports = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(
    reports.every((row) => row.filePath.endsWith('invalid.ts')),
    output,
  );
  for (const name of rules)
    assert.ok(
      reports.some((row) => row.ruleName === 'ov-ui/' + name),
      output,
    );
  for (const field of [
    'onChange',
    'isBusy',
    'baseURL',
    'renderPanel',
    'rows',
    'onValueChange',
  ])
    assert.ok(
      reports.some((row) => row.message.startsWith(field + ' ')),
      output,
    );
});
