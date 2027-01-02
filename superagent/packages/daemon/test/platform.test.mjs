import test from 'node:test';
import * as requireNative from 'node:child_process';
import { withoutCodexAppPath } from '../src/platform/codex-app.mjs';
import { readWindowsPath } from '../src/platform/runtime-path.mjs';
import { refreshRuntimePath, runtimeOverrides } from '../src/runtime-env.mjs';
import { runtimeAvailability } from '../src/runtime-availability.mjs';
import * as windows from '../src/platform/win32.mjs';
import * as posix from '../src/platform/posix.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findExecutable, executableInvocation, normalizeEnvironment, execFile, localSocketPath, isNamedPipe } from '../src/platform/index.mjs';

test('pipe identity is stable, case insensitive and scoped to the instance directory', () => {
  const one = windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent\\primary', 'actions');
  assert.ok(windows.isNamedPipe(one));
  assert.equal(one, windows.localSocketPath('c:\\users\\alice\\.ov-superagent\\primary', 'actions'));
  assert.notEqual(one, windows.localSocketPath('C:\\Users\\Alice\\.ov-superagent\\other', 'actions'));
  assert.equal(posix.localSocketPath('/tmp/superagent', 'actions'), '/tmp/superagent/actions.sock');
});

test('POSIX invocation preserves argv and executable', () => {
  const args = ['a b', '$HOME', '&|<>"'];
  assert.deepEqual(posix.executableInvocation('/usr/bin/tool', args), { command: '/usr/bin/tool', args });
});

test('execFile promisify preserves stdout/stderr object and does not evaluate arguments', async () => {
  const args = ['space value', '& echo injected', '%PATH%', 'quote"here', '$HOME'];
  const result = await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args], {});
  assert.deepEqual(JSON.parse(result.stdout), args);
  assert.equal(result.stderr, '');
});

test('Windows npm shims run Node without a command shell', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent shim '));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules', 'fixture'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'fixture', 'cli.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    fs.writeFileSync(path.join(dir, 'fixture.cmd'), '@echo off\r\n"node" "%dp0%\\node_modules\\fixture\\cli.js" %*\r\n');
    // npm also writes a POSIX shim with no extension; never choose it first.
    fs.writeFileSync(path.join(dir, 'fixture'), '#!/bin/sh\nexit 1');
    const env = { ...process.env, Path: 'C:\\missing-inherited-path', PATH: dir, Pathext: '.COM', PATHEXT: '.EXE;.CMD' };
    const found = findExecutable('fixture', env);
    assert.ok(found, 'explicit PATH must override inherited Path');
    assert.ok(found.toLowerCase().endsWith('fixture.cmd'));
    assert.ok(findExecutable('fixture', { Path: dir, Pathext: '.CMD' }));
    const childEnv = await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write(process.env.PATH)'], { env });
    assert.equal(childEnv.stdout, dir);
    const args = ['& echo injected', 'a b', '%USERPROFILE%', '"quoted"', '中文'];
    const { stdout } = await promisify(execFile)(found, args, { env });
    assert.deepEqual(JSON.parse(stdout), args);
    fs.copyFileSync(path.join(dir, 'node_modules', 'fixture', 'cli.js'), path.join(dir, 'node_modules', 'fixture', 'cli'));
    fs.writeFileSync(path.join(dir, 'extensionless.cmd'), '"%_prog%" "%dp0%\\node_modules\\fixture\\cli" %*');
    const extensionless = await promisify(execFile)(path.join(dir, 'extensionless.cmd'), args, { env });
    assert.deepEqual(JSON.parse(extensionless.stdout), args);
    fs.writeFileSync(path.join(dir, 'other.cmd'), '@echo off\necho arbitrary script');
    assert.throws(() => executableInvocation(path.join(dir, 'other.cmd'), [], { env }), /Unsupported Windows command shim/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Windows environment normalization makes lookup and child overrides consistent', () => {
  const inherited = { Path: 'C:\\old', PATH: 'C:\\new', Pathext: '.COM', PATHEXT: '.EXE;.CMD', TOKEN: 'preserved' };
  const normalized = windows.normalizeEnvironment(inherited);
  assert.deepEqual(normalized, { PATH: 'C:\\new', PATHEXT: '.EXE;.CMD', TOKEN: 'preserved' });
  assert.equal(inherited.Path, 'C:\\old');
  assert.deepEqual(windows.normalizeEnvironment({ Path: 'C:\\only', Pathext: '.CMD' }), { PATH: 'C:\\only', PATHEXT: '.CMD' });
  assert.equal(posix.normalizeEnvironment(inherited), inherited);
});

