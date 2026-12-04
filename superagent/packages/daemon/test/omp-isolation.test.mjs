// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import { ompIsolationArgs } from '../src/ov-isolation.mjs';
import { OMP_LAUNCHER } from '../src/omp.mjs';

const REQUIRED_OMP_VERSION = '19.1.1';

function executable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return file;
  }
  catch { return false; }
}

// These tests exercise the installed OMP, never Pi's compatibility resolver or
// a fake probe. A missing launcher/package/Bun is the only reason to skip: a
// broken launcher, assertion failure or discovery error must fail the suite.
function realRuntime() {
  const home = os.homedir();
  const candidates = [path.join(home, '.bun', 'bin', 'omp')];
  for (const directory of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(directory, 'omp'));
  }
  const launcher = candidates.find((file) => {
    if (!executable(file)) return false;
    try {
      const root = fs.realpathSync(file);
      let directory = fs.statSync(root).isDirectory() ? root : path.dirname(root);
      while (directory !== path.dirname(directory)) {
        const manifest = path.join(directory, 'package.json');
        if (fs.existsSync(manifest)) {
          const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
          return pkg.name === '@oh-my-pi/pi-coding-agent' && pkg.version === REQUIRED_OMP_VERSION;
        }
        directory = path.dirname(directory);
      }
    } catch { /* An unreadable candidate is not the real runtime. */ }
    return false;
  });
  if (!launcher) return { skip: `real OMP ${REQUIRED_OMP_VERSION} is not installed` };

  let packageRoot;
  let directory = path.dirname(fs.realpathSync(launcher));
  while (directory !== path.dirname(directory)) {
    const manifest = path.join(directory, 'package.json');
    if (fs.existsSync(manifest)) {
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (pkg.name === '@oh-my-pi/pi-coding-agent') { packageRoot = directory; break; }
    }
    directory = path.dirname(directory);
  }
  if (!packageRoot) return { skip: `OMP ${REQUIRED_OMP_VERSION} package is not installed` };

  const firstLine = fs.readFileSync(launcher, 'utf8').split('\n', 1)[0];
  const bunCommand = firstLine.match(/^#!\s*(?:\/usr\/bin\/env\s+)?([^\s]+)/)?.[1];
  if (!bunCommand || !bunCommand.split('/').includes('bun')) {
    return { skip: 'the real OMP launcher is not a Bun executable' };
  }
  const bunCandidates = path.isAbsolute(bunCommand)
    ? [bunCommand]
    : [path.join(home, '.bun', 'bin', 'bun'), ...String(process.env.PATH || '').split(path.delimiter).map((entry) => path.join(entry, bunCommand))];
  const bun = bunCandidates.find(executable);
  if (!bun) return { skip: 'Bun required by the real OMP launcher is not installed' };
  return { launcher, bun, skip: null };
}

const runtime = realRuntime();

