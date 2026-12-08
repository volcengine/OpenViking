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

test('preview product support has one immutable policy, independent of adapter selection', () => {
  assert.deepEqual(capabilitiesFor({ ...posix, hostPlatformId: 'linux-x64' }), { upgrade: true, autostart: true, connectors: { email: true } });
  // Windows x64 upgrades through the PowerShell installer its ZIP preview ships.
  assert.deepEqual(capabilitiesFor({ ...windows, hostPlatformId: 'win32-x64' }), { upgrade: true, autostart: true, connectors: { email: true } });
  assert.deepEqual(capabilitiesFor(termux), { upgrade: false, autostart: true, connectors: { email: true } });
  assert.equal(capabilitiesFor({ ...posix, hostPlatformId: 'unknown-arm64' }).upgrade, false);
  const unsupported = capabilitiesFor({ ...windows, hostPlatformId: 'win32-arm64' });
  assert.equal(unsupported.upgrade, false);
  assert.ok(Object.isFrozen(unsupported));
  assert.ok(Object.isFrozen(unsupported.connectors));
});

test('file mode enforcement is a platform property: posix enforces it, win32 does not', () => {
  assert.equal(posix.supportsFileModes, true);
  assert.equal(windows.supportsFileModes, false);
});

test('legacy managed runtime home preserves the previous Windows precedence', () => {
  const env = { HOME: 'D:/custom', USERPROFILE: 'C:/Users/operator' };
  assert.equal(windows.homeDir(env), 'D:/custom');
  assert.equal(windows.legacyRuntimeHomeDir(env), 'C:/Users/operator');
  assert.equal(posix.legacyRuntimeHomeDir(env), 'D:/custom');
});
