// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COPILOT_HEADLESS_ARGS } from '../../daemon/src/copilot-runtime.mjs';
import { probeAcp, probeAgyAcp, probeAppServer, probeCopilotHeadless, probeDroidJsonRpc } from '../src/runtime-probe.mjs';

// Windows terminates a process instead of delivering SIGKILL, so the probe's
// timeout is observed as an exit rather than a signal there.
const killed = process.platform === 'win32'
  ? (child) => child.exitCode !== null
  : (child) => child.signalCode === 'SIGKILL';

function fixture(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-app-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fake-cli');
  fs.writeFileSync(bin, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const children = [];
  const closed = [];
  const spawnImpl = (...args) => {
    // Run this JS fixture through the test interpreter. A freshly created
    // executable's platform launch latency is not part of the protocol bound.
    const child = spawn(process.execPath, [args[0], ...args[1]], args[2]);
    children.push(child);
    closed.push(once(child, 'close'));
    return child;
  };
  return { bin, dir, children, closed, options: { env: { PATH: dir, HOME: dir }, spawnImpl, timeoutMs: 1000 } };
}

test('probe initializes stdio and exits without creating a thread or running a turn', async (t) => {
  const f = fixture(t, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['app-server', '--listen', 'stdio://'])) process.exit(2);
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const request = JSON.parse(line);
      fs.appendFileSync(process.env.HOME + '/requests', request.method + '\\n');
      if (request.method === 'initialize') {
        process.stdout.write('{"id":1,"res');
        setTimeout(() => process.stdout.write('ult":{}}\\n'), 5);
      } else if (request.method !== 'initialized') process.exit(3);
    });
  `);
  assert.equal((await probeAppServer(f.bin, f.options)).compatible, true);
  await Promise.all(f.closed);
  const requests = fs.readFileSync(path.join(f.dir, 'requests'), 'utf8').trim().split('\n');
  assert.equal(requests[0], 'initialize');
  assert.ok(requests.every((method) => ['initialize', 'initialized'].includes(method)));
  assert.ok(killed(f.children[0]), 'the probe terminates an unresponsive child');
});

test('probe rejects a CLI that exits successfully without speaking app-server', async (t) => {
  const f = fixture(t, 'process.exit(0)');
  const result = await probeAppServer(f.bin, f.options);
  assert.equal(result.compatible, false);
  assert.match(result.reason, /exited before initialize/);
});

test('probe preserves useful stderr but redacts secrets split across chunks', async (t) => {
  const f = fixture(t, `
    process.stderr.write('unrecognized app-server; Authorization: Bearer sup');
    setTimeout(() => { process.stderr.write('er-secret-value\\n'); process.exit(1); }, 5);
  `);
  const result = await probeAppServer(f.bin, f.options);
  assert.equal(result.compatible, false);
  assert.match(result.reason, /unrecognized app-server/);
  assert.doesNotMatch(result.reason, /super-secret-value/);
});

test('probe times out and terminates an unresponsive CLI', async (t) => {
  const f = fixture(t, 'setInterval(() => {}, 1000)');
  const result = await probeAppServer(f.bin, { ...f.options, timeoutMs: 100 });
  assert.equal(result.compatible, false);
  assert.match(result.reason, /timed out/);
  await Promise.all(f.closed);
  assert.ok(killed(f.children[0]), 'the probe terminates an unresponsive child');
});

test('probe rejects a JSON-RPC initialize error', async (t) => {
  const f = fixture(t, `process.stdin.once('data', () => {
    process.stdout.write('{"id":1,"error":{"code":-32601,"message":"method not found"}}\\n');
  });`);
  assert.equal((await probeAppServer(f.bin, f.options)).compatible, false);
  await Promise.all(f.closed);
});

test('probe bounds output from a misbehaving CLI and kills it', async (t) => {
  const f = fixture(t, `process.stdout.write('x'.repeat(100000)); setInterval(() => {}, 1000);`);
  const result = await probeAppServer(f.bin, f.options);
  assert.equal(result.compatible, false);
  assert.match(result.reason, /exceeded 64 KiB/);
  await Promise.all(f.closed);
});

test('probe handles a spawn error without an unhandled rejection', async () => {
  const result = await probeAppServer('/not-used', { spawnImpl: () => { throw new Error('missing executable'); } });
  assert.equal(result.compatible, false);
  assert.match(result.reason, /missing executable/);
});

test('ACP probe sends only initialize to `acp` and accepts an OpenCode answer', async (t) => {
  const f = fixture(t, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['acp'])) process.exit(2);
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const request = JSON.parse(line);
      fs.appendFileSync(process.env.HOME + '/requests', line + '\\n');
      if (request.method !== 'initialize') process.exit(3);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentInfo: { name: 'OpenCode' } } }) + '\\n');
    });
  `);
  assert.equal((await probeAcp(f.bin, f.options)).compatible, true);
  await Promise.all(f.closed);
  const requests = fs.readFileSync(path.join(f.dir, 'requests'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(requests.map((request) => request.method), ['initialize']);
  assert.equal(requests[0].jsonrpc, '2.0');
  assert.equal(requests[0].params.protocolVersion, 1);
  assert.ok(killed(f.children[0]), 'the probe terminates an unresponsive child');
});

