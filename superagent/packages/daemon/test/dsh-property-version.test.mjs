// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the DSH version gate and the private DSH environment
// (SPEC §5.7, §5.9): the minimum is a semver comparison with no upper bound,
// tested releases only warn, malformed versions and version text from a
// launcher are handled, and no OVSA authority reaches the DSH process.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DSH_MINIMUM, DSH_TESTED, assertDshNodeVersion, assertSupportedDshVersion,
  compareDshVersions, dshVersionText, isTestedDshVersion, parseDshVersion,
} from '../src/dsh-contract.mjs';
import { sanitizeDshEnv } from '../src/dsh-runtime.mjs';
import { checkProperty } from './fixtures/dsh-property-gen.mjs';

// A semver generator that stays inside the supported grammar: three numeric
// parts with optional prerelease identifiers.
function versionParts(rng) {
  const major = rng.pick([0, 0, 0, 1, 2]);
  const minor = rng.int(0, 5);
  const patch = rng.int(0, 5);
  const prerelease = rng.pick([
    '', '', '', 'rc.1', 'rc.2', 'rc.3', 'rc.10', 'alpha.1', 'beta.2', 'rc.1.2',
  ]);
  return { major, minor, patch, prerelease };
}

function formatVersion({ major, minor, patch, prerelease }) {
  return `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`;
}