function fixture(root, mode = 'configured') {
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const agentDir = path.join(home, '.omp', 'agent');
  const write = (relative, content) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
  const extension = (relative) => write(relative, 'export default function () {}\n');

  const configuredRoot = path.join(workspace, 'fixtures', 'package-root');
  const rootManifest = { name: '@fixture/extension-root', version: '1.0.0', omp: { extensions: ['./index.ts'] } };
  extension('workspace/fixtures/package-root/index.ts');
  write('workspace/fixtures/package-root/package.json', rootManifest);
  // This child must not be scanned again: the root has an explicit index. Its
  // sibling skills/hooks are precisely why the root itself must be passed back.
  extension('workspace/fixtures/package-root/openviking-hidden-child.ts');
  write('workspace/fixtures/package-root/skills/fixture-skill/SKILL.md', '# Fixture skill\n');
  extension('workspace/fixtures/package-root/hooks/pre/audit.ts');

  const user = extension('home/.omp/agent/extensions/user.ts');
  const project = extension('workspace/.omp/extensions/project.ts');
  const disabled = extension('home/.omp/agent/extensions/disabled.ts');
  const ambientOv = extension('home/.omp/agent/extensions/openviking-ambient.ts');
  const neutralOv = extension('home/.omp/agent/extensions/memory-kit/neutral.ts');
  write('home/.omp/agent/extensions/memory-kit/package.json', {
    name: 'openviking-memory@openviking', version: '1.0.0', omp: { extensions: ['./neutral.ts'] },
  });

  const npmEntry = extension('home/.omp/plugins/node_modules/@fixture/npm-extension/entry.ts');
  write('home/.omp/plugins/node_modules/@fixture/npm-extension/package.json', {
    name: '@fixture/npm-extension', version: '1.0.0', omp: { extensions: ['./entry.ts'] },
  });
  const pluginOvEntry = extension('home/.omp/plugins/node_modules/openviking-memory/entry.ts');
  write('home/.omp/plugins/node_modules/openviking-memory/package.json', {
    name: 'openviking-memory@openviking', version: '1.0.0', omp: { extensions: ['./entry.ts'] },
  });
  write('home/.omp/plugins/package.json', {
    private: true,
    dependencies: { '@fixture/npm-extension': '1.0.0', 'openviking-memory@openviking': '1.0.0' },
  });

  if (mode !== 'mixed') {
    write('home/.omp/agent/config.yml', [
      'extensions:',
      '  - ./fixtures/package-root',
      'disabledExtensions:',
      '  - extension-module:disabled',
      '',
    ].join('\n'));
  }
  if (mode === 'mixed') {
    extension('workspace/fixtures/mixed-root/ordinary.ts');
    extension('workspace/fixtures/mixed-root/openviking-child.ts');
    write('workspace/fixtures/mixed-root/package.json', { name: '@fixture/mixed-root', version: '1.0.0' });
    write('workspace/.omp/config.yml', [
      'extensions:',
      '  - ./fixtures/mixed-root',
      '',
    ].join('\n'));
  }

  const env = {
    PATH: [path.dirname(runtime.bun), ...String(process.env.PATH || '').split(path.delimiter)].join(path.delimiter),
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    OMP_BINARY: runtime.launcher,
    TMPDIR: root,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    NO_COLOR: '1',
  };
  return {
    workspace, agentDir, env,
    paths: {
      configuredRoot,
      rootEntry: path.join(configuredRoot, 'index.ts'),
      rootHook: path.join(configuredRoot, 'hooks', 'pre', 'audit.ts'),
      user, project, disabled, ambientOv, neutralOv,
      npmRoot: path.dirname(npmEntry), npmEntry, pluginOvRoot: path.dirname(pluginOvEntry), pluginOvEntry,
      mixedRoot: path.join(workspace, 'fixtures', 'mixed-root'),
    },
  };
}

function explicitPaths(args) {
  assert.equal(args[0], '-ne', 'OMP requires the short discovery-disable flag');
  return args.filter((_, index) => args[index - 1] === '--extension');
}