function agyServer(result) {
  return `
    const readline = require('node:readline');
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['acp'])) process.exit(2);
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const request = JSON.parse(line);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: ${JSON.stringify(result)} }) + '\\n');
    });
  `;
}

test('Antigravity probe needs the agent name, the append capability and agy 1.5.26 or newer', async (t) => {
  const append = { _meta: { antigravity: { systemPrompt: { append: true } } } };
  const good = fixture(t, agyServer({ agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' }, agentCapabilities: append }));
  assert.equal((await probeAgyAcp(good.bin, good.options)).compatible, true);
  await Promise.all(good.closed);

  const eager = fixture(t, agyServer({ agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' }, agentCapabilities: append }));
  const tooOld = await probeAgyAcp(eager.bin, eager.options);
  assert.equal(tooOld.compatible, false);
  assert.match(tooOld.reason, /agy 1\.5\.25 is too old; .*1\.5\.26 or newer/);
  await Promise.all(eager.closed);

  const other = fixture(t, agyServer({ agentInfo: { name: 'OpenCode' } }));
  const refused = await probeAgyAcp(other.bin, other.options);
  assert.equal(refused.compatible, false);
  assert.match(refused.reason, /unrecognised ACP agent/);
  await Promise.all(other.closed);

  const old = fixture(t, agyServer({ agentInfo: { name: 'Antigravity ACP Server' }, agentCapabilities: {} }));
  const stale = await probeAgyAcp(old.bin, old.options);
  assert.equal(stale.compatible, false);
  assert.match(stale.reason, /cannot append a system prompt/);
  await Promise.all(old.closed);
});

test('ACP probe rejects an initialize error', async (t) => {
  const f = fixture(t, `process.stdin.once('data', () => {
    process.stdout.write('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"method not found"}}\\n');
  });`);
  const result = await probeAcp(f.bin, f.options);
  assert.equal(result.compatible, false);
  assert.match(result.reason, /ACP rejected initialize/);
  await Promise.all(f.closed);
});

// A Content-Length framed headless server that answers ping and auth.getStatus
// and records how it was launched.
const copilotServer = ({ protocolVersion = 4, authenticated = true } = {}) => `
  const fs = require('node:fs');
  fs.writeFileSync(process.env.HOME + '/launch', JSON.stringify({ args: process.argv.slice(2), home: process.env.COPILOT_HOME }));
  const reply = (id, result) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id, result });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
  };
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const head = buffer.indexOf('\\r\\n\\r\\n');
      if (head < 0) return;
      const length = Number(/Content-Length: (\\d+)/.exec(buffer.subarray(0, head).toString())[1]);
      if (buffer.length < head + 4 + length) return;
      const request = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
      buffer = buffer.subarray(head + 4 + length);
      if (request.method === 'ping') reply(request.id, { message: 'pong', protocolVersion: ${protocolVersion} });
      else if (request.method === 'auth.getStatus') reply(request.id, { isAuthenticated: ${authenticated} });
      else process.exit(3);
    }
  });
`;

test('Copilot probe: launched as the daemon launches it, in a throwaway COPILOT_HOME, it reports the login', async (t) => {
  const signedIn = fixture(t, copilotServer());
  assert.deepEqual(await probeCopilotHeadless(signedIn.bin, signedIn.options), { compatible: true, reason: '', loggedIn: true });
  await Promise.all(signedIn.closed);
  const launch = JSON.parse(fs.readFileSync(path.join(signedIn.dir, 'launch'), 'utf8'));
  assert.deepEqual(launch.args, COPILOT_HEADLESS_ARGS);
  assert.match(launch.home, /superagent-copilot-probe-/);
  assert.equal(fs.existsSync(launch.home), false, 'the probe home is removed');

  const signedOut = fixture(t, copilotServer({ authenticated: false }));
  assert.deepEqual(await probeCopilotHeadless(signedOut.bin, signedOut.options), { compatible: true, reason: '', loggedIn: false });
  await Promise.all(signedOut.closed);
});

test('Copilot probe: a server too old for the driver, or a CLI with no headless server, is incompatible', async (t) => {
  const old = fixture(t, copilotServer({ protocolVersion: 2 }));
  const tooOld = await probeCopilotHeadless(old.bin, old.options);
  assert.equal(tooOld.compatible, false);
  assert.match(tooOld.reason, /headless protocol 2 is older than 3; update GitHub Copilot CLI/);
  await Promise.all(old.closed);

  const silent = fixture(t, 'process.exit(0)');
  const none = await probeCopilotHeadless(silent.bin, silent.options);
  assert.equal(none.compatible, false);
  assert.match(none.reason, /Copilot headless/);
  await Promise.all(silent.closed);
});

// A droid in stream-jsonrpc mode that answers droid.initialize_session with
// `result`, or with `error` under id null as for a frame it cannot read.
const droidServer = (answer) => `
  const fs = require('node:fs');
  const readline = require('node:readline');
  fs.writeFileSync(process.env.HOME + '/launch', JSON.stringify({ args: process.argv.slice(2), home: process.env.FACTORY_HOME_OVERRIDE }));
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method !== 'droid.initialize_session' || request.factoryApiVersion !== '1.0.0') process.exit(3);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', type: 'response', ...${JSON.stringify(answer)}, id: ${answer.error ? 'null' : 'request.id'} }) + '\\n');
  });
`;

test('Droid probe: a session call answered in a throwaway FACTORY_HOME_OVERRIDE is compatible', async (t) => {
  const good = fixture(t, droidServer({ result: { sessionId: 'dr-1', availableModels: [{ id: 'gpt-6-sol' }] } }));
  assert.deepEqual(await probeDroidJsonRpc(good.bin, good.options), { compatible: true, reason: '' });
  await Promise.all(good.closed);
  const launch = JSON.parse(fs.readFileSync(path.join(good.dir, 'launch'), 'utf8'));
  assert.deepEqual(launch.args, ['exec', '--input-format', 'stream-jsonrpc', '--output-format', 'stream-jsonrpc', '--cwd', launch.home]);
  assert.match(launch.home, /superagent-droid-probe-/);
  assert.equal(fs.existsSync(launch.home), false, 'the probe home is removed');
});

test('Droid probe: a session without an id, or a request droid refuses, is incompatible', async (t) => {
  const bad = fixture(t, droidServer({ result: { sessionId: '' } }));
  const noSession = await probeDroidJsonRpc(bad.bin, bad.options);
  assert.equal(noSession.compatible, false);
  assert.match(noSession.reason, /initialize_session returned no sessionId/);
  await Promise.all(bad.closed);

  const refusing = fixture(t, droidServer({ error: { code: -32600, message: 'unsupported protocol version' } }));
  const refused = await probeDroidJsonRpc(refusing.bin, refusing.options);
  assert.equal(refused.compatible, false);
  assert.match(refused.reason, /Droid rejected droid\.initialize_session: unsupported protocol version/);
  await Promise.all(refusing.closed);
});
