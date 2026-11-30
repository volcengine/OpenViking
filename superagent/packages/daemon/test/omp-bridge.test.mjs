// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EventEmitter, once } from 'node:events';
import vikaBridge from '../scripts/omp-vika-bridge.mjs';

const shim = fileURLToPath(new URL('../scripts/omp-pi-shim', import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
const temporary = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function temp(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporary.push(directory);
  return directory;
}

function fixture() {
  const root = temp('superagent-omp-');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const registry = path.join(root, 'registry');
  const sessions = path.join(root, 'sessions');
  const log = path.join(root, 'shim.log');
  for (const directory of [home, bin, registry, sessions]) fs.mkdirSync(directory);
  const omp = path.join(bin, 'omp');
  fs.writeFileSync(omp, `#!${process.platform === 'win32' ? process.env.ComSpec : '/bin/sh'}
if [ "$1" = "--version" ]; then printf '19.2.0\\n'; exit 0; fi
if [ "$1" = "models" ] && [ "$2" = "--json" ]; then
  printf '%s\\n' '{"models":[{"selector":"acme/chat","kind":"chat"}]}'
  exit 0
fi
printf '%s\\n' "$*" >> "$OMP_ARGS_LOG"
exit 0
`, { mode: 0o755 });
  return {
    root, home, bin, registry, sessions, log, omp,
    argsLog: path.join(root, 'omp-args.log'),
    env: {
      ...process.env,
      HOME: home,
      PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
      OMP_BINARY: omp,
      OMP_SESSION_REGISTRY_DIR: registry,
      OMP_SHIM_LOG: log,
      OMP_ARGS_LOG: path.join(root, 'omp-args.log'),
    },
  };
}

function runShim(f, args) {
  const result = spawnSync(python, [shim, ...args], {
    env: f.env, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const posix = { skip: process.platform === 'win32' && 'OMP launcher requires POSIX shell and Python fcntl' };

describe('OMP compatibility launcher', posix, () => {
  it('reports the actual OMP version instead of asserting the pinned one', () => {
    const f = fixture();
    assert.equal(runShim(f, ['--version']), '19.2.0\n');
  });

  it('translates CLI flags without losing resume paths that begin with a dash', () => {
    const f = fixture();
    const argv = ['--mode', 'json', '--approve', '--session-id', 'daemon-id', '--session-dir', '/sessions', '-r', '-resume.jsonl'];
    const loaded = spawnSync(python, ['-c', [
      'import importlib.machinery, json, sys',
      `m = importlib.machinery.SourceFileLoader("omp_shim", ${JSON.stringify(shim)}).load_module()`,
      'print(json.dumps(m.build_args(json.loads(sys.argv[1]))))',
    ].join(';'), JSON.stringify(argv)], { env: f.env, encoding: 'utf8' });
    assert.ifError(loaded.error);
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.deepEqual(JSON.parse(loaded.stdout), [
      ['--mode', 'json', '--yolo', '--session-dir', '/sessions', '-r', '-resume.jsonl'],
      'daemon-id', '/sessions',
    ]);
  });

  it('persists a live RPC session before the launcher exits', async () => {
    const f = fixture();
    const sessionFile = path.join(f.sessions, '2026-11-30T00-00-00-000Z_01a22d25-193e-77c9-8a33-68db106558d1.jsonl');
    const rpcOmp = path.join(f.bin, 'omp-rpc');
    const sessionJson = JSON.stringify(sessionFile);
    fs.writeFileSync(rpcOmp, [
      '#!/bin/sh',
      `printf '%s\\n' '{"type":"ready","maxFrameBytes":1048576}'`,
      'IFS= read -r negotiate',
      `printf '%s\\n' '{"type":"response","id":"shim-v2","success":true,"data":{"protocolVersion":2}}'`,
      'IFS= read -r state',
      `printf '%s\\n' '{"type":"response","id":"shim-state","success":true,"data":{"sessionId":"01a22d25-193e-77c9-8a33-68db106558d1","sessionFile":${sessionJson}}}'`,
      `: > ${JSON.stringify(sessionFile)}`,
      `printf '%s\\n' '{"type":"agent_start"}'`,
      'exec sleep 5',
      '',
    ].join('\n'), { mode: 0o755 });
    const child = spawn(python, [shim, '--mode', 'rpc', '--session-id', 'daemon-rpc', '--session-dir', f.sessions], {
      env: { ...f.env, OMP_BINARY: rpcOmp }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.write('{"type":"prompt","message":"fixture"}\n');
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC fixture timed out: ${stderr}`)), 10_000);
        child.once('error', (error) => { clearTimeout(timer); reject(error); });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`RPC fixture exited ${code}: ${stderr}`)); });
        child.stdout.on('data', () => {
          if (!stdout.includes('"type":"agent_start"')) return;
          setImmediate(() => {
            try {
              const registry = JSON.parse(fs.readFileSync(path.join(f.registry, 'daemon-rpc'), 'utf8'));
              assert.deepEqual(registry, {
                daemon: 'daemon-rpc', omp: '01a22d25-193e-77c9-8a33-68db106558d1', path: sessionFile,
              });
              assert.equal(fs.existsSync(sessionFile), true);
              clearTimeout(timer);
              resolve();
            } catch (error) {
              clearTimeout(timer);
              reject(error);
            }
          });
        });
      });
    } finally {
      child.kill('SIGKILL');
      if (child.exitCode === null) await once(child, 'exit');
    }
  });

  it('decodes v2 RPC chunks as bytes before forwarding the logical frame', () => {
    const f = fixture();
    const frame = JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '图像结果' }] } });
    const bytes = Buffer.from(frame);
    const midpoint = Math.floor(bytes.length / 2);
    const chunks = [0, 1].map((index) => JSON.stringify({
      type: 'rpc_chunk', chunkId: 'c1', index, count: 2,
      data: (index === 0 ? bytes.subarray(0, midpoint) : bytes.subarray(midpoint)).toString('base64'),
    }));
    const loaded = spawnSync(python, ['-c', [
      'import importlib.machinery, json, sys',
      `m = importlib.machinery.SourceFileLoader("omp_shim", ${JSON.stringify(shim)}).load_module()`,
      'chunks = {}',
      'out = b"".join(filter(None, (m.reassemble_chunk(c.encode(), chunks) for c in json.loads(sys.argv[1]))))',
      'sys.stdout.buffer.write(out)',
    ].join(';'), JSON.stringify(chunks)], { env: f.env, encoding: 'utf8' });
    assert.ifError(loaded.error);
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.deepEqual(JSON.parse(loaded.stdout), JSON.parse(frame));
  });

  it('maps Pi isolation to OMP discovery-off while retaining the explicit Core bridge', () => {
    const f = fixture();
    const loaded = spawnSync(python, ['-c', [
      'import importlib.machinery, json, sys',
      `m = importlib.machinery.SourceFileLoader("omp_shim", ${JSON.stringify(shim)}).load_module()`,
      'print(json.dumps(m.build_args(json.loads(sys.argv[1]))))',
    ].join(';'), JSON.stringify(['-ne', '--extension', '/daemon/pi-mcp-extension.mjs'])], { env: f.env, encoding: 'utf8' });
    assert.ifError(loaded.error);
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.deepEqual(JSON.parse(loaded.stdout), [
      ['--no-extensions', '--extension', mBridge(shim)],
      null, null,
    ]);
  });
});

function mBridge(shim) {
  return path.join(path.dirname(shim), 'omp-vika-bridge.mjs');
}

function harness({ worker = false, tool = 'task_report', shellDefault = 300, shellMax = 3600, failRegistration = false } = {}) {
  const handlers = new Map();
  const tools = [];
  const toolNames = Array.isArray(tool) ? tool : [tool];
  const calls = [];
  const active = new Set();
  const notifications = [];
  const pi = {
    zod: {
      any: () => ({ optional: () => ({}) }),
      string: () => ({}), number: () => ({}), boolean: () => ({}),
      enum: () => ({}), array: () => ({}), object: () => ({}),
    },
    setLabel() {},
    registerTool(tool) {
      if (failRegistration) throw new Error('registration refused');
      tools.push(tool); active.add(tool.name);
    },
    on(name, handler) { handlers.set(name, handler); },
    getActiveTools: () => [...active],
    getAllTools: () => tools,
    setThinkingLevel: async (level) => calls.push(['thinking', level]),
    setModel: async (model) => calls.push(['model', model]),
  };
  return { pi, tools, calls, active, handlers, notifications, worker, toolNames, shellDefault, shellMax };
}

describe('OMP Vika bridge', () => {
  it('registers Core tools directly and reports readiness only after they are active', async () => {
    const f = fixture();
    const env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: JSON.stringify({ args: ['--socket', f.root, '--authority', 'a'], timeout: 1 }),
    };
    const original = process.env;
    process.env = env;
    const h = harness({ tool: ['task_report', 'openviking_read'] });
    // Replace only the network boundary with the same /v1/tools contract.
    const http = await import('node:http');
    const previousRequest = http.default.request;
    http.default.request = (_options, callback) => {
      const req = {
        on() { return req; }, once() { return req; },
        end() {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.setEncoding = () => {};
          callback(res);
          queueMicrotask(() => {
            res.emit('data', JSON.stringify({ tools: h.toolNames.map((name) => ({ name, description: 'fixture', inputSchema: { type: 'object' } })) }));
            res.emit('end');
          });
        },
      };
      return req;
    };
    try {
      const result = await vikaBridge(h.pi);
      assert.deepEqual(result, { registered: 2, total: 2, isWorker: false });
      assert.equal(h.tools[0].name, 'task_report');
      assert.equal(h.tools[1].name, 'openviking_read');
      assert.equal(h.tools[0].loadMode, 'essential');
      assert.equal(h.tools.some(({ name }) => name.startsWith('vika_')), true, 'the bridge owns runtime model/effort controls');
      const image = path.join(f.home, 'image.png');
      fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64'));
      const previous = http.default.request;
      http.default.request = (_options, callback) => {
        const req = {
          on() { return req; }, once() { return req; },
          end() {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.setEncoding = () => {};
            callback(res);
            queueMicrotask(() => {
              res.emit('data', JSON.stringify({ ok: true, result: { text: 'image attached', media: [{ path: image, mime_type: 'image/png', size: fs.statSync(image).size }] } }));
              res.emit('end');
            });
          },
        };
        return req;
      };
      const media = await h.tools[0].execute('call', {});
      http.default.request = previous;
      assert.deepEqual(media.content.map(({ type }) => type), ['text', 'image']);
      assert.equal(media.content[1].mimeType, 'image/png');
      let notified = false;
      await h.handlers.get('session_start')({}, { ui: { notify: (text) => { notified = text === 'personal-agent-mcp:ready'; } } });
      assert.equal(notified, true, 'the bridge does not mistake its own Core tools for foreign OpenViking tools');
      h.tools.push({ name: 'openviking_foreign' });
      const afterForeign = [];
      await h.handlers.get('session_start')({}, { ui: { notify: (text) => afterForeign.push(text) } });
      assert.deepEqual(afterForeign, ['personal-agent-mcp:failed'], 'a genuinely foreign OpenViking tool still fails closed');
    } finally {
      http.default.request = previousRequest;
      process.env = original;
    }
  });

  it('reports failed readiness when a Core tool cannot be registered', async () => {
    const f = fixture();
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: JSON.stringify({ args: ['--socket', f.root, '--authority', 'a'], timeout: 1 }),
    };
    const h = harness({ failRegistration: true });
    const http = await import('node:http');
    const previousRequest = http.default.request;
    http.default.request = (_options, callback) => {
      const req = {
        on() { return req; }, once() { return req; },
        end() {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.setEncoding = () => {};
          callback(res);
          queueMicrotask(() => {
            res.emit('data', JSON.stringify({ tools: h.toolNames.map((name) => ({ name, description: 'fixture', inputSchema: { type: 'object' } })) }));
            res.emit('end');
          });
        },
      };
      return req;
    };
    try {
      const result = await vikaBridge(h.pi);
      assert.deepEqual(result, { registered: 0, total: 1, isWorker: false });
      const notifications = [];
      await h.handlers.get('session_start')({}, { ui: { notify: (text) => notifications.push(text) } });
      assert.deepEqual(notifications, ['personal-agent-mcp:failed']);
    } finally {
      http.default.request = previousRequest;
      process.env = original;
    }
  });
});
