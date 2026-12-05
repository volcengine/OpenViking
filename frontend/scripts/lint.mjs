import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const fix = argv.includes('--fix');
// The monorepo runs type checking as its own CI step, so it can lint without it.
const typeCheck = !argv.includes('--no-type-check');
// The library's rslint baseline is not clean yet; the monorepo can check formatting only.
const formatOnly = argv.includes('--format-only');
const targets = argv.filter((arg) => !arg.startsWith('--'));
if (targets.length === 0) targets.push('.');

function run(cli, options) {
  const result = spawnSync(process.execPath, [cli, ...options, ...targets], {
    stdio: 'inherit',
  });
  if (result.error) console.error(result.error.message);
  return result.status ?? 1;
}

const lintStatus = formatOnly
  ? 0
  : run(
      join(
        dirname(require.resolve('@rslint/core/package.json')),
        'bin/rslint.js',
      ),
      [
        ...(typeCheck ? ['--type-check'] : []),
        '--max-warnings',
        '0',
        ...(fix ? ['--fix'] : []),
      ],
    );
const formatStatus = run(require.resolve('prettier/bin/prettier.cjs'), [
  fix ? '--write' : '--check',
  '--ignore-unknown',
]);

process.exitCode = lintStatus || formatStatus;
