// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as posix from '../../daemon/src/platform/posix.mjs';
import * as windows from '../../daemon/src/platform/win32.mjs';
import { autostartCommand, autostartDeclined, autostartEnabled, startupEntry, systemUnitName } from '../src/autostart.mjs';

function home(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-autostart-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// A path is data in the unit, not a pattern: escape the separators and other
// metacharacters so the assertion still matches when the test host is Windows.
function literal(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function run(homeDir, platform, action, exec = async () => ({ stdout: '' })) {
  const calls = [];
  let output = '';
  return autostartCommand([action], {
    env: { PATH: '/opt/agents/bin:/usr/bin' }, homeDir, platform, uid: 501,
    execFileImpl: async (command, args) => { calls.push([command, ...args]); return exec(command, args); },
    output: { write: (text) => { output += text; } },
  }).then((code) => ({ code, calls, output }));
}

test('Linux: a systemd user unit that runs ovsa start with the enabling shell PATH', async (t) => {
  const directory = home(t);
  let lingers = false;
  const enabled = await run(directory, { ...posix, loginService: 'systemd' }, 'enable', async (command, args) => {
    if (command === 'loginctl' && args[0] === 'show-user') return { stdout: lingers ? 'yes\n' : 'no\n' };
    if (command === 'loginctl' && args[0] === 'enable-linger') lingers = true;
    return { stdout: '' };
  });
  assert.equal(enabled.code, 0);
  const unit = fs.readFileSync(path.join(directory, '.config', 'systemd', 'user', 'superagent.service'), 'utf8');
  assert.match(unit, new RegExp(`ExecStart=${literal(path.join(directory, '.ov-superagent', 'bin', 'ov-superagent'))} start`));
  assert.match(unit, /Environment=PATH=\/opt\/agents\/bin:\/usr\/bin/);
  assert.match(unit, new RegExp(`PIDFile=${literal(path.join(directory, '.ov-superagent', 'pm2', 'pm2.pid'))}`));
  assert.deepEqual(enabled.calls, [
    ['loginctl', 'show-user', '501', '--property=Linger', '--value'],
    ['loginctl', 'enable-linger', '501'],
    ['loginctl', 'show-user', '501', '--property=Linger', '--value'],
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', 'superagent.service'],
  ]);
  assert.match(enabled.output, /开机自启已开启|Autostart is on/);

  // Turned off by the owner it is not turned on for them again (setup.mjs).
  const declined = () => autostartDeclined({ env: {}, homeDir: directory });
  assert.equal(declined(), false);
  const disabled = await run(directory, { ...posix, loginService: 'systemd' }, 'disable');
  assert.equal(disabled.code, 0);
  assert.equal(fs.existsSync(path.join(directory, '.config', 'systemd', 'user', 'superagent.service')), false);
  assert.equal(declined(), true);
  await run(directory, { ...posix, loginService: 'systemd' }, 'enable', async () => ({ stdout: 'yes\n' }));
  assert.equal(declined(), false);
});

test('Linux: an already lingering user needs no enable-linger call', async (t) => {
  const directory = home(t);
  const enabled = await run(directory, { ...posix, loginService: 'systemd' }, 'enable', async (command) => (
    command === 'loginctl' ? { stdout: 'yes\n' } : { stdout: '' }
  ));
  assert.equal(enabled.code, 0);
  assert.deepEqual(enabled.calls.filter(([command]) => command === 'loginctl'), [
    ['loginctl', 'show-user', '501', '--property=Linger', '--value'],
  ]);
});

test('Linux: no systemd unit is installed when enable-linger lacks permission', async (t) => {
  const directory = home(t);
  const enabled = await run(directory, { ...posix, loginService: 'systemd' }, 'enable', async (command, args) => {
    if (command === 'loginctl' && args[0] === 'show-user') return { stdout: 'no\n' };
    if (command === 'loginctl') throw new Error('Access denied');
    return { stdout: '' };
  });
  assert.equal(enabled.code, 1);
  assert.match(enabled.output, /sudo loginctl enable-linger "\$USER"/);
  assert.doesNotMatch(enabled.output, /开机自启已开启|Autostart is on/);
  assert.equal(fs.existsSync(path.join(directory, '.config', 'systemd', 'user', 'superagent.service')), false);
  assert.equal(enabled.calls.some(([command]) => command === 'systemctl'), false);
});

test('Linux: no systemd unit is installed until Linger becomes yes', async (t) => {
  const directory = home(t);
  const enabled = await run(directory, { ...posix, loginService: 'systemd' }, 'enable', async (command) => (
    command === 'loginctl' ? { stdout: 'no\n' } : { stdout: '' }
  ));
  assert.equal(enabled.code, 1);
  assert.match(enabled.output, /sudo loginctl enable-linger/);
  assert.equal(fs.existsSync(path.join(directory, '.config', 'systemd', 'user', 'superagent.service')), false);
  assert.equal(enabled.calls.some(([command]) => command === 'systemctl'), false);
});

test('Linux: a refused enable takes the unit back out, so the next setup asks again', async (t) => {
  const directory = home(t);
  const platform = { ...posix, loginService: 'systemd' };
  const unit = path.join(directory, '.config', 'systemd', 'user', 'superagent.service');
  const enabled = () => autostartEnabled({ env: { PATH: '/usr/bin' }, homeDir: directory, platform });
  assert.equal(enabled(), false, 'nothing is set up yet');
  await assert.rejects(run(directory, platform, 'enable', async (command, args) => {
    if (command === 'loginctl') return { stdout: 'yes\n' };
    if (command === 'systemctl' && args.includes('enable')) throw new Error('Failed to enable unit: Access denied');
    return { stdout: '' };
  }));
  assert.equal(fs.existsSync(unit), false, 'no unit is left behind for the next run to read as on');
  assert.equal(enabled(), false, 'setup asks again instead of reporting it as on');
});

test('macOS: a LaunchAgent bootstrapped into the user GUI domain', async (t) => {
  const directory = home(t);
  const enabled = await run(directory, { ...posix, loginService: 'launchd' }, 'enable');
  const plist = fs.readFileSync(path.join(directory, 'Library', 'LaunchAgents', 'com.superagent.agent.plist'), 'utf8');
  assert.match(plist, /<string>start<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.deepEqual(enabled.calls.at(-1), ['launchctl', 'bootstrap', 'gui/501', path.join(directory, 'Library', 'LaunchAgents', 'com.superagent.agent.plist')]);
  assert.equal((await run(directory, { ...posix, loginService: 'launchd' }, 'bogus')).code, 2);
});

test('macOS: a plist that could not be loaded is taken back out', async (t) => {
  const directory = home(t);
  const platform = { ...posix, loginService: 'launchd' };
  const plist = path.join(directory, 'Library', 'LaunchAgents', 'com.superagent.agent.plist');
  await assert.rejects(run(directory, platform, 'enable', async (command, args) => {
    if (command === 'launchctl' && args[0] === 'bootstrap') throw new Error('Bootstrap failed: 5: Input/output error');
    return { stdout: '' };
  }));
  assert.equal(fs.existsSync(plist), false, 'no plist is left behind for the next run to read as on');
  assert.equal(autostartEnabled({ env: { PATH: '/usr/bin' }, homeDir: directory, platform }), false);
});

test('Linux: a refused update preserves the installed systemd unit', async (t) => {
  const directory = home(t);
  const platform = { ...posix, loginService: 'systemd' };
  const unit = path.join(directory, '.config', 'systemd', 'user', 'superagent.service');
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  const original = '[Service]\nEnvironment=PATH=/opt/previous/bin\n';
  fs.writeFileSync(unit, original);
  await assert.rejects(run(directory, platform, 'enable', async (command, args) => {
    if (command === 'loginctl') return { stdout: 'yes\n' };
    if (args.includes('enable')) throw new Error('Failed to enable unit: Access denied');
    return { stdout: '' };
  }), /Access denied/);
  assert.equal(fs.readFileSync(unit, 'utf8'), original);
});

test('macOS: a refused update restores the old LaunchAgent and loads it again', async (t) => {
  const directory = home(t);
  const platform = { ...posix, loginService: 'launchd' };
  const plist = path.join(directory, 'Library', 'LaunchAgents', 'com.superagent.agent.plist');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  const original = '<plist><dict><key>Label</key><string>com.superagent.agent</string></dict></plist>';
  fs.writeFileSync(plist, original);
  const loaded = [];
  await assert.rejects(run(directory, platform, 'enable', async (command, args) => {
    assert.equal(command, 'launchctl');
    if (args[0] === 'bootstrap') {
      const candidate = fs.readFileSync(plist, 'utf8');
      if (candidate !== original) throw new Error('Bootstrap failed');
      loaded.push(candidate);
    }
    return { stdout: '' };
  }), /Bootstrap failed/);
  assert.equal(fs.readFileSync(plist, 'utf8'), original);
  assert.deepEqual(loaded, [original]);
});

test('Windows: a Startup-folder script that starts superagent hidden, with no service and no elevation', async (t) => {
  const directory = home(t);
  const launcher = path.join(directory, '.ov-superagent', 'bin', 'ov-superagent.cmd');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, '@echo off\r\n');
  const entry = path.join(directory, 'AppData', 'Roaming', 'Microsoft', 'Windows',
    'Start Menu', 'Programs', 'Startup', 'superagent-autostart.vbs');

  const enabled = await run(directory, windows, 'enable');
  assert.equal(enabled.code, 0);
  assert.match(enabled.output, /superagent-autostart\.vbs/);
  // No subprocess: writing one file is the whole mechanism.
  assert.deepEqual(enabled.calls, []);
  assert.equal(autostartEnabled({ homeDir: directory, platform: windows, env: {} }), true);

  // WSH reads anything but UTF-16LE as ANSI, and a profile path need not be ASCII.
  const bytes = fs.readFileSync(entry);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], 'the entry starts with a UTF-16LE BOM');
  const text = bytes.subarray(2).toString('utf16le');
  assert.equal(text, startupEntry(directory, '/opt/agents/bin:/usr/bin'));
  assert.ok(text.includes(launcher), 'it runs the installed launcher');
  assert.ok(text.includes(path.join(directory, '.ov-superagent', 'logs', 'autostart.log')), 'output goes to the autostart log');
  assert.ok(text.includes('shell.Run command, 0, False'), 'the window is hidden and the script does not block');
  assert.ok(text.includes('mkdir'), 'the log directory is recreated before the redirect');
  // The redirect needs the directory to exist before the first logon.
  assert.equal(fs.existsSync(path.join(directory, '.ov-superagent', 'logs')), true);

  const disabled = await run(directory, windows, 'disable');
  assert.equal(disabled.code, 0);
  assert.deepEqual(disabled.calls, []);
  assert.equal(fs.existsSync(entry), false);
  assert.equal(autostartEnabled({ homeDir: directory, platform: windows, env: {} }), false);
});