test('POSIX process wrappers preserve native overloads and Promise child handle', { skip: process.platform === 'win32' }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-overloads-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const command = path.join(directory, 'fixture');
  fs.writeFileSync(command, `#!${process.execPath}\nprocess.stdout.write('ok');`, { mode: 0o700 });
  const native = await import('node:child_process');
  const { spawn } = await import('../src/platform/index.mjs');
  const options = { env: { PATH: process.env.PATH }, timeout: 2000 };
  for (const args of [[], [options], [undefined, options], [[], options], [['-e', 'process.stdout.write("ok")'], options]]) {
    const expected = await promisify(native.execFile)(command, ...args);
    const pending = promisify(execFile)(command, ...args);
    assert.ok(pending.child?.pid);
    assert.deepEqual(await pending, expected);
    const callbackResult = await new Promise((resolve, reject) => execFile(command, ...args,
      (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })));
    assert.deepEqual(callbackResult, expected);
  }
  const { once } = await import('node:events');
  for (const invoke of [native.spawn, spawn]) {
    const child = invoke(command, { stdio: 'ignore' });
    assert.deepEqual(await once(child, 'exit'), [0, null]);
  }
});

 test('Windows rejects unsupported direct script entrypoints before spawning', () => {
  for (const command of ['C:\\tools\\test.ps1', 'script.PS1', 'script.py', 'script.sh', 'script.vbs']) {
    assert.throws(() => windows.executableInvocation(command, [], { env: { PATH: '' } }), /Unsupported Windows executable entrypoint/);
  }
  assert.deepEqual(windows.executableInvocation('pwsh.exe', ['-File', 'test.ps1'], { env: { PATH: '' } }), { command: 'pwsh.exe', args: ['-File', 'test.ps1'] });
});

test('Windows wrappers support omitted args, options-only and inherited null env', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-win-overloads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = path.join(dir, 'fixture.mjs');
  fs.writeFileSync(fixture, 'process.stdout.write("ok");');
  for (const args of [[], [{ env: null }], [undefined, { env: null }], [[], null]]) {
    const pending = promisify(windows.execFile)(fixture, ...args);
    assert.ok(pending.child?.pid);
    assert.deepEqual(await pending, { stdout: 'ok', stderr: '' });
  }
});
test('pipe names differ across daemon processes, not only instance directories', () => {
  const module = new URL('../src/platform/win32.mjs', import.meta.url).href;
  const script = `import {localSocketPath} from ${JSON.stringify(module)}; console.log(localSocketPath('C:/Users/test/.ov-superagent/data'));`;
  const { execFileSync } = requireNative;
  const first = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  const second = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.notEqual(first, second);
});

test('npm shim entrypoints remain private while invocation validates standard shims', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-shim-parse-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const entry = path.join(directory, 'node_modules', 'tool', 'bin', 'tool');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '// fixture');
  const shim = path.join(directory, 'tool.cmd');
  fs.writeFileSync(shim, String.raw`IF EXIST "%dp0%\node.exe" SET "_prog=%dp0%\node.exe"
"%_prog%" "%dp0%\node_modules\tool\bin\tool" %*`);
  const args = ['a b', '%PATH%', '& whoami'];
  assert.deepEqual(windows.executableInvocation(shim, args), { command: process.execPath, args: [entry, ...args] });
  for (const unsupported of [String.raw`"cmd.exe" "%dp0%\arbitrary.bat" %*`, 'echo arbitrary script']) {
    fs.writeFileSync(shim, unsupported);
    assert.throws(() => windows.executableInvocation(shim, args), /Unsupported Windows command shim/);
  }
});

test('Promise execFile runs the Desktop CLI with its Electron env and arguments', { skip: process.platform === 'win32' ? false : 'Windows-only shim' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-promise-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, 'DeepSeek Harness.exe');
  const entrypoint = path.join(root, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  const shim = path.join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
  fs.mkdirSync(path.dirname(entrypoint), { recursive: true });
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.copyFileSync(process.execPath, executable);
  fs.writeFileSync(entrypoint, 'process.stdout.write([process.env.ELECTRON_RUN_AS_NODE || "unset", ...process.argv.slice(2)].join(" "));');
  fs.writeFileSync(shim, String.raw`"%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*`);
  const { promisify } = await import('node:util');
  const { stdout } = await promisify(windows.execFile)(shim, ['--version']);
  assert.equal(stdout.trim(), '1 --version');
});

test('a release bin\\pm2.cmd runs that release\'s pm2 with that release\'s Node', t => {
  const release = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-release-shim-'));
  t.after(() => fs.rmSync(release, { recursive: true, force: true }));
  const shim = path.join(release, 'bin', 'pm2.cmd');
  const entry = path.join(release, 'node_modules', 'pm2', 'bin', 'pm2');
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '// fixture');
  // The batch file is not executed: the arguments never pass through cmd.exe.
  fs.writeFileSync(shim, 'echo arbitrary script');
  const args = ['start', 'a b', '%PATH%', '& whoami'];
  assert.deepEqual(windows.executableInvocation(shim, args), { command: process.execPath, args: [entry, ...args] });
  // A Windows package keeps its Node in runtime/, which is preferred when present.
  const node = path.join(release, 'runtime', 'node.exe');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, '');
  assert.deepEqual(windows.executableInvocation(shim, args), { command: node, args: [entry, ...args] });
  // Without the entrypoint it is still refused rather than handed to cmd.exe.
  fs.rmSync(entry);
  assert.throws(() => windows.executableInvocation(shim, args), /Unsupported Windows command shim/);
});

