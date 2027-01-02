import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, readdir, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Keep the watchdog outside the test event loops: synchronous assertion error
// formatting can block their timers. Test workers inherit the V8 heap limit.
export function startTests(
  args,
  { cwd, env, timeout = 300_000, stdio = 'inherit' } = {},
) {
  const child = spawn(
    process.execPath,
    [
      '--max-old-space-size=1024',
      '--max-semi-space-size=16',
      '--test',
      `--test-concurrency=${process.env.OV_UI_TEST_CONCURRENCY ?? '4'}`,
      ...args,
    ],
    { cwd, env, stdio, detached: process.platform !== 'win32' },
  );
  let stopped = false;
  const stop = () => {
    if (stopped || !child.pid) return;
    stopped = true;
    if (process.platform === 'win32') {
      const result = spawnSync(
        'taskkill',
        ['/pid', String(child.pid), '/T', '/F'],
        {
          stdio: 'ignore',
          timeout: 5000,
        },
      );
      if (result.error || result.status !== 0) child.kill('SIGKILL');
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  };
  let forcedCode;
  const interrupt = (code) => {
    forcedCode ??= code;
    stop();
  };
  const onInterrupt = () => interrupt(130);
  const onTerminate = () => interrupt(143);
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  process.once('exit', stop);
  const timer = setTimeout(() => {
    console.error(
      `Node tests exceeded the ${timeout}ms wall-clock limit; stopping the test process tree.`,
    );
    interrupt(124);
  }, timeout);
  const completed = new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      stop();
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
      process.off('exit', stop);
    };
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('exit', stop);
    child.once('close', (code) => {
      cleanup();
      resolve(forcedCode ?? code ?? 1);
    });
  });
  return { child, completed };
}

function frontendTestArguments(targets) {
  return [
    '--import',
    './packages/react/test/helpers/query-timers.mjs',
    '--import',
    './packages/react/test/helpers/arco-node.mjs',
    '--import',
    './packages/react/test/helpers/test-language.mjs',
    ...(targets.length
      ? targets
      : [
          'scripts/package.test.mjs',
          'scripts/monitoring-docs.test.mjs',
          'scripts/test-process.test.mjs',
          'scripts/react-release*.test.mjs',
          'scripts/release-notes*.test.mjs',
          'packages/react/test-collection-contract.test.mjs',
          'packages/react/test/*.test.mjs',
        ]),
  ];
}

export function runFrontendTests(cwd, output, targets) {
  const packageRoot = join(cwd, 'packages/react');
  const manifest = JSON.parse(
    readFileSync(join(packageRoot, 'package.json'), 'utf8'),
  );
  const requireFromReact = createRequire(join(packageRoot, 'package.json'));
  const missing = Object.keys(manifest.dependencies ?? {}).filter((name) => {
    const packagePath = join(
      packageRoot,
      'node_modules',
      ...name.split('/'),
      'package.json',
    );
    const hoistedPath = join(
      cwd,
      'node_modules',
      ...name.split('/'),
      'package.json',
    );
    return !existsSync(packagePath) && !existsSync(hoistedPath);
  });
  if (missing.length > 0) {
    console.warn(
      `React test dependencies are not resolvable from packages/react: ${missing.join(', ')}. ` +
        'Lazy test groups may fail until the repository dependency installation is complete.',
    );
  }
  return startTests(frontendTestArguments(targets), {
    cwd,
    env: { ...process.env, NODE_ENV: 'test', OV_UI_TEST_HOOKS: output },
    // Full-suite runs on hosted runners need room for 500+ test files; keep the watchdog.
    timeout: Number(process.env.OV_UI_TEST_TIMEOUT_MS) || 1_200_000,
  }).completed;
}

export async function linkTestNodeModules(root, output) {
  const modules = join(output, 'node_modules');
  await mkdir(join(modules, '@tanstack'), { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const linked = new Set();
  for (const dir of ['packages/react/node_modules', 'node_modules']) {
    const fullDir = join(root, dir);
    if (!existsSync(fullDir)) continue;
    for (const entry of await readdir(fullDir, { withFileTypes: true })) {
      if (entry.name === '@tanstack' || entry.name === '.bin') continue;
      if (entry.name.startsWith('@')) {
        for (const scoped of await readdir(join(fullDir, entry.name))) {
          const name = `${entry.name}/${scoped}`;
          if (linked.has(name)) continue;
          linked.add(name);
          await mkdir(dirname(join(modules, name)), { recursive: true });
          await symlink(join(fullDir, name), join(modules, name), linkType);
        }
      } else if (!linked.has(entry.name)) {
        linked.add(entry.name);
        await symlink(
          join(fullDir, entry.name),
          join(modules, entry.name),
          linkType,
        );
      }
    }
  }
  const fromSDK = createRequire(join(root, 'packages/react/package.json'));
  await symlink(
    dirname(fromSDK.resolve('@tanstack/query-core/package.json')),
    join(modules, '@tanstack/query-core'),
    linkType,
  );
  await symlink(
    join(root, 'node_modules/@tanstack/react-query'),
    join(modules, '@tanstack/react-query'),
    linkType,
  );
}