test('Windows: enabling before the release is installed says what is missing', async (t) => {
  const directory = home(t);
  const result = await run(directory, windows, 'enable');
  assert.equal(result.code, 1);
  assert.match(result.output, /ov-superagent\.cmd/, 'the message names the launcher it wants');
  assert.deepEqual(result.calls, []);
  assert.equal(fs.existsSync(path.join(directory, 'AppData')), false, 'nothing is written');
});

test('a platform with no login mechanism refuses autostart without writing or running anything', async t => {
  const directory = home(t);
  const result = await run(directory, { ...windows, loginService: null }, 'enable');
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(fs.readdirSync(directory), []);
});

// Exercise the default argument resolution, rather than injecting homeDir.
test('Windows: HOME override selects launcher, USERPROFILE/APPDATA selects Startup folder', async t => {
  const directory = home(t);
  const custom = path.join(directory, 'custom home');
  const profile = path.join(directory, 'windows-profile');
  const roaming = path.join(profile, 'AppData', 'Roaming');
  const launcher = path.join(custom, '.ov-superagent', 'bin', 'ov-superagent.cmd');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, '@echo off\r\n');
  const env = { HOME: custom, USERPROFILE: profile, APPDATA: roaming, PATH: 'C:\\tools;C:\\Windows' };
  let output = '';
  assert.equal(await autostartCommand(['enable'], { env, platform: windows, output: { write: s => { output += s; } } }), 0, output);
  const entry = path.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'superagent-autostart.vbs');
  const text = fs.readFileSync(entry).subarray(2).toString('utf16le');
  assert.ok(text.includes(launcher));
  assert.ok(text.includes(`shell.Environment("PROCESS")("HOME") = "${custom}"`));
  assert.ok(text.includes(env.PATH));
  if (process.platform === 'win32') {
    const desktop = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.12.1.0_x64__2p2nqsd0c76g0\\app\\resources';
    const updated = { ...env, CODEX_BIN: 'codex:windows-app', PATH: desktop + ';' + env.PATH };
    assert.equal(await autostartCommand(['enable'], { env: updated, platform: windows, output: { write() {} } }), 0);
    assert.equal(fs.readFileSync(entry).subarray(2).toString('utf16le'), text);
  }
  assert.equal(autostartEnabled({ env, platform: windows }), true);
  assert.equal(fs.existsSync(path.join(profile, '.ov-superagent')), false);
  assert.equal(await autostartCommand(['disable'], { env, platform: windows, output: { write() {} } }), 0);
  assert.equal(fs.existsSync(entry), false);
});