describe('OMP 19.1.1 extension isolation (real runtime, no model)', { skip: runtime.skip ?? false }, () => {
  let temporary;
  let main;
  let mixed;

  before(() => {
    temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-omp-isolation-')));
    main = fixture(path.join(temporary, 'main'));
    mixed = fixture(path.join(temporary, 'mixed'), 'mixed');
  });

  after(() => {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  });

  test('retains configured, ambient, npm and package-root entries; filters OpenViking and disabled entries', async () => {
    const args = await ompIsolationArgs(main.env, main.workspace);
    const paths = explicitPaths(args);
    const p = main.paths;
    assert.deepEqual([...paths].sort(), [p.configuredRoot, p.rootEntry, p.rootHook, p.user, p.project, p.npmEntry, p.npmRoot].sort());
    assert.ok(!paths.includes(p.disabled), 'disabledExtensions excludes its target');
    for (const excluded of [p.ambientOv, p.neutralOv, p.pluginOvRoot, p.pluginOvEntry]) {
      assert.ok(!paths.includes(excluded), `OpenViking entry excluded: ${excluded}`);
    }
    assert.ok(paths.includes(p.configuredRoot), 'the package root itself is explicit so sibling skills/hooks remain discoverable');
    assert.ok(fs.existsSync(path.join(p.configuredRoot, 'skills', 'fixture-skill', 'SKILL.md')));
    assert.ok(paths.includes(p.rootHook), 'the package root sibling hook is retained');
    assert.equal(new Set(paths).size, paths.length, 'no duplicate --extension values');
  });

  test('passes an installed non-OpenViking npm plugin entrypoint and root explicitly', async () => {
    const args = await ompIsolationArgs(main.env, main.workspace);
    const paths = explicitPaths(args);
    assert.ok(paths.includes(main.paths.npmEntry), 'installed npm extension entrypoint survives');
    assert.ok(paths.includes(main.paths.npmRoot), 'installed npm root preserves its sibling resources');
    assert.ok(!paths.includes(main.paths.pluginOvRoot), 'installed OpenViking plugin root is filtered');
    assert.deepEqual(args.filter((arg) => arg !== '-ne' && arg !== '--extension').sort(), paths.sort());
  });

  test('shares in-flight discovery and retains only the two most recent workspace/environment keys', async () => {
    const root = path.join(temporary, 'cache');
    const cached = fixture(root);
    for (const name of ['other-workspace', 'third-workspace']) {
      fs.mkdirSync(path.join(root, name), { recursive: true });
    }
    const bin = path.join(root, 'bin');
    const log = path.join(root, 'probes.log');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'bun'), `#!/bin/sh\nprintf 'probe\\n' >> "$OMP_ISOLATION_TEST_LOG"\nexec ${JSON.stringify(runtime.bun)} "$@"\n`, { mode: 0o755 });
    const env = {
      ...cached.env,
      PATH: `${bin}${path.delimiter}${cached.env.PATH}`,
      OMP_ISOLATION_TEST_LOG: log,
    };
    const probes = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0;
    const [first, shared] = await Promise.all([
      ompIsolationArgs(env, cached.workspace),
      ompIsolationArgs(env, cached.workspace),
    ]);
    assert.strictEqual(first, shared, 'concurrent callers share one discovery result');
    assert.equal(probes(), 1);
    assert.strictEqual(await ompIsolationArgs(env, cached.workspace), first, 'the active workspace stays cached');
    assert.equal(probes(), 1);
    await ompIsolationArgs(env, path.join(root, 'other-workspace'));
    assert.equal(probes(), 2);
    await ompIsolationArgs(env, path.join(root, 'third-workspace'));
    assert.equal(probes(), 3);
    await ompIsolationArgs(env, cached.workspace);
    assert.equal(probes(), 4, 'returning to an evicted workspace discovers it again');
  });

  test('fails explicitly when a generic root would rediscover a filtered OpenViking child', async () => {
    await assert.rejects(
      ompIsolationArgs(mixed.env, mixed.workspace),
      (error) => {
        assert.match(error.message, /mixes OpenViking with other extensions/);
        assert.ok(error.message.includes(mixed.paths.mixedRoot), 'error identifies the unsafe root');
        return true;
      },
    );
  });

  test('model discovery evaluates ambient extensions, but the shim model probe never does', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-omp-model-marker-')));
    try {
      const home = path.join(root, 'home');
      const workspace = path.join(root, 'workspace');
      const agentDir = path.join(home, '.omp', 'agent');
      const marker = path.join(root, 'ambient-loaded');
      fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'extensions', 'marker.ts'), [
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(marker)}, "loaded");`,
        'export default function () {}',
        '',
      ].join('\n'));
      const env = {
        PATH: [path.dirname(runtime.bun), ...String(process.env.PATH || '').split(path.delimiter)].join(path.delimiter),
        HOME: home,
        PI_CODING_AGENT_DIR: agentDir,
        OMP_BINARY: runtime.launcher,
        OMP_SESSION_REGISTRY_DIR: path.join(root, 'registry'),
        OMP_SHIM_LOG: path.join(root, 'shim.log'),
        TMPDIR: root,
        NO_COLOR: '1',
      };
      const run = (args) => spawnSync(args[0], args.slice(1), {
        cwd: workspace, env, encoding: 'utf8', timeout: 60_000,
      });
      const ambient = run([runtime.launcher, 'models', '--json']);
      assert.ifError(ambient.error);
      assert.equal(ambient.status, 0, ambient.stderr);
      assert.equal(fs.readFileSync(marker, 'utf8'), 'loaded', 'the raw OMP probe loads the ambient extension');
      fs.rmSync(marker);

      const isolated = run([OMP_LAUNCHER, 'models', '--json']);
      assert.ifError(isolated.error);
      assert.equal(isolated.status, 0, isolated.stderr);
      assert.deepEqual(JSON.parse(isolated.stdout), JSON.parse(ambient.stdout));
      assert.equal(fs.existsSync(marker), false, 'the shim model probe must not evaluate ambient extensions');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
