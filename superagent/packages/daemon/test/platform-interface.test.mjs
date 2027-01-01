// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import * as facade from '../src/platform/index.mjs';
import * as posix from '../src/platform/posix.mjs';
import * as windows from '../src/platform/win32.mjs';
import * as termux from '../src/platform/termux.mjs';
import { capabilitiesFor } from '../src/capabilities.mjs';

test('all OS implementations and the facade implement exactly the declared interface', () => {
  const expected = [...facade.interfaceKeys].sort();
  assert.equal(new Set(expected).size, expected.length);
  for (const implementation of [posix, windows, termux]) {
    assert.deepEqual(Object.keys(implementation).sort(), expected);
    for (const key of expected.filter(key => !['loginService', 'maxCommandLineLength'].includes(key))) {
      assert.equal(typeof implementation[key], typeof posix[key], key);
    }
    assert.ok([null, 'launchd', 'systemd', 'startupFolder', 'runit'].includes(implementation.loginService));
    assert.ok(implementation.maxCommandLineLength === null || Number.isSafeInteger(implementation.maxCommandLineLength));
  }
  assert.deepEqual(Object.keys(facade).filter(key => key !== 'interfaceKeys').sort(), expected);
  const selected = process.platform === 'win32' ? windows : process.platform === 'android' ? termux : posix;
  for (const key of expected) assert.equal(facade[key], selected[key], key);
});

test('console and upgrade availability follow independent platform policies', () => {
  for (const hostPlatformId of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64']) {
    const implementation = hostPlatformId.startsWith('win32-') ? windows : posix;
    const support = capabilitiesFor({ ...implementation, hostPlatformId });
    assert.deepEqual(support, { console: true, upgrade: true, autostart: true, connectors: { email: true } }, hostPlatformId);
    assert.ok(Object.isFrozen(support));
    assert.ok(Object.isFrozen(support.connectors));
  }
  assert.deepEqual(capabilitiesFor({ ...termux, hostPlatformId: 'termux-arm64' }), { console: true, upgrade: true, autostart: true, connectors: { email: true } });
  for (const hostPlatformId of ['unknown-arm64', 'win32-arm64', 'termux-x64', 'termux-arm']) {
    const support = capabilitiesFor({ ...posix, hostPlatformId });
    assert.equal(support.upgrade, false, hostPlatformId);
    assert.equal(support.console, false, hostPlatformId);
  }
});

test('file replacement retries require both platform support and a caller-approved error code', () => {
  const denied = Object.assign(new Error('denied'), { code: 'EPERM' });
  const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
  const codes = Object.freeze(['EBUSY', 'EPERM']);
  assert.equal(windows.supportsFileReplaceRetry, true);
  assert.equal(windows.isRetryableFileReplace(denied, codes), true);
  assert.equal(windows.isRetryableFileReplace(busy, codes), true);
  assert.equal(windows.isRetryableFileReplace(busy, ['EPERM']), false);
  assert.equal(windows.isRetryableFileReplace(denied, []), false);
  assert.equal(windows.isRetryableFileReplace(denied, 'EPERM'), false);
  assert.equal(windows.isRetryableFileReplace(null, codes), false);
  assert.equal(windows.isRetryableFileReplace({}, codes), false);
  for (const platform of [posix, termux]) {
    assert.equal(platform.supportsFileReplaceRetry, false);
    assert.equal(platform.isRetryableFileReplace(denied, codes), false);
    assert.equal(platform.isRetryableFileReplace(busy, codes), false);
  }
});

test('file mode enforcement is a platform property: posix enforces it, win32 does not', () => {
  assert.equal(posix.supportsFileModes, true);
  assert.equal(windows.supportsFileModes, false);
});

test('console support does not depend on release upgrade requirements', () => {
  for (const hostPlatformId of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'termux-arm64']) {
    const support = capabilitiesFor({ ...posix, hostPlatformId, supportsShellScripts: false });
    assert.equal(support.upgrade, false, hostPlatformId);
    assert.equal(support.console, true, hostPlatformId);
  }
  const unsupported = capabilitiesFor({ ...posix, hostPlatformId: 'unknown-arm64' });
  assert.equal(unsupported.console, false);
});

test('managed runtime home prefers HOME over USERPROFILE on Windows', () => {
  const env = { HOME: 'D:/custom', USERPROFILE: 'C:/Users/operator' };
  assert.equal(windows.homeDir(env), 'D:/custom');
  assert.equal(windows.homeDir({ USERPROFILE: 'C:/Users/operator' }), 'C:/Users/operator');
});