test('Windows: use the launcher home for Codex and keep PATH when its source is unknown',
  { skip: process.platform !== 'win32' }, async t => {
    const homeDir = home(t);
    const install = path.join(homeDir, '.ov-superagent');
    fs.mkdirSync(path.join(install, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(install, 'bin', 'ov-superagent.cmd'), '');
    const desktop = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.12.1.0_x64__2p2nqsd0c76g0\\app\\resources';
    const file = path.join(install, 'config.json');
    const enable = async overrides => {
      const env = { APPDATA: homeDir, PATH: desktop + ';C:\\tools', ...overrides };
      assert.equal(await autostartCommand(['enable'], { homeDir, env, platform: windows, output: { write() {} } }), 0);
      const entry = path.join(homeDir, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'superagent-autostart.vbs');
      return fs.readFileSync(entry, 'utf16le');
    };
    assert.ok((await enable()).includes(desktop));
    for (const invalid of ['{', '{"env":{"CODEX_BIN":"codex:windows-app"}}']) {
      fs.writeFileSync(file, invalid);
      assert.ok((await enable()).includes(desktop));
      assert.equal(fs.readFileSync(file, 'utf8'), invalid);
    }
    fs.writeFileSync(file, JSON.stringify({ version: 1, defaultInstance: 'a', env: { CODEX_BIN: 'codex:windows-app' },
      agents: [{ id: 'a', displayName: 'a', channel: 'weixin', connectors: ['weixin'], model: 'codex:', port: 3738,
        dataDir: path.join(homeDir, 'data'), workspace: path.join(homeDir, 'ws'), ovConfig: path.join(homeDir, 'ov.json') }] }));
    const script = await enable({ HOME: path.join(homeDir, 'other') });
    assert.ok(!script.includes(desktop));
    assert.ok(script.includes('C:\\tools'));
    assert.ok((await enable({ CODEX_BIN: 'C:\\custom\\codex.exe' })).includes(desktop));
  });

// Execute the generated VBScript, including cmd parsing, without starting OpenViking SuperAgent.
test('Windows: Startup executes the launcher with existing or missing logs', { skip: process.platform !== 'win32' }, t => {
  const directory = path.join(home(t), '中文 home');
  const bin = path.join(directory, '.ov-superagent', 'bin');
  const logs = path.join(directory, '.ov-superagent', 'logs');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ov-superagent.cmd'), '@echo off\r\necho SUPERAGENT-START-%1\r\n');
  const script = path.join(directory, 'startup-test.vbs');
  // Wait only in the test so completion is deterministic; production is hidden/async.
  const content = startupEntry(directory, process.env.PATH).replace('shell.Run command, 0, False', 'WScript.Quit shell.Run(command, 0, True)');
  fs.writeFileSync(script, Buffer.concat([Buffer.from([255, 254]), Buffer.from(content, 'utf16le')]));
  for (const exists of [true, false]) {
    fs.rmSync(logs, { recursive: true, force: true });
    if (exists) fs.mkdirSync(logs, { recursive: true });
    const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'cscript.exe'), ['//nologo', script], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(fs.readFileSync(path.join(logs, 'autostart.log'), 'utf8'), /SUPERAGENT-START-start/);
  }
});


