// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createCompileRuntimeServer } from '../src/compile-runtime/http.mjs';
import { CompileRuntimeService } from '../src/compile-runtime/service.mjs';
import { SKILL_LIMITS } from '../src/compile-runtime/run.mjs';
import { compileRuntimeSettings } from '../src/compile-runtime/main.mjs';
import { installNodeCommand } from './fake-executable.mjs';

const SKILL = 'viking://agent/skills/llm-wiki';
const FILES = {
  [`${SKILL}/SKILL.md`]: '---\nname: llm-wiki\n---\nWrite one page per topic.',
  [`${SKILL}/templates/page.md`]: '# {{title}}',
  [`${SKILL}/big.bin`]: 'x'.repeat(300 * 1024),
};

// OpenViking's two read routes the executor calls before the CLI starts,
// answering only the user key "user-key".
function fakeOv(t, files = FILES) {
  const seen = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://ov');
    seen.push({ path: url.pathname, uri: url.searchParams.get('uri'), key: request.headers['x-api-key'], user: request.headers['x-openviking-user'] });
    if (request.headers['x-api-key'] !== 'user-key') { response.writeHead(401); return response.end('{}'); }
    const uri = url.searchParams.get('uri');
    if (url.pathname === '/api/v1/fs/ls') {
      const entries = Object.entries(files).filter(([file]) => file.startsWith(`${uri}/`))
        .map(([file, text]) => ({ uri: file, isDir: false, size: Buffer.byteLength(text) }));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ status: 'ok', result: entries }));
    }
    if (url.pathname === '/api/v1/content/download' && uri in files) {
      response.writeHead(200);
      return response.end(files[uri]);
    }
    response.writeHead(404);
    response.end('{}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => server.close());
    resolve({ url: `http://127.0.0.1:${server.address().port}`, seen });
  }));
}

// A CLI stand-in: records argv, stdin, its OpenViking env and the ov config it
// was given, then prints the events and exits. With `hang`, it waits to be killed.
function fakeCli(dir, name, events, { hang = false, code = 0 } = {}) {
  return installNodeCommand(dir, name, { commonjs: true, body: `#!/usr/bin/env node
const fs = require('node:fs');
let stdin = '';
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  const ovEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('OPENVIKING_')));
  const config = process.env.OPENVIKING_CLI_CONFIG_FILE ? JSON.parse(fs.readFileSync(process.env.OPENVIKING_CLI_CONFIG_FILE, 'utf8')) : null;
  fs.writeFileSync(${JSON.stringify(path.join(dir, `${name}.call`))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin, ovEnv, config, pid: process.pid }));
  for (const event of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(event) + '\\n');
  ${hang ? 'setInterval(() => {}, 1000);' : `process.exit(${code});`}
});
` });
}

const CLAUDE_DONE = [
  { type: 'system', subtype: 'init', session_id: 'native-1' },
  { type: 'result', result: 'Created 2 pages.', is_error: false, total_cost_usd: 0.42,
    usage: { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 300 } },
];

async function setup(t, { events = CLAUDE_DONE, runtime = 'claude', hang = false, code = 0, gatewayToken = '', files } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compile-runtime-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ov = await fakeOv(t, files);
  const cli = fakeCli(dir, runtime, events, { hang, code });
  const settings = {
    ...compileRuntimeSettings(['--ov-url', ov.url, '--runtime', runtime, '--data-dir', path.join(dir, 'data')], {}),
    claudeBin: cli, codexBin: cli, ovBin: '/opt/ov/bin/ov', gatewayToken,
  };
  const previous = process.env.OPENVIKING_API_KEY;
  process.env.OPENVIKING_API_KEY = 'host-key';
  t.after(() => { if (previous === undefined) delete process.env.OPENVIKING_API_KEY; else process.env.OPENVIKING_API_KEY = previous; });
  const service = new CompileRuntimeService({ settings });
  const server = createCompileRuntimeServer({ service, gatewayToken });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.close(); await service.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body, headers = {}) => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'user-key', 'X-OpenViking-User': 'alice', ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const call = () => JSON.parse(fs.readFileSync(path.join(dir, `${runtime}.call`), 'utf8'));
  const until = async (session, wanted, headers) => {
    for (let i = 0; i < 200; i += 1) {
      const state = await post('/runtime/v1/tasks/status', { session_id: session }, headers);
      if (wanted.includes(state.body.status)) return state.body;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`session ${session} never reached ${wanted}`);
  };
  return { dir, ov, settings, service, post, call, until };
}

