// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SealToReplace, claudeHooks, codexHooks, noteFor, piExtension } from '../index.mjs';
import { SECRET, reference, startVault } from './vault.mjs';

// Runs the hook as the CLI does: the command line through a shell.
function run(command, event) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code ? reject(new Error(`exit ${code}`)) : resolve(out ? JSON.parse(out) : null)));
    child.stdin.end(JSON.stringify(event));
  });
}
const pre = (tool) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command: `run ${reference()}` } });
const post = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: SECRET, interrupted: false } };

it('stores a new secret once and hands out its reference', async (t) => {
  const vault = await startVault(t);
  const sealer = new SealToReplace(vault);
  assert.equal(await sealer.seal(`密钥是 ${SECRET}`), `密钥是 ${SECRET}`, 'a secret nobody typed is not stored');
  const text = await sealer.seal(`😀密钥是${SECRET}。`, { enroll: true });
  assert.equal(text, `😀密钥是${reference()}。`);
  assert.equal(await sealer.seal(`again ${SECRET}`, { enroll: true }), `again ${reference()}`);
  assert.equal(vault.calls.filter(({ body }) => body.values).length, 1);
  assert.ok(noteFor(text).includes(reference()));
  assert.equal(noteFor('nothing'), '');
  assert.equal(vault.calls[0].key, 'k');
  assert.deepEqual(await sealer.unseal('Bash', { command: text }), { value: { command: `😀密钥是${SECRET}。` }, replaced: 1 });
});

it('asks nothing of the server for a text without secrets', async (t) => {
  const vault = await startVault(t);
  const value = { text: 'hello there', list: ['token = next()', 'sk-your_key_here_1234567890'] };
  assert.equal(await new SealToReplace(vault).seal(value, { enroll: true }), value);
  assert.equal(vault.calls.length, 0);
});

it('asks whether the server has Privacy; one that is down counts as having it', async (t) => {
  const vault = await startVault(t);
  const supported = async (status) => { vault.status = status; return new SealToReplace(vault).supported(); };
  assert.equal(await new SealToReplace({ ...vault, fetch: async () => new Response('{}') }).supported(), false, 'a server that answers anything');
  assert.deepEqual([await supported(200), await supported(404), await supported(401), await supported(429), await supported(503)], [true, false, false, true, true]);
});

it('without OpenViking cuts typed secrets out, does not ask again at once, and runs no call with references', async (t) => {
  const vault = await startVault(t);
  let time = 0;
  const sealer = new SealToReplace({ ...vault, now: () => time });
  vault.status = 503;
  assert.match((await sealer.seal({ text: `key ${SECRET} end` }, { enroll: true })).text, /^key \[secret removed: .*\] end$/);
  assert.equal(await sealer.seal(SECRET), SECRET);
  assert.equal(vault.calls.length, 1);
  assert.match((await sealer.unseal('Bash', { command: reference() })).deny, /did not run/);
  vault.status = 200;
  time = 60_000;
  assert.equal(await sealer.seal(SECRET, { enroll: true }), reference());
});

it('hands items on in the order they came, and past a handler that throws', async (t) => {
  const vault = await startVault(t);
  const sealer = new SealToReplace(vault);
  const seen = [];
  const handle = sealer.inOrder(async (text) => { await delay(text === 'first one' ? 50 : 0); return sealer.seal(text); }, (text) => { seen.push(text); if (text === 'first one') throw new Error('x'); });
  const results = await Promise.allSettled([handle('first one'), handle('second one')]);
  assert.deepEqual(seen, ['first one', 'second one']);
  assert.deepEqual(results.map(({ status }) => status), ['rejected', 'fulfilled']);
});

it('Claude Code: the tool gets the value, the model the reference', async (t) => {
  const { configPath } = await startVault(t, { stored: [SECRET] });
  const { command } = claudeHooks(configPath, { keep: 'personal_agent' }).PreToolUse[0].hooks[0];
  assert.deepEqual((await run(command, pre('Bash'))).hookSpecificOutput.updatedInput, { command: `run ${SECRET}` });
  // A chat or another model would read these arguments.
  for (const tool of ['Agent', 'mcp__personal_agent__send_message']) assert.equal(await run(command, pre(tool)), null);
  assert.deepEqual((await run(command, post)).hookSpecificOutput.updatedToolOutput, { stdout: reference(), interrupted: false });
  assert.equal(await run(command, { ...post, tool_response: { stdout: 'nothing here' } }), null);
});

it('Codex: a sealed result comes back as the reason of a block; a failure denies the call', async (t) => {
  const vault = await startVault(t, { stored: [SECRET] });
  const args = codexHooks(vault.configPath, { args: ['-c', 'hooks.PreToolUse=[{hooks=[{type="command",command="x"}]}]'] });
  assert.match(args[1], /^hooks\.PreToolUse=\[\{.*command="x".*\},\{.*--codex.*\}\]$/);
  const command = JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(args[3])[1]);
  assert.deepEqual(await run(command, { ...post, tool_response: SECRET }), { decision: 'block', reason: reference() });
  vault.status = 503;
  assert.equal((await run(command, pre('shell'))).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(await run(command, post), null);
});

it('Pi: the same through its extension', async (t) => {
  const vault = await startVault(t, { stored: [SECRET] });
  const { args, env } = piExtension(vault.configPath, { keep: 'personal_agent' });
  Object.assign(process.env, env);
  t.after(() => { for (const key of Object.keys(env)) delete process.env[key]; });
  const handlers = {};
  (await import(args[1])).default({ on: (name, handler) => { handlers[name] = handler; } });
  const call = { toolName: 'bash', input: { command: reference() } };
  assert.equal(await handlers.tool_call(call), undefined);
  assert.equal(call.input.command, SECRET);
  const image = { type: 'image', data: 'x' };
  const sealed = await handlers.tool_result({ toolName: 'bash', content: [{ type: 'text', text: SECRET }, image], details: { out: SECRET } });
  assert.deepEqual([sealed.content, sealed.details], [[{ type: 'text', text: reference() }, image], { out: reference() }]);
  assert.equal(await handlers.tool_result({ toolName: 'mcp__personal_agent__x', content: [{ type: 'text', text: SECRET }] }), undefined);
  vault.status = 503;
  assert.equal((await handlers.tool_call({ toolName: 'bash', input: { command: reference() } })).block, true);
});

it('adds nothing without a config', () => {
  const hooks = { Stop: [] };
  assert.equal(claudeHooks('', { hooks }), hooks);
  assert.deepEqual([codexHooks(''), piExtension('')], [[], { args: [], env: {} }]);
});
