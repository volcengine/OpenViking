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
import http from 'node:http';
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
      'daemon-id', '/sessions', false,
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
      `printf '%s\\n' '{"type":"session","id":"01a22d25-193e-77c9-8a33-68db106558d1"}' > ${JSON.stringify(sessionFile)}`,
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
      null, null, false,
    ]);
  });
});

function mBridge(shim) {
  return path.join(path.dirname(shim), 'omp-vika-bridge.mjs');
}

async function coreFixture(t, tools, { onCall = null } = {}) {
  const socketPath = path.join(temp('superagent-omp-core-'), 'actions.sock');
  const received = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = body ? JSON.parse(body) : null;
    if (request.method === 'GET' && request.url === '/v1/tools') {
      response.end(JSON.stringify({ tools }));
      return;
    }
    received.push(input);
    const result = onCall ? await onCall(input) : { text: 'ok', data: {} };
    response.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { socketPath, received };
}

function coreConfig(socketPath) {
  return JSON.stringify({ args: ['--socket', socketPath, '--authority', 'a'], timeout: 2 });
}

function fixtureZod(onEnum = () => {}) {
  // OMP validates these schemas before execute. Closed objects reject unknown
  // keys, while records and explicitly open objects preserve them.
  const schema = (parse, optional = false) => ({
    parse: (value) => {
      if (optional && value === undefined) return undefined;
      return parse(value);
    },
    safeParse: (value) => {
      try { return { success: true, data: schema(parse, optional).parse(value) }; }
      catch (error) { return { success: false, error: { issues: [{ path: [], message: error.message }] } }; }
    },
    superRefine: (refine) => schema((value) => {
      const parsed = parse(value);
      const issues = [];
      refine(parsed, { addIssue: (issue) => issues.push(issue.path?.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message) });
      assert.deepEqual(issues, [], issues.map((issue) => issue.message).join('; '));
      return parsed;
    }, optional),
    optional: () => schema(parse, true),
  });
  const z = {
    any: () => schema((value) => value),
    string: () => {
      const node = schema((value) => {
        assert.equal(typeof value, 'string');
        return value;
      });
      node.min = (length) => schema((value) => {
        assert.equal(typeof value, 'string');
        assert.ok(value.length >= length);
        return value;
      });
      return node;
    },
    number: () => schema((value) => {
      assert.equal(typeof value, 'number');
      return value;
    }),
    boolean: () => schema((value) => {
      assert.equal(typeof value, 'boolean');
      return value;
    }),
    enum: (values) => {
      onEnum(values);
      return schema((value) => {
        assert.equal(values.includes(value), true, `${value} is not an allowed enum value`);
        return value;
      });
    },
    array: (item) => schema((value) => {
      assert.equal(Array.isArray(value), true);
      return value.map((entry) => item.parse(entry));
    }),
    object: (shape) => {
      const node = schema((value) => {
        assert.equal(typeof value === 'object' && value !== null && !Array.isArray(value), true);
        const parsed = {};
        for (const [key, child] of Object.entries(shape)) {
          const result = child.parse(value[key]);
          if (result !== undefined) parsed[key] = result;
        }
        return parsed;
      });
      node.passthrough = () => schema((value) => {
        const parsed = node.parse(value);
        for (const [key, item] of Object.entries(value)) {
          if (!Object.hasOwn(shape, key)) parsed[key] = item;
        }
        return parsed;
      });
      node.strict = () => schema((value) => {
        const unknown = Object.keys(value).filter((key) => !Object.hasOwn(shape, key));
        assert.deepEqual(unknown, [], `unknown keys rejected: ${unknown.join(', ')}`);
        return node.parse(value);
      });
      return node;
    },
    record: (_key, value) => schema((input) => {
      assert.equal(typeof input === 'object' && input !== null && !Array.isArray(input), true);
      return Object.fromEntries(Object.entries(input).map(([key, entry]) => [key, value.parse(entry)]));
    }),
  };
  return z;
}