// Reference semver precedence for the subset the generator produces, written
// independently of the product's comparator so the property checks it.
function referenceCompare(left, right) {
  const parse = (raw) => {
    const [core, ...pre] = raw.split('-');
    const parts = core.split('.').map(Number);
    return { parts, pre: pre.length ? pre.join('-').split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [] };
  };
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i += 1) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? -1 : 1;
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    if (a.pre.length === b.pre.length) return 0;
    return a.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'string') return -1;
    if (typeof x === 'string' && typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

test('property: the version gate is a semver comparison with no upper bound', async () => {
  await checkProperty({
    name: 'version gate',
    seed: 0x5e6e0000,
    runs: 60,
    gen: (rng) => {
      const left = formatVersion(versionParts(rng));
      const right = formatVersion(versionParts(rng));
      const extra = formatVersion(versionParts(rng));
      return { left, right, extra };
    },
    shrink: (input) => [
      { ...input, left: '0.3.0-rc.1', right: '0.3.0-rc.1' },
      { ...input, left: DSH_MINIMUM, right: '0.2.9' },
    ],
    async check({ left, right, extra }) {
      // Total order: reflexive, antisymmetric, transitive, sign agrees with the
      // reference implementation.
      assert.equal(compareDshVersions(left, left), 0, `${left} is equal to itself`);
      assert.equal(Math.sign(compareDshVersions(left, right)), Math.sign(referenceCompare(left, right)),
        `${left} vs ${right} agrees with semver precedence`);
      assert.equal(Math.sign(compareDshVersions(right, left)), -Math.sign(compareDshVersions(left, right)),
        'comparison is antisymmetric');
      if (compareDshVersions(left, right) <= 0 && compareDshVersions(right, extra) <= 0) {
        assert.ok(compareDshVersions(left, extra) <= 0, 'comparison is transitive');
      }

      // The gate: accept iff >= the minimum; never an upper bound.
      const atLeastMinimum = referenceCompare(left, DSH_MINIMUM) >= 0;
      if (atLeastMinimum) {
        assert.equal(assertSupportedDshVersion(left), left, `${left} is accepted`);
      } else {
        assert.throws(() => assertSupportedDshVersion(left), /unsupported DSH version/, `${left} is refused`);
      }
      // A newer major/minor/patch is always accepted, however far ahead.
      for (const ahead of ['0.3.0', '0.3.1', '0.4.0', '1.0.0', '10.20.30']) {
        assert.equal(assertSupportedDshVersion(ahead), ahead, `${ahead} has no upper bound`);
      }
      // Tested is a membership list, not a gate: anything >= minimum starts.
      assert.equal(isTestedDshVersion(left), DSH_TESTED.includes(left));
      assert.ok(DSH_TESTED.every((version) => assertSupportedDshVersion(version) === version),
        'every tested release satisfies the minimum');
    },
  });
});

test('property: malformed version text is refused and only a real dsh version is read', async () => {
  const BAD = ['', ' ', '0.3', '0.3.0.1', 'v0.3.0', '0.3.0-', '0.3.0-rc..1', '03.3.0', '0.3.0+build.1', '0.3.0-rc.1 ', 'latest'];
  for (const bad of BAD) {
    // A build suffix is valid semver; the rest are not.
    if (bad === '0.3.0+build.1' || bad === '0.3.0-rc.1 ') {
      assert.doesNotThrow(() => parseDshVersion(bad), `${JSON.stringify(bad)} is a valid version`);
      continue;
    }
    assert.throws(() => parseDshVersion(bad), /invalid DSH version/, `${JSON.stringify(bad)} is refused`);
    assert.throws(() => assertSupportedDshVersion(bad), /invalid DSH version/);
  }
  // A launcher that prints nothing on stdout and a Chromium version beside the
  // dsh version on stderr must still resolve the dsh version, not the Chromium.
  const stderrCases = [
    ['Chromium 130.0.6723.58\n', ''],
    ['chrome 132.0.1.2\ndsh 0.3.0-rc.3\n', '0.3.0-rc.3'],
    ['DSH 0.3.0-rc.1 ready\n', '0.3.0-rc.1'],
    ['foo 10.20.30\n', ''],
    ['0.3.0-rc.1\n', '0.3.0-rc.1'],
    ['', ''],
  ];
  for (const [stderr, expected] of stderrCases) {
    assert.equal(dshVersionText('', stderr), expected, `stderr ${JSON.stringify(stderr)}`);
  }
  // stdout always wins when it names a version; whitespace is trimmed.
  assert.equal(dshVersionText('  0.3.0-rc.1  \n', '0.9.9\n'), '0.3.0-rc.1');
  // Node itself has a minimum.
  assert.equal(assertDshNodeVersion('24.9.0'), '24.9.0');
  assert.throws(() => assertDshNodeVersion('24.8.9'), /Node >= 24\.9/);
  assert.throws(() => assertDshNodeVersion('22.19.0'), /Node >= 24\.9/);
});

// ---- private DSH environment -------------------------------------------------

const ENV_KEYS = [
  'DSH_HOME', 'DSH_PROFILE', 'DSH_TELEMETRY_DISABLED', 'DSH_PERMISSION_MODE', 'DSH_AGENTS_HOME',
  'PERSONAL_AGENT_AUTHORITY', 'PERSONAL_AGENT_TASK_INPUTS', 'PERSONAL_AGENT_SOCKET',
  'OV_SUPERAGENT_INSTANCE_ID', 'LARKSUITE_CLI_PROFILE', 'DEEPSEEK_API_KEY',
  'ANTHROPIC_API_KEY', 'PATH', 'HOME', 'USERPROFILE',
];

function envCase(rng) {
  const env = {};
  const keys = rng.shuffle(ENV_KEYS).slice(0, rng.int(1, 9));
  for (const key of keys) {
    if (key === 'PATH') env[key] = ['/bin', '/usr/bin'].join(path.delimiter);
    else if (key === 'DSH_HOME' || key === 'DSH_AGENTS_HOME') env[key] = '/host/other-home';
    else if (key === 'DEEPSEEK_API_KEY') env[key] = rng.pick(['secret-key', '']);
    else env[key] = rng.string('abcXYZ_09', 1, 8);
  }
  return { env };
}

test('property: the DSH environment keeps OVSA authority out and pins its own keys', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  await checkProperty({
    name: 'private DSH environment',
    seed: 0xe1700000,
    runs: 40,
    gen: envCase,
    shrink: (input) => {
      const keys = Object.keys(input.env);
      return keys.map((key) => {
        const env = { ...input.env };
        delete env[key];
        return { env };
      });
    },
    async check({ env }) {
      const output = sanitizeDshEnv(env, {
        dataDir, execPath: '/node24/bin/node', homeDir: path.join(root, 'home'),
        actions: { socketPath: '/tmp/actions.sock', authority: 'token' },
      });
      // Neither the daemon's authority nor its task inputs cross into DSH.
      for (const key of Object.keys(output)) {
        assert.equal(/^PERSONAL_AGENT_/i.test(key), false, `${key} must not reach the DSH process`);
        assert.equal(/^OV_SUPERAGENT_/i.test(key), false, `${key} must not reach the DSH process`);
        assert.equal(/^(?:LARK|FEISHU|DINGTALK|DWS)_/i.test(key), false, `${key} must not reach the DSH process`);
      }
      // The inherited DSH_* keys are dropped and only the fixed four are set.
      const dshKeys = Object.keys(output).filter((key) => /^DSH_/i.test(key)).sort();
      assert.deepEqual(dshKeys, ['DSH_AGENTS_HOME', 'DSH_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED']);
      assert.equal(output.DSH_PERMISSION_MODE, 'danger-full-access');
      assert.equal(output.DSH_TELEMETRY_DISABLED, '1');
      assert.ok(output.DSH_HOME.startsWith(dataDir), 'the isolated DSH home lives under the instance data dir');
      assert.ok(output.DSH_AGENTS_HOME.startsWith(dataDir));
      // The runtime's own node is first on PATH, exactly once.
      const pathParts = output.PATH.split(path.delimiter);
      assert.equal(pathParts[0], '/node24/bin');
      assert.equal(pathParts.filter((part) => part === '/node24/bin').length, 1);
      // Every host value whose key names OVSA authority, task inputs or the
      // instance never appears verbatim in the output. Provider keys and host
      // paths are inherited by design (the DSH process is the model client).
      const STRIPPED = /^(?:PERSONAL_AGENT_|OV_SUPERAGENT_|LARK|FEISHU|DINGTALK|DWS)/i;
      const serialized = JSON.stringify(output);
      for (const [key, value] of Object.entries(env)) {
        if (!STRIPPED.test(key) || typeof value !== 'string' || value.length < 3) continue;
        assert.equal(serialized.includes(value), false,
          `host ${key} value ${JSON.stringify(value)} leaked into the DSH environment`);
      }
    },
  });
});
