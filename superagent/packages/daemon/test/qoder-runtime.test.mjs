// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  QODER_MINIMUM_CLI,
  assertSupportedQoderVersion,
  parseQoderVersion,
  qoderAuthOptions,
  qoderCliBin,
  qoderLaunchEnv,
  qoderModelEntries,
  qoderSdkResolvable,
  resolveQoderSdkEntry,
} from '../src/qoder-runtime.mjs';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeSdkPackage(root, name) {
  const directory = path.join(root, 'node_modules', ...name.split('/'));
  fs.mkdirSync(path.join(directory, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, main: 'dist/index.js' }));
  fs.writeFileSync(path.join(directory, 'dist', 'index.js'), 'module.exports = {};\n');
  return directory;
}

describe('qoder runtime helpers', () => {
  it('reads and floors the CLI version', () => {
    assert.deepEqual(parseQoderVersion('Qoder CLI 1.1.103'), { major: 1, minor: 1, patch: 103, raw: '1.1.103' });
    assert.equal(parseQoderVersion('no version'), null);
    assert.equal(assertSupportedQoderVersion('1.0.0').raw, '1.0.0');
    assert.throws(() => assertSupportedQoderVersion('0.9.9'), /too old/);
    assert.throws(() => assertSupportedQoderVersion('unknown'), /unrecognised/);
    assert.equal(`${QODER_MINIMUM_CLI.major}.${QODER_MINIMUM_CLI.minor}.${QODER_MINIMUM_CLI.patch}`, '1.0.0');
  });

  it('resolves the SDK from QODER_SDK_PATH or a node_modules root', () => {
    const root = tempDir('superagent-qoder-sdk-');
    const cn = fakeSdkPackage(root, '@qodercn-ai/qodercn-agent-sdk');
    const global = fakeSdkPackage(root, '@qoder-ai/qoder-agent-sdk');

    assert.equal(resolveQoderSdkEntry({ qoderSdkPath: cn }), path.join(cn, 'dist', 'index.js'));
    assert.equal(resolveQoderSdkEntry({ qoderSdkPath: root }), path.join(cn, 'dist', 'index.js'));
    assert.equal(qoderSdkResolvable({ qoderSdkPath: cn }), true);
    // The Global site resolves a different package; the configured tree still
    // contains it, so Node's resolver finds the sibling package.
    assert.equal(resolveQoderSdkEntry({ qoderSdkPath: cn, qoderSite: 'global' }), path.join(global, 'dist', 'index.js'));
    assert.equal(resolveQoderSdkEntry({ qoderSdkPath: global, qoderSite: 'global' }), path.join(global, 'dist', 'index.js'));
    assert.equal(qoderSdkResolvable({ qoderSdkPath: path.join(root, 'missing') }), false);
  });

  it('resolves the bundled CN SDK from the package tree', () => {
    assert.equal(qoderSdkResolvable({}), true);
  });

  it('finds the CLI by configured path, PATH, then the site names', () => {
    const directory = tempDir('superagent-qoder-bin-');
    const cli = path.join(directory, 'qoderclicn');
    fs.writeFileSync(cli, '#!/bin/sh\n');
    const env = { PATH: directory };
    const find = (name, searchEnv) => (searchEnv.PATH === directory && ['qoderclicn', 'qodercli'].includes(name)
      ? path.join(directory, name) : null);
    assert.equal(qoderCliBin({ qoderBin: cli }, env, { exists: () => true }), cli);
    assert.equal(qoderCliBin({}, env, { findExecutable: find }), path.join(directory, 'qoderclicn'));
    assert.equal(qoderCliBin({ qoderBin: 'qoder-nightly' }, env, {
      findExecutable: (name) => (name === 'qoder-nightly' ? '/opt/qoder-nightly' : null),
    }), '/opt/qoder-nightly');
    assert.equal(qoderCliBin({ qoderBin: path.join(directory, 'missing') }, env, {
      exists: () => false,
      findExecutable: () => null,
    }), '');
  });

  it('selects only the site CLI and preserves explicit overrides', () => {
    const findExecutable = (name) => `/bin/${name}`;
    assert.equal(qoderCliBin({ qoderSite: 'global' }, {}, { findExecutable }), '/bin/qodercli');
    assert.equal(qoderCliBin({ qoderSite: 'cn' }, {}, { findExecutable }), '/bin/qoderclicn');
    assert.equal(qoderCliBin({ qoderSite: 'global' }, {}, {
      findExecutable: (name) => name === 'qoderclicn' ? '/bin/qoderclicn' : null,
    }), '', 'a CN-only install is not a Global runtime');
    assert.equal(qoderCliBin({}, {}, {
      findExecutable: (name) => name === 'qodercli' ? '/bin/qodercli' : null,
    }), '', 'a Global-only install is not a CN runtime');
    assert.equal(qoderCliBin({ qoderSite: 'global' }, { QODERCLI_PATH: 'nightly' }, { findExecutable }), '/bin/nightly');
    assert.equal(qoderCliBin({ qoderBin: 'pinned' }, { QODERCLI_PATH: 'nightly' }, { findExecutable }), '/bin/pinned');
    assert.equal(qoderCliBin({ qoderBin: '/missing' }, {}, { exists: () => false, findExecutable }), '');
  });

  it('prefers a personal access token and otherwise reuses the CLI login', () => {
    const sdk = {
      accessToken: (token) => ({ type: 'accessToken', token }),
      qodercliAuth: () => ({ type: 'qodercli' }),
    };
    assert.deepEqual(qoderAuthOptions(sdk, { qoderAccessToken: 'pat' }), {
      mode: 'token', auth: { type: 'accessToken', token: 'pat' },
    });
    assert.deepEqual(qoderAuthOptions(sdk, {}, {}), { mode: 'local', auth: { type: 'qodercli' } });
  });

  it('pins the site-specific config home only when one is configured', () => {
    assert.deepEqual(qoderLaunchEnv({}, {}), {});
    assert.deepEqual(qoderLaunchEnv({ qoderConfigDir: '/home/u/.qoder-cn' }, {}), { QODERCN_CONFIG_DIR: '/home/u/.qoder-cn' });
    assert.deepEqual(qoderLaunchEnv({ qoderConfigDir: '/home/u/.qoder', qoderSite: 'global' }, {}), { QODER_CONFIG_DIR: '/home/u/.qoder' });
    assert.deepEqual(qoderLaunchEnv({ qoderHome: '/home/u' }, {}), { HOME: '/home/u' });
  });

  it('maps the live model catalogue, including per-model thinking levels', () => {
    const entries = qoderModelEntries([
      { value: 'auto', displayName: 'Auto', isDefault: true, thinking_config: { enabled: { efforts: { low: {}, high: {} } } } },
      { value: 'performance', display_name: 'Performance', serverModel: { key: 'perf-v1' } },
      { displayName: 'no id' },
    ], 'performance');
    assert.deepEqual(entries, [
      { id: 'auto', name: 'Auto', resolvedModel: undefined, efforts: ['low', 'high'], isDefault: true },
      { id: 'performance', name: 'Performance', resolvedModel: 'perf-v1', efforts: [], isDefault: true },
    ]);
  });
});