function harness({ worker = false, tool = 'task_report', shellDefault = 300, shellMax = 3600, failRegistration = false, modelResult = true, models = {} } = {}) {
  const handlers = new Map();
  const tools = [];
  const toolNames = Array.isArray(tool) ? tool : [tool];
  const calls = [];
  const active = new Set();
  const notifications = [];
  const modelEnums = [];
  const pi = {
    zod: fixtureZod((values) => modelEnums.push(values)),
    setLabel() {},
    registerTool(tool) {
      if (failRegistration) throw new Error('registration refused');
      tools.push(tool); active.add(tool.name);
    },
    on(name, handler) {
      const current = handlers.get(name);
      if (current) current.push(handler);
      else handlers.set(name, [handler]);
    },
    getActiveTools: () => [...active],
    getAllTools: () => tools,
    setThinkingLevel: async (level) => calls.push(['thinking', level]),
    setModel: async (model) => { calls.push(['model', model]); return typeof modelResult === 'function' ? modelResult(model) : modelResult; },
    models: { resolve: (selector) => models[selector] ?? null },
  };
  return { pi, tools, calls, active, handlers, notifications, worker, toolNames, shellDefault, shellMax, modelEnums };
}

async function emit(h, name, event, context) {
  let result;
  for (const handler of h.handlers.get(name) ?? []) {
    const next = await handler(event, context);
    if (next !== undefined && result === undefined) result = next;
  }
  return result;
}