test('only the versioned Codex desktop resources directory is removed from a Windows service PATH', () => {
  const app = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1.2.0_arm64__2p2nqsd0c76g0\\app\\resources';
  const keep = ['C:\\bin', '', app + '\\tools', app.replace('2p2nqsd0c76g0', 'other'), 'D:\\codex', ''];
  const value = [keep[0], '"' + app + '\\"', app.replaceAll('\\', '/'), ...keep.slice(1)].join(';');
  assert.equal(withoutCodexAppPath(value), process.platform === 'win32' ? keep.join(';') : value);
});

test('Windows PATH expands only REG_EXPAND_SZ and retries ambiguous output as Unicode', async () => {
  const env = { SystemRoot: 'C:\\Windows', TOOLS: 'C:\\工具' };
  const row = (type, value) => Buffer.from('\r\nHKEY\\Environment\r\n    Path    ' + type + '    ' + value + '\r\n');
  const run = async (file, args) => {
    assert.equal(file, 'C:\\Windows\\System32\\reg.exe');
    assert.deepEqual([args[0], ...args.slice(2)], ['query', '/v', 'Path']);
    return { stdout: args[1].startsWith('HKLM')
      ? row('REG_EXPAND_SZ', '%TOOLS%\\bin;C:\\more tools') : row('REG_SZ', '%TOOLS%;D:\\user') };
  };
  assert.equal(await readWindowsPath({ env, run, fallback: () => assert.fail() }),
    'C:\\工具\\bin;C:\\more tools;%TOOLS%;D:\\user');
  for (const value of ['D:\\عربي', 'D:\\?', 'D:\\bad\r\nline']) {
    const read = async () => ({ stdout: row('REG_SZ', value) });
    assert.equal(await readWindowsPath({ env, run: read, fallback: () => 'D:\\目录' }), 'D:\\目录');
  }
});

test('Windows refresh picks up CLI installs and removals without overriding pins or private paths',
  { skip: process.platform !== 'win32' }, async t => {
    const { PersonalAgentDaemon } = await import('../src/daemon.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime 用户 '));
    const original = process.env.PATH;
    t.after(() => {
      process.env.PATH = original;
      fs.rmSync(root, { recursive: true, force: true });
    });
    process.env.PATH = root;
    const bin = path.join(root, 'new bin');
    fs.mkdirSync(bin);
    const shim = path.join(bin, 'agy.cmd');
    fs.writeFileSync(shim, '"node" "%dp0%\\cli.js" %*\r\n');
    fs.writeFileSync(path.join(bin, 'cli.js'), 'process.stdout.write("ACP fixture")');
    fs.writeFileSync(path.join(bin, 'other.cmd'), '');
    const daemon = new PersonalAgentDaemon({ connectors: [], lockPath: path.join(root, 'lock') });
    const offered = async () => (await daemon.runtimesAvailableHere()).agy.available;
    let current = '';
    let reads = 0;
    let now = Date.now();
    const refresh = (force = false) => refreshRuntimePath({ force, now, read: () => { reads++; return current; } });
    await refresh();
    assert.equal(await offered(), false);
    current = '"' + bin + '"';
    await refresh();
    await Promise.all([refresh(true), refresh(true)]);
    assert.equal(reads, 2);
    assert.equal(await offered(), true);
    assert.equal((await promisify(execFile)('agy', ['acp'], {})).stdout, 'ACP fixture');
    assert.equal(findExecutable('other'), null);
    assert.equal(findExecutable('agy', { PATH: '' }), null);
    const pin = { AGY_BIN: path.join(root, 'missing.exe') };
    assert.equal(runtimeAvailability(runtimeOverrides({}, pin)).agy.available, false);
    assert.equal(runtimeAvailability(runtimeOverrides({ AGY_BIN: shim }, pin)).agy.available, true);
    const first = path.join(root, 'agy.cmd');
    fs.copyFileSync(shim, first);
    assert.equal(findExecutable('agy').toLowerCase(), first.toLowerCase());
    fs.unlinkSync(first);
    now += 30_001;
    await refreshRuntimePath({ now, read: () => { throw new Error('denied'); } });
    assert.equal(await offered(), false);
    await refresh(true);
    assert.equal(await offered(), true);
    current = '';
    await refresh(true);
    assert.equal(await offered(), false);
    await refreshRuntimePath({ inherited: ';;', read: () => bin });
    assert.equal(findExecutable('agy', { PATH: root + ';;' }), null);
  });