const PAYLOAD = { from: ['viking://resources/papers/'], to: 'viking://resources/wiki', skill: `${SKILL}/SKILL.md`, instruction: 'Write in English.' };

describe('compile runtime executor', () => {
  it('runs a task with the CLI as the requesting user and reports its token usage', async (t) => {
    const { dir, ov, settings, post, call, until } = await setup(t);
    const accepted = await post('/runtime/v1/tasks', { task_type: 'compile', payload: PAYLOAD }, { 'Idempotency-Key': 'cmp_1' });
    assert.equal(accepted.status, 202);
    assert.match(accepted.body.session_id, /^csr_[0-9a-f]{24}$/);
    const done = await until(accepted.body.session_id, ['completed', 'failed']);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.stage, 'compile: completed');
    assert.deepEqual(done.meta.token_usage, { input_tokens: 1150, cached_input_tokens: 1000, output_tokens: 300, total_tokens: 1450 });
    assert.equal(done.meta.cost_usd, 0.42);
    assert.equal(done.result.summary, 'Created 2 pages.');
    assert.deepEqual(done.result.to, 'viking://resources/wiki');

    const run = call();
    // The prompt carries SKILL.md and names the copied attachment; the one past 256 KiB stays in OV.
    assert.match(run.stdin, /Write one page per topic\./);
    assert.match(run.stdin, /- skill\/templates\/page\.md/);
    assert.match(run.stdin, new RegExp(`- ${SKILL}/big\\.bin`));
    assert.match(run.stdin, /Write in English\./);
    assert.match(run.stdin, /## Full run/);
    assert.match(run.stdin, /\/opt\/ov\/bin\/ov write <file-uri> --from-file <local-file> --mode create {3}# new file/);
    assert.equal(fs.readFileSync(path.join(run.cwd, 'skill', 'templates', 'page.md'), 'utf8'), '# {{title}}');
    assert.ok(!fs.existsSync(path.join(run.cwd, 'skill', 'big.bin')));
    // The CLI's ov reaches OpenViking as alice, with no host OpenViking settings.
    assert.deepEqual(run.config, { url: ov.url, api_key: 'user-key', user: 'alice' });
    assert.deepEqual(Object.keys(run.ovEnv), ['OPENVIKING_CLI_CONFIG_FILE']);
    assert.ok(ov.seen.every((request) => request.key === 'user-key' && request.user === 'alice'));
    // The key goes with the run.
    assert.ok(!fs.existsSync(run.ovEnv.OPENVIKING_CLI_CONFIG_FILE));
    assert.ok(!fs.readFileSync(path.join(settings.dataDir, accepted.body.session_id, 'task.json'), 'utf8').includes('user-key'));
    // Claude Code: prompt on stdin, no MCP server, permission prompts off.
    assert.ok(run.argv.includes('--strict-mcp-config'));
    assert.ok(!run.argv.includes('--mcp-config'));
    assert.ok(run.argv.includes('--print'));
    assert.ok(!run.argv.some((arg) => arg.includes('Write one page')));
    assert.ok(fs.realpathSync(run.cwd).startsWith(dir));
  });

  it('answers the same session for the same Idempotency-Key and only to its own user', async (t) => {
    const { post, until } = await setup(t);
    const body = { task_type: 'compile', payload: PAYLOAD };
    const first = await post('/runtime/v1/tasks', body, { 'Idempotency-Key': 'cmp_same' });
    const again = await post('/runtime/v1/tasks', body, { 'Idempotency-Key': 'cmp_same' });
    assert.equal(again.body.session_id, first.body.session_id);
    await until(first.body.session_id, ['completed']);
    const bob = { 'X-API-Key': 'bob-key', 'X-OpenViking-User': 'bob' };
    assert.equal((await post('/runtime/v1/tasks/status', { session_id: first.body.session_id }, bob)).status, 404);
    assert.equal((await post('/runtime/v1/tasks/cancel', { session_id: first.body.session_id }, bob)).status, 404);
    assert.equal((await post('/runtime/v1/tasks/archive', { session_id: first.body.session_id }, bob)).status, 404);
    const archived = await post('/runtime/v1/tasks/archive', { session_id: first.body.session_id, args: {} });
    assert.deepEqual([archived.status, archived.body], [200, {}]);
    // The same key from another user is another task.
    const other = await post('/runtime/v1/tasks', body, { 'Idempotency-Key': 'cmp_same', ...bob });
    assert.notEqual(other.body.session_id, first.body.session_id);
  });

  it('cancels a running CLI: cancelling until it exits, then cancelled', async (t) => {
    const call = (id, input, output) => ({ type: 'assistant', message: { id, usage: { input_tokens: input, cache_read_input_tokens: 100, output_tokens: output } } });
    const { dir, post, until } = await setup(t, { hang: true, events: [
      { type: 'system', subtype: 'init', session_id: 'n' },
      call('m1', 10, 5), call('m1', 10, 5), call('m2', 120, 10),
    ] });
    const { body: { session_id: session } } = await post('/runtime/v1/tasks', { task_type: 'compile', payload: PAYLOAD });
    await until(session, ['running']);
    for (let i = 0; i < 200 && !fs.existsSync(path.join(dir, 'claude.call')); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const first = await post('/runtime/v1/tasks/cancel', { session_id: session });
    assert.ok(['cancelling', 'cancelled'].includes(first.body.status));
    const ended = await until(session, ['cancelled']);
    assert.equal(ended.stage, 'compile: cancelled');
    // Claude Code never printed its result: the calls it made are what counts.
    assert.deepEqual(ended.meta.token_usage, { input_tokens: 330, cached_input_tokens: 200, output_tokens: 15, total_tokens: 345 });
    const again = await post('/runtime/v1/tasks/cancel', { session_id: session });
    assert.equal(again.body.status, 'cancelled');
  });

  it('fails a task whose CLI fails, with the CLI error', async (t) => {
    const { post, until } = await setup(t, { events: [{ type: 'result', is_error: true, result: 'API Error: 529 overloaded', usage: { input_tokens: 5, output_tokens: 0 } }], code: 1 });
    const { body: { session_id: session } } = await post('/runtime/v1/tasks', { task_type: 'compile', payload: PAYLOAD });
    const done = await until(session, ['failed']);
    assert.deepEqual(done.error, { code: 'INTERNAL', message: 'API Error: 529 overloaded' });
    assert.equal(done.meta.token_usage.input_tokens, 5);
  });

  it('fails before the CLI starts when the Skill has no SKILL.md', async (t) => {
    const { dir, post, until } = await setup(t, { files: { [`${SKILL}/notes.md`]: 'x' } });
    const { body: { session_id: session } } = await post('/runtime/v1/tasks', { task_type: 'compile', payload: PAYLOAD });
    const done = await until(session, ['failed']);
    assert.equal(done.error.code, 'SKILL_INVALID');
    assert.ok(!fs.existsSync(path.join(dir, 'claude.call')));
  });

  it('tells an incremental run which sources changed and how to diff them', async (t) => {
    const { post, call, until } = await setup(t);
    const payload = { ...PAYLOAD, from: ['viking://resources/papers', 'viking://resources/new'], args: {
      changes: { base: 'b1', head: 'h2', diff_dirs: ['viking://resources/papers'], full_dirs: ['viking://resources/new'], execution: { mode: 'incremental' } },
      'session-id': 'cmp_old',
    } };
    const { body: { session_id: session } } = await post('/runtime/v1/tasks', { task_type: 'compile', payload });
    const done = await until(session, ['completed']);
    assert.deepEqual(done.meta.ignored_args, ['session-id']);
    const { stdin } = call();
    assert.match(stdin, /## Incremental run/);
    assert.match(stdin, /ov snapshot diff-paths --paths viking:\/\/resources\/papers --from b1 --to h2 -o json/);
    assert.match(stdin, /viking:\/\/resources\/new \(new source: process all of it\)/);
  });

  it('refuses bad requests before accepting them', async (t) => {
    const { post } = await setup(t, { gatewayToken: 'gw' });
    const gw = { 'X-Gateway-Token': 'gw' };
    assert.equal((await post('/runtime/v1/tasks', { task_type: 'compile', payload: PAYLOAD })).status, 401);
    assert.equal((await post('/runtime/v1/tasks', { task_type: 'compile', payload: PAYLOAD }, { ...gw, 'X-API-Key': '' })).status, 401);
    assert.equal((await post('/runtime/v1/tasks', { task_type: 'memory', payload: PAYLOAD }, gw)).status, 400);
    assert.equal((await post('/runtime/v1/tasks', { task_type: 'compile', payload: { ...PAYLOAD, from: [] } }, gw)).status, 400);
    assert.equal((await post('/runtime/v1/tasks', { task_type: 'compile', payload: { ...PAYLOAD, args: { runtime: 'pi' } } }, gw)).status, 400);
    const plan = { base: null, head: 'h', diff_dirs: ['viking://resources/papers'], full_dirs: [], execution: { mode: 'incremental' } };
    assert.equal((await post('/runtime/v1/tasks', { task_type: 'compile', payload: { ...PAYLOAD, args: { changes: plan } } }, gw)).status, 400);
    const partial = { base: 'b', head: 'h', diff_dirs: [], full_dirs: ['viking://resources/other'], execution: { mode: 'full' } };
    assert.equal((await post('/runtime/v1/tasks', { task_type: 'compile', payload: { ...PAYLOAD, args: { changes: partial } } }, gw)).status, 400);
    assert.equal((await post('/runtime/v1/tasks/status', { session_id: 'csr_none' }, gw)).status, 404);
  });

  it('runs Codex with the prompt on stdin and counts its usage', async (t) => {
    const { post, call, until } = await setup(t, { runtime: 'codex', events: [
      { type: 'thread.started', thread_id: 'th' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
      { type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 600, output_tokens: 70 } },
    ] });
    const { body: { session_id: session } } = await post('/runtime/v1/tasks', { task_type: 'compile', payload: PAYLOAD });
    const done = await until(session, ['completed', 'failed']);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.deepEqual(done.meta.token_usage, { input_tokens: 900, cached_input_tokens: 600, output_tokens: 70, total_tokens: 970 });
    const { argv } = call();
    assert.equal(argv.at(-1), '-');
    assert.ok(argv.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(argv.includes('features.plugins=false'));
    assert.ok(!argv.some((arg) => arg.startsWith('mcp_servers.personal_agent')));
  });

  it('fails a task that was running when the executor stopped', async (t) => {
    const { settings } = await setup(t);
    const dir = path.join(settings.dataDir, 'csr_left');
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ session_id: 'csr_left', principal: 'p', status: 'running', stage: 'agent', created_at: at, updated_at: at, meta: {} }));
    fs.writeFileSync(path.join(dir, 'ovcli.conf'), '{"api_key":"user-key"}');
    const restarted = new CompileRuntimeService({ settings });
    const task = restarted.tasks.get('csr_left');
    assert.equal(task.status, 'failed');
    assert.equal(task.error.code, 'UNAVAILABLE');
    assert.ok(!fs.existsSync(path.join(dir, 'ovcli.conf')));
  });

  it('keeps attachments within VikingBot\'s bounds', () => {
    assert.deepEqual(SKILL_LIMITS, { files: 32, fileBytes: 256 * 1024, totalBytes: 1024 * 1024 });
  });
});