test('Linux root: a system unit, no user bus or linger', async (t) => {
  const directory = home(t);
  const systemUnitDir = path.join(directory, 'etc-systemd-system');
  const unitName = systemUnitName(directory);
  // A second instance gets its own unit name instead of overwriting this one.
  assert.notEqual(systemUnitName(path.join(directory, 'other')), unitName);
  assert.match(unitName, /^superagent-[0-9a-f]{8}\.service$/);
  // A user unit left by an earlier install must be retired, or it would
  // start the instance a second time once a user bus exists. Retiring it
  // must not use --now, which would stop a running instance.
  const userUnit = path.join(directory, '.config', 'systemd', 'user', 'superagent.service');
  fs.mkdirSync(path.dirname(userUnit), { recursive: true });
  fs.writeFileSync(userUnit, '[Service]\n');
  const calls = [];
  let output = '';
  const code = await autostartCommand(['enable'], {
    env: { PATH: '/usr/bin' }, homeDir: directory,
    platform: { ...posix, loginService: 'systemd' }, uid: 0, systemUnitDir,
    execFileImpl: async (command, args) => { calls.push([command, ...args]); return { stdout: '' }; },
    output: { write: (text) => { output += text; } },
  });
  assert.equal(code, 0);
  const unit = fs.readFileSync(path.join(systemUnitDir, unitName), 'utf8');
  assert.match(unit, /WantedBy=multi-user\.target/);
  // PM2 derives its paths from HOME; a system service would otherwise get
  // HOME=/root even when the instance lives elsewhere.
  assert.match(unit, new RegExp(`Environment=HOME=${literal(directory)}`));
  assert.match(unit, new RegExp(`User=${fs.statSync(directory).uid}`));
  assert.equal(fs.existsSync(userUnit), false);
  assert.deepEqual(calls, [
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'enable', unitName],
    ['systemctl', '--user', 'disable', 'superagent.service'],
    ['systemctl', '--user', 'daemon-reload'],
  ]);
  assert.equal(autostartEnabled({
    env: {}, homeDir: directory, platform: { ...posix, loginService: 'systemd' }, uid: 0, systemUnitDir,
  }), true);

  const disableCalls = [];
  const disableCode = await autostartCommand(['disable'], {
    env: { PATH: '/usr/bin' }, homeDir: directory,
    platform: { ...posix, loginService: 'systemd' }, uid: 0, systemUnitDir,
    execFileImpl: async (command, args) => { disableCalls.push([command, ...args]); return { stdout: '' }; },
    output: { write: () => {} },
  });
  assert.equal(disableCode, 0);
  assert.equal(fs.existsSync(path.join(systemUnitDir, unitName)), false);
  assert.ok(disableCalls.some((call) => call.join(' ') === `systemctl disable --now ${unitName}`));
});

test('Linux non-root without a user bus: a clear hint, no unit left behind', async (t) => {
  const directory = home(t);
  const result = await run(directory, { ...posix, loginService: 'systemd' }, 'enable', async (command) => {
    if (command === 'loginctl') return { stdout: 'yes\n' };
    throw new Error('Command failed: systemctl --user daemon-reload\nFailed to connect to bus: No medium found');
  });
  assert.equal(result.code, 1);
  assert.match(result.output, /user bus/);
  assert.match(result.output, /enable-linger/);
  assert.equal(fs.existsSync(path.join(directory, '.config', 'systemd', 'user', 'superagent.service')), false);
});
