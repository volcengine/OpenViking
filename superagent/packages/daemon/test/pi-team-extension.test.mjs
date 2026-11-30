// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import piAgentTeam, { teamEnv } from '../src/pi-team-extension.mjs';

// A Pi stand-in: records what it was started with and prints one assistant
// message, or fails.
function fakePi(dir, { fail = false } = {}) {
  const file = path.join(dir, 'fake-pi.cjs');
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_TEAM_LOG, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  mcp: process.env.PERSONAL_AGENT_MCP_CONFIG ?? null,
  team: process.env.PERSONAL_AGENT_TEAM_CONFIG ?? null,
  inputs: process.env.PERSONAL_AGENT_TASK_INPUTS ?? null,
}) + '\\n');
${fail ? "process.stderr.write('model exploded'); process.exit(1);" : `
process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant',
  content: [{ type: 'text', text: 'finished the task' }], stopReason: 'stop' } }) + '\\n');`}
`);
  return file;
}

// The daemon's mint endpoint, as the extension reaches it.
async function mintServer(dir, { refuse = false, name = 'actions' } = {}) {
  const socketPath = path.join(dir, `${name}.sock`);
  const seen = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      seen.push({ authority: request.headers['x-agent-authority'], name: parsed.name });
      const payload = refuse
        ? { ok: false, error: 'Blocked: this model runtime no longer owns tool authority.' }
        : { ok: true, result: { name: parsed.name, authority: `member-${parsed.name}` } };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return { socketPath, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-team-'));
  const workdir = path.join(dir, 'work');
  fs.mkdirSync(workdir);
  const log = path.join(dir, 'children.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.FAKE_TEAM_LOG;
  process.env.FAKE_TEAM_LOG = log;
  t.after(() => { if (previous === undefined) delete process.env.FAKE_TEAM_LOG; else process.env.FAKE_TEAM_LOG = previous; });
  const extension = (config) => {
    if (config) process.env.PERSONAL_AGENT_TEAM_CONFIG = config;
    else delete process.env.PERSONAL_AGENT_TEAM_CONFIG;
    const tools = [];
    piAgentTeam({ registerTool: (tool) => tools.push(tool) });
    delete process.env.PERSONAL_AGENT_TEAM_CONFIG;
    return tools;
  };
  const children = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { dir, workdir, extension, children };
}

describe('Pi Agent Teams extension', () => {
  it('registers nothing without a team config, so a teammate cannot spawn a team', (t) => {
    const { extension } = setup(t);
    assert.deepEqual(extension(null), []);
  });

  it('spawns one teammate with its own authority and no team config', async (t) => {
    const { dir, workdir, extension, children } = setup(t);
    const mint = await mintServer(dir);
    t.after(() => mint.close());
    const pi = fakePi(dir);
    const config = teamEnv({
      socketPath: mint.socketPath, mcpPath: '/core/actions/mcp.mjs', authority: 'lead-token',
      piBin: process.execPath, args: [pi, '--mode', 'json', '-p'],
      workdir, sessionRoot: path.join(dir, 'sessions'), maxMembers: 6, memberTimeoutMs: 60_000, mcpTimeoutMs: 65,
    });
    const tools = extension(config);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'team_spawn');
    process.env.PERSONAL_AGENT_TASK_INPUTS = '1';
    t.after(() => delete process.env.PERSONAL_AGENT_TASK_INPUTS);

    const result = await tools[0].execute('call-1', { name: 'parser', brief: 'claim task-1' }, undefined, () => {});
    assert.match(result.content[0].text, /Ran 1 teammate/);
    assert.match(result.content[0].text, /parser: finished/);
    assert.match(result.content[0].text, /finished the task/);
    assert.deepEqual(mint.seen, [{ authority: 'lead-token', name: 'parser' }]);

    const [child] = children();
    assert.deepEqual(child.argv.slice(0, 3), ['--mode', 'json', '-p']);
    assert.deepEqual(child.argv.slice(-3), ['--append-system-prompt', path.join(dir, 'sessions', 'team-policy.md'), 'claim task-1']);
    assert.ok(child.argv.includes('--session-dir') && child.argv.includes(path.join(dir, 'sessions', 'parser')));
    assert.equal(child.cwd, workdir);
    const mcp = JSON.parse(child.mcp);
    assert.equal(mcp.args.at(-1), 'member-parser', 'the teammate calls the Core with its own authority');
    assert.equal(child.team, null, 'a teammate is not given a team of its own');
    assert.equal(child.inputs, null, 'and no task-input pull of the Lead');
  });

  it('runs several teammates in parallel and reports a failure without losing the others', async (t) => {
    const { dir, workdir, extension, children } = setup(t);
    const mint = await mintServer(dir);
    t.after(() => mint.close());
    const good = fakePi(dir);
    const bad = fakePi(dir, { fail: true });
    const config = teamEnv({
      socketPath: mint.socketPath, mcpPath: '/core/actions/mcp.mjs', authority: 'lead-token',
      piBin: process.execPath, args: [good, '--mode', 'json', '-p'],
      workdir, sessionRoot: path.join(dir, 'sessions'), maxMembers: 6, memberTimeoutMs: 60_000, mcpTimeoutMs: 65,
    });
    const tool = extension(config)[0];
    const result = await tool.execute('call-2', {
      members: [{ name: 'one', brief: 'do one' }, { name: 'two', brief: 'do two' }],
    }, undefined, () => {});
    assert.match(result.content[0].text, /Ran 2 teammate/);
    assert.equal(children().length, 2);
    assert.deepEqual(mint.seen.map((entry) => entry.name), ['one', 'two']);

    // A member that exits early is reported as failed, with what stderr said.
    const failing = extension(teamEnv({
      socketPath: mint.socketPath, mcpPath: '/core/actions/mcp.mjs', authority: 'lead-token',
      piBin: process.execPath, args: [bad, '--mode', 'json', '-p'],
      workdir, sessionRoot: path.join(dir, 'sessions2'), maxMembers: 6, memberTimeoutMs: 60_000, mcpTimeoutMs: 65,
    }))[0];
    const failed = await failing.execute('call-3', { brief: 'break' }, undefined, () => {});
    assert.match(failed.content[0].text, /teammate-1: failed \(exit 1: model exploded\)/);
  });

  it('refuses duplicate names, too many members, and a daemon that refuses the mint', async (t) => {
    const { dir, workdir, extension } = setup(t);
    const mint = await mintServer(dir);
    t.after(() => mint.close());
    const pi = fakePi(dir);
    const tool = extension(teamEnv({
      socketPath: mint.socketPath, mcpPath: '/core/actions/mcp.mjs', authority: 'lead-token',
      piBin: process.execPath, args: [pi], workdir, sessionRoot: path.join(dir, 'sessions'),
      maxMembers: 2, memberTimeoutMs: 60_000, mcpTimeoutMs: 65,
    }))[0];
    const duplicate = await tool.execute('c', { members: [{ name: 'a', brief: 'x' }, { name: 'a', brief: 'y' }] }, undefined, () => {});
    assert.match(duplicate.content[0].text, /its own name/);
    const tooMany = await tool.execute('c', {
      members: [{ name: 'a', brief: 'x' }, { name: 'b', brief: 'y' }, { name: 'c', brief: 'z' }],
    }, undefined, () => {});
    assert.match(tooMany.content[0].text, /at most 2 teammates/);

    const refusing = await mintServer(dir, { refuse: true, name: 'refusing' });
    t.after(() => refusing.close());
    const refused = await extension(teamEnv({
      socketPath: refusing.socketPath, mcpPath: '/core/actions/mcp.mjs', authority: 'lead-token',
      piBin: process.execPath, args: [pi], workdir, sessionRoot: path.join(dir, 'sessions3'),
      maxMembers: 2, memberTimeoutMs: 60_000, mcpTimeoutMs: 65,
    }))[0].execute('c', { brief: 'x' }, undefined, () => {});
    assert.match(refused.content[0].text, /No teammate started/);
    assert.match(refused.content[0].text, /no longer owns tool authority/);
  });
});