describe('OMP Vika bridge', () => {
  it('registers Core tools directly and reports readiness only after they are active', async (t) => {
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
    const image = path.join(f.home, 'image.png');
    fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64'));
    const tools = h.toolNames.map((name) => ({ name, description: 'fixture', inputSchema: { type: 'object' } }));
    const core = await coreFixture(t, tools, {
      onCall: () => ({ text: 'image attached', media: [{ path: image, mime_type: 'image/png', size: fs.statSync(image).size }] }),
    });
    process.env.PERSONAL_AGENT_MCP_CONFIG = coreConfig(core.socketPath);
    try {
      const result = await vikaBridge(h.pi);
      assert.deepEqual(result, { registered: 2, total: 2, isWorker: false });
      assert.equal(h.tools[0].name, 'task_report');
      assert.equal(h.tools[1].name, 'openviking_read');
      assert.equal(h.tools[0].loadMode, 'essential');
      assert.equal(h.tools.some(({ name }) => name.startsWith('vika_')), true, 'the bridge owns runtime model/effort controls');
      const modelTool = h.tools.find(({ name }) => name === 'vika_switch_model');
      assert.match(modelTool.description, /provider\/model selector/);
      assert.equal(h.modelEnums.some((values) => values.includes('stepfun/step-5')), false,
        'the model tool must not truncate the live catalogue to a fixed enum');
      assert.doesNotThrow(() => modelTool.parameters.parse({ model: 'acme/new-chat' }));
      const media = await h.tools[0].execute('call', {});
      assert.deepEqual(media.content.map(({ type }) => type), ['text', 'image']);
      assert.equal(media.content[1].mimeType, 'image/png');
      // An OMP tool call's abort signal must cancel the Core request too.
      const cancelled = new AbortController();
      const aborted = h.tools[1].execute('call', {}, cancelled.signal);
      cancelled.abort();
      await assert.rejects(() => aborted, { name: 'AbortError' });
      assert.equal(core.received.some((call) => call.tool === 'openviking_read'), false,
        'an aborted call never reaches Core');
      let notified = false;
      await emit(h, 'session_start', {}, { ui: { notify: (text) => { notified = text === 'personal-agent-mcp:ready'; } } });
      assert.equal(notified, true, 'the bridge does not mistake its own Core tools for foreign OpenViking tools');
      h.tools.push({ name: 'openviking_foreign' });
      const afterForeign = [];
      await emit(h, 'session_start', {}, { ui: { notify: (text) => afterForeign.push(text) } });
      assert.deepEqual(afterForeign, ['personal-agent-mcp:failed'], 'a genuinely foreign OpenViking tool still fails closed');
    } finally {
      process.env = original;
    }
  });

  it('reports failed readiness when a Core tool cannot be registered', async (t) => {
    const f = fixture();
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: JSON.stringify({ args: ['--socket', f.root, '--authority', 'a'], timeout: 1 }),
    };
    const h = harness({ failRegistration: true });
    const tools = h.toolNames.map((name) => ({ name, description: 'fixture', inputSchema: { type: 'object' } }));
    const core = await coreFixture(t, tools);
    process.env.PERSONAL_AGENT_MCP_CONFIG = coreConfig(core.socketPath);
    try {
      const result = await vikaBridge(h.pi);
      assert.deepEqual(result, { registered: 0, total: 1, isWorker: false });
      const notifications = [];
      await emit(h, 'session_start', {}, { ui: { notify: (text) => notifications.push(text) } });
      assert.deepEqual(notifications, ['personal-agent-mcp:failed']);
    } finally {
      process.env = original;
    }
  });

  it('preserves free-form schedule, delivery, card, and nested input through OMP validation into Core', async (t) => {
    const f = fixture();
    const h = harness();
    const tools = [
      {
        name: 'create_timer', description: 'fixture',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            schedule: { type: 'object' },
            delivery: { type: 'object' },
          },
          required: ['title', 'schedule', 'delivery'],
        },
      },
      {
        name: 'finish_timer_occurrence', description: 'fixture',
        inputSchema: {
          type: 'object',
          properties: {
            occurrence_id: { type: 'string' },
            delivery: {
              type: 'object',
              properties: {
                tool: { type: 'string' },
                input: { type: 'object', additionalProperties: true },
              },
              required: ['tool', 'input'],
            },
          },
          required: ['occurrence_id', 'delivery'],
        },
      },
      {
        name: 'send_message', description: 'fixture',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            card: { type: 'object' },
            card_images: { type: 'object' },
          },
        },
      },
      {
        name: 'notify_owner', description: 'fixture',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' }, card: { type: 'object' } },
        },
      },
      {
        name: 'reply_message', description: 'fixture',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' }, card: { type: 'object' } },
        },
      },
    ];
    const core = await coreFixture(t, tools);
    const inputs = [
      {
        title: 'Reminder',
        schedule: {
          type: 'weekly', time: '09:30', timezone: 'Asia/Shanghai',
          days: ['monday', 'friday'],
          constraints: { skip_holidays: true, meta: { calendar: { region: 'cn' } } },
        },
        delivery: {
          tool: 'send_message',
          input: {
            text: 'Scheduled update', decision_id: 'event-42',
            card: {
              schema: 'card.v2', header: { title: 'Scheduled update' },
              body: { elements: [{ tag: 'markdown', content: '**Hello**' }] },
            },
            card_images: { cover: { path: '/tmp/cover.png', mime_type: 'image/png', size: 12 } },
          },
        },
      },
      {
        occurrence_id: 'tm_fixture:1',
        delivery: {
          tool: 'send_message',
          input: {
            text: 'Timer result', decision_id: 'event-42',
            card: { schema: 'card.v2', body: { elements: [{ tag: 'markdown', content: 'Done' }] } },
            card_images: { cover: { path: '/tmp/cover.png', size: 12 } },
          },
        },
      },
      {
        text: 'Card message',
        card: { schema: 'card.v2', body: { elements: [{ tag: 'markdown', content: 'Body' }] } },
        card_images: { cover: { path: '/tmp/cover.png', size: 12 } },
      },
      {
        text: 'Owner card',
        card: { schema: 'card.v2', body: { elements: [{ tag: 'markdown', content: 'Owner body' }] } },
      },
      {
        text: 'Reply card',
        card: { schema: 'card.v2', body: { elements: [{ tag: 'markdown', content: 'Reply body' }] } },
      },
    ];
    h.pi.registerTool({
      name: 'omp_closed_object_probe',
      description: 'OMP wire-schema behavior probe',
      parameters: h.pi.zod.object({
        schedule: h.pi.zod.object({}),
        delivery: h.pi.zod.object({}),
        card: h.pi.zod.object({}),
        input: h.pi.zod.object({ input: h.pi.zod.object({}) }),
      }),
      async execute() {},
    });
    const closed = h.tools.find(({ name }) => name === 'omp_closed_object_probe');
    assert.deepEqual(closed.parameters.parse({
      schedule: inputs[0].schedule,
      delivery: inputs[0].delivery,
      card: inputs[2].card,
      input: { input: inputs[1].delivery.input },
    }), { schedule: {}, delivery: {}, card: {}, input: { input: {} } }, 'a closed empty schema strips its input');
    h.tools.length = 0;
    h.active.clear();
    const expected = inputs.map((input) => structuredClone(input));
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: coreConfig(core.socketPath),
    };
    try {
      await vikaBridge(h.pi);
      for (const [index, input] of inputs.entries()) {
        const tool = h.tools.find(({ name }) => name === tools[index].name);
        const parsed = tool.parameters.parse(input);
        assert.deepEqual(parsed, input, `OMP validation must preserve ${tools[index].name} arguments`);
        const result = await tool.execute('call', parsed);
        assert.deepEqual(result.details, { data: {} });
        assert.deepEqual(core.received.at(-1), { tool: tools[index].name, input: expected[index] });
      }
      assert.deepEqual(core.received, tools.map((tool, index) => ({ tool: tool.name, input: expected[index] })));
    } finally {
      process.env = original;
    }
  });

  it('preserves free-form arrays and propertyless objects through validation into Core', async (t) => {
    const f = fixture();
    const h = harness();
    const declaredOnly = {
      name: 'schema_declared_only_control', description: 'fixture',
      inputSchema: {
        type: 'object', required: ['known'],
        properties: { known: { type: 'string' } },
        additionalProperties: false,
      },
    };
    const tools = [
      {
        name: 'schema_free_form_array', description: 'fixture',
        inputSchema: {
          type: 'object', required: ['entries'],
          properties: {
            entries: { type: 'array', items: { type: 'object' } },
          },
        },
      },
      {
        name: 'schema_free_form_object', description: 'fixture',
        inputSchema: {
          type: 'object', required: ['payload'],
          properties: { payload: { type: 'object', additionalProperties: true } },
        },
      },
      {
        name: 'schema_declared_and_free_form', description: 'fixture',
        inputSchema: {
          type: 'object', required: ['known'],
          properties: {
            known: { type: 'string' },
            nested: {
              type: 'object', required: ['label'], additionalProperties: true,
              properties: { label: { type: 'string' } },
            },
          },
          additionalProperties: true,
        },
      },
    ];
    const inputs = [
      { entries: [{ type: 'markdown', content: '**First**', metadata: { order: 1 } }, { custom: 'second', options: { compact: false } }] },
      { payload: { decision_id: 'event-2', card: { schema: 'card.v2', body: { elements: [{ tag: 'markdown', content: 'Body' }] } } } },
      { known: 'declared', extra: { retained: true }, numberExtra: 42, nested: { label: 'nested', extra: ['retained'] } },
    ];
    const core = await coreFixture(t, [declaredOnly, ...tools]);
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: coreConfig(core.socketPath),
    };
    try {
      await vikaBridge(h.pi);
      const control = h.tools.find(({ name }) => name === declaredOnly.name);
      assert.throws(
        () => control.parameters.parse({ known: 'declared', reply_in_thred: 'thread-1' }),
        /unknown keys rejected: reply_in_thred/,
        'a closed Core schema rejects the misspelling instead of replying outside its thread',
      );
      for (const [index, input] of inputs.entries()) {
        const tool = h.tools.find(({ name }) => name === tools[index].name);
        const parsed = tool.parameters.parse(input);
        assert.deepEqual(parsed, input, `OMP validation must preserve ${tools[index].name} arguments`);
        const result = await tool.execute('call', parsed);
        assert.deepEqual(result.details, { data: {} });
        assert.deepEqual(core.received.at(-1), { tool: tools[index].name, input });
      }
      assert.deepEqual(core.received, tools.map((tool, index) => ({ tool: tool.name, input: inputs[index] })));
    } finally {
      process.env = original;
    }
  });

  it('fails registration instead of widening unsupported JSON Schema constructs', async (t) => {
    const f = fixture();
    const h = harness();
    const supported = [
      {
        name: 'schema_supported_control', description: 'fixture',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
      },
      {
        name: 'schema_additional_values', description: 'fixture',
        inputSchema: {
          type: 'object', required: ['known'], properties: { known: { type: 'string' } },
          additionalProperties: { type: 'string' },
        },
      },
      {
        name: 'schema_additional_record', description: 'fixture',
        inputSchema: { type: 'object', additionalProperties: { type: 'string' } },
      },
    ];
    const unsupported = [
      { name: 'schema_any_of', inputSchema: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
      { name: 'schema_one_of', inputSchema: { oneOf: [{ type: 'string' }, { type: 'number' }] } },
      { name: 'schema_all_of', inputSchema: { allOf: [{ type: 'object' }, { type: 'object' }] } },
      { name: 'schema_ref', inputSchema: { type: 'object', $ref: '#/$defs/Input' } },
      {
        name: 'schema_additional_any_of',
        inputSchema: { type: 'object', additionalProperties: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
      },
      {
        name: 'schema_nested_additional_ref',
        inputSchema: {
          type: 'object', properties: {
            nested: { type: 'object', additionalProperties: { $ref: '#/$defs/Value' } },
          },
        },
      },
    ].map((tool) => ({ description: 'fixture', ...tool }));
    const core = await coreFixture(t, [...supported, ...unsupported]);
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: coreConfig(core.socketPath),
    };
    try {
      const result = await vikaBridge(h.pi);
      assert.deepEqual(result, { registered: 3, total: 9, isWorker: false });
      assert.deepEqual(
        h.tools.filter(({ name }) => name.startsWith('schema_')).map(({ name }) => name),
        supported.map(({ name }) => name),
      );
      assert.throws(() => h.tools.find(({ name }) => name === supported[0].name).parameters.parse({ value: 42 }));
      const additional = h.tools.find(({ name }) => name === supported[1].name).parameters;
      assert.deepEqual(additional.parse({ known: 'declared', extra: 'retained' }), { known: 'declared', extra: 'retained' });
      assert.throws(() => additional.parse({ known: 'declared', extra: 42 }), /extra/);
      const record = h.tools.find(({ name }) => name === supported[2].name).parameters;
      assert.deepEqual(record.parse({ alias: 'image.png' }), { alias: 'image.png' });
      assert.throws(() => record.parse({ alias: 42 }));
      const notifications = [];
      await emit(h, 'session_start', {}, { ui: { notify: (text) => notifications.push(text) } });
      assert.deepEqual(notifications, ['personal-agent-mcp:failed'], 'a partial tool surface must not report ready');
    } finally {
      process.env = original;
    }
  });

  it('counts glob calls against the shared router work budget and blocks the seventh', async (t) => {
    const f = fixture();
    const h = harness();
    const core = await coreFixture(t, [{ name: 'task_report', description: 'fixture', inputSchema: { type: 'object' } }]);
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_WORK_TOOL_BUDGET: '6',
      PERSONAL_AGENT_SHELL_LIMIT_S: '30',
      PERSONAL_AGENT_MCP_CONFIG: coreConfig(core.socketPath),
    };
    try {
      await vikaBridge(h.pi);
      const glob = { toolName: 'glob', input: { pattern: '**/*.mjs', path: '/tmp' } };
      for (let call = 1; call <= 3; call += 1) {
        assert.equal(await emit(h, 'tool_call', { toolName: 'bash', input: { command: 'pwd' } }), undefined);
        assert.equal(await emit(h, 'tool_call', glob), undefined, `glob ${call} shares the budget with shell work`);
      }
      const blocked = await emit(h, 'tool_call', glob);
      assert.equal(blocked.block, true);
      assert.match(blocked.reason, /used your own tools 6 times/);
      assert.equal(await emit(h, 'tool_call', { toolName: 'task_report', input: {} }), undefined, 'orchestration stays available at the cap');
    } finally {
      process.env = original;
    }
  });

  it('resolves models through the ExtensionContext and reports lookup and rejection failures', async (t) => {
    const f = fixture();
    const model = { id: 'stepfun/step-5', provider: 'stepfun', api: 'openai-completions' };
    const h = harness();
    const core = await coreFixture(t, [{ name: 'task_report', description: 'fixture', inputSchema: { type: 'object' } }]);
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: coreConfig(core.socketPath),
    };
    // RegisteredToolAdapter passes runner.createContext(...) as the fifth
    // execute argument. Resolution belongs to that context, never pi.models.
    const resolvedSelectors = [];
    const context = {
      cwd: f.root,
      model: { id: 'stepfun/step-3.7-flash', provider: 'stepfun', api: 'openai-completions' },
      models: {
        current: () => context.model,
        resolve: (selector) => {
          resolvedSelectors.push(selector);
          return selector === 'stepfun/step-5' ? model : undefined;
        },
      },
    };
    try {
      await vikaBridge(h.pi);
      const tool = h.tools.find(({ name }) => name === 'vika_switch_model');
      const result = await tool.execute('call', tool.parameters.parse({ model: 'stepfun/step-5' }), undefined, undefined, context);
      assert.deepEqual(resolvedSelectors, ['stepfun/step-5']);
      assert.equal(h.calls.filter(([kind]) => kind === 'model').length, 1);
      assert.strictEqual(h.calls.find(([kind]) => kind === 'model')[1], model);
      assert.match(result.content[0].text, /模型已切换为 stepfun\/step-5/);

      const arbitrary = { provider: 'acme', id: 'new-chat' };
      const arbitraryContext = { models: { resolve: (selector) => selector === 'acme/new-chat' ? arbitrary : undefined } };
      await tool.execute('call', tool.parameters.parse({ model: 'acme/new-chat' }), undefined, undefined, arbitraryContext);
      assert.strictEqual(h.calls.filter(([kind]) => kind === 'model').at(-1)[1], arbitrary,
        'a model outside the former StepFun enum resolves through the live context');

      await assert.rejects(
        () => tool.execute('call', tool.parameters.parse({ model: 'stepfun/step-3.7-flash' }), undefined, undefined, context),
        (error) => {
          assert.match(error.message, /找不到模型.*stepfun\/step-3\.7-flash/);
          return true;
        },
      );
      assert.deepEqual(resolvedSelectors, ['stepfun/step-5', 'stepfun/step-3.7-flash']);
      assert.equal(h.calls.filter(([kind]) => kind === 'model').length, 2, 'a failed lookup must not call setModel');

      await assert.rejects(
        () => tool.execute('call', tool.parameters.parse({ model: 'stepfun/step-5' }), undefined, undefined, undefined),
        (error) => {
          assert.match(error.message, /找不到模型.*stepfun\/step-5/);
          return true;
        },
      );
      for (const [unavailable, expected] of [
        [{}, /找不到模型.*stepfun\/step-5/],
        [{ models: {} }, /resolve is not a function/],
      ]) {
        await assert.rejects(
          () => tool.execute('call', tool.parameters.parse({ model: 'stepfun/step-5' }), undefined, undefined, unavailable),
          expected,
        );
      }
      assert.equal(h.calls.filter(([kind]) => kind === 'model').length, 2, 'a missing context resolver must not call setModel');

      const rejecting = harness({ modelResult: () => false });
      await vikaBridge(rejecting.pi);
      const rejectingTool = rejecting.tools.find(({ name }) => name === 'vika_switch_model');
      const rejectingContext = { models: { resolve: () => model } };
      await assert.rejects(
        () => rejectingTool.execute('call', rejectingTool.parameters.parse({ model: 'stepfun/step-5' }), undefined, undefined, rejectingContext),
        (error) => {
          assert.match(error.message, /拒绝切换.*stepfun\/step-5/);
          return true;
        },
      );
      assert.equal(rejecting.calls.filter(([kind]) => kind === 'model').length, 1);
      assert.strictEqual(rejecting.calls.find(([kind]) => kind === 'model')[1], model);
    } finally {
      process.env = original;
    }
  });

  it('exposes every supported thinking level through vika_set_thinking', async (t) => {
    const f = fixture();
    const h = harness();
    const core = await coreFixture(t, [{ name: 'task_report', description: 'fixture', inputSchema: { type: 'object' } }]);
    const original = process.env;
    process.env = {
      ...process.env,
      HOME: f.home,
      PERSONAL_AGENT_TASK_INPUTS: '0',
      PERSONAL_AGENT_MCP_CONFIG: coreConfig(core.socketPath),
    };
    try {
      await vikaBridge(h.pi);
      const tool = h.tools.find(({ name }) => name === 'vika_set_thinking');
      const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
      for (const level of levels) {
        const result = await tool.execute('call', tool.parameters.parse({ level }), undefined, undefined, h.pi);
        assert.deepEqual(h.calls.at(-1), ['thinking', level]);
        assert.match(result.content[0].text, new RegExp(`思考档位已切换为 ${level}$`));
      }
      assert.deepEqual(h.calls, levels.map((level) => ['thinking', level]));
      assert.throws(() => tool.parameters.parse({ level: 'extreme' }));
    } finally {
      process.env = original;
    }
  });
});
