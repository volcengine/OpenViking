// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { installRouterPolicy, routerShellSpec, budgetTool, waitingCommand } from '../src/dsh-host/router-policy.mjs';
import { RouterToolBudget } from '../src/router-tool-budget.mjs';
function harness(check) {
  const events = {}; let guard;
  installRouterPolicy({ on(n, f) { events[n] = f; }, tools: { guard(f) { guard = f; } } }, {},
    { signal: new AbortController().signal, check });
  return { events, guard, call(name, command) { return { name, arguments: { command }, token: Symbol(), signal: new AbortController().signal }; } };
}
test('DSH native aliases share Core budget, dispatch denial survives later allow, bridge and cleanup exempt', async () => {
  const budget = new RouterToolBudget(); const h = harness(async name => budget.check(name));
  for (const name of ['read_image', 'pwsh', 'write', 'edit', 'job_list', 'job_output']) {
    const e = h.call(name, 'echo ok'); assert.equal((await h.events['tools/pre-execute'](e, async () => ({ kind: 'allow' }))).kind, 'allow');
    assert.equal(h.guard(e), undefined); h.events['tools/result'](e);
  }
  const e = h.call('read'); assert.equal((await h.events['tools/pre-execute'](e, async () => ({ kind: 'allow' }))).kind, 'deny');
  assert.match(h.guard(e), /6 times/);
  for (const name of ['job_kill', 'skill', 'mcp__personal_agent__task_create']) assert.equal(h.guard(h.call(name)), undefined);
  budget.reset(); const next = h.call('read'); await h.events['tools/pre-execute'](next, async () => ({ kind: 'allow' })); assert.equal(h.guard(next), undefined);
});
test('parallel repeated admission is checked once; failure is closed without retry', async () => {
  let calls = 0; const h = harness(async () => { calls++; await new Promise(r => setImmediate(r)); throw Error('offline'); });
  const e = h.call('bash'); await Promise.all([1,2].map(() => h.events['tools/pre-execute'](e, async () => ({kind:'allow'}))));
  assert.equal(calls, 1); assert.match(h.guard(e), /could not be checked/); assert.match(h.guard(h.call('write')), /missing/);
});
test('shell foreground and background receive real kill deadline; preserves shorter request', () => {
  for (const onExpiry of ['kill', 'none']) {
    assert.deepEqual(routerShellSpec({timeoutMs:90000,onExpiry}), {timeoutMs:30000,onExpiry:'kill'});
    assert.equal(routerShellSpec({timeoutMs:300,onExpiry}).timeoutMs, 300);
  }
  for (const command of ['sleep 1', 'echo ok; Start-Sleep 1', 'Wait-Process x']) assert.equal(waitingCommand(command), true);
  assert.equal(waitingCommand('echo asleep'), false);
  assert.equal(budgetTool('pwsh'), 'powershell');
});

test('waiting commands denied and separate agent scopes do not share cached decisions', async () => {
  const a = harness(async () => null), b = harness(async () => null);
  const e = a.call('pwsh', 'Start-Sleep 30');
  assert.equal((await a.events['tools/pre-execute'](e, async () => ({kind:'allow'}))).kind, 'deny');
  assert.match(a.guard(e), /may not sleep/);
  assert.match(b.guard(e), /missing/);
});

test('optional work and extra MCP share Router budget; Core and cleanup stay exempt', async () => {
  const budget = new RouterToolBudget(); const h = harness(async name => budget.check(name));
  for (const name of ['ralph', 'create_worktree', 'working_directory', 'team_task_create', 'team_task_list', 'mcp__extra__ping']) {
    const e = h.call(name); await h.events['tools/pre-execute'](e, async () => null); assert.equal(h.guard(e), undefined);
  }
  const e = h.call('team_task_update'); await h.events['tools/pre-execute'](e, async () => null); assert.match(h.guard(e), /task_create/);
  assert.equal(h.guard(h.call('mcp__personal_agent__task_create')), undefined);
  const waiting = harness(async () => null), wait = waiting.call('wait_agent');
  await waiting.events['tools/pre-execute'](wait, async () => null); assert.match(waiting.guard(wait), /waits/);
});
