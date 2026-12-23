import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('the monitoring catalogue check finds Prettier settings in a checkout with spaces', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'ov monitoring '));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const root = new URL('../', import.meta.url);
  await symlink(
    new URL('node_modules', root),
    join(cwd, 'node_modules'),
    'junction',
  );
  for (const file of [
    '.prettierrc.json',
    'scripts/monitoring-docs.mjs',
    'packages/react/src/client/monitoring',
    'docs/docs/en/guide/monitoring-events.mdx',
    'docs/docs/zh/guide/monitoring-events.mdx',
  ]) {
    await cp(new URL(file, root), join(cwd, file), { recursive: true });
  }
  execFileSync(process.execPath, ['scripts/monitoring-docs.mjs', '--check'], {
    cwd,
  });
});
