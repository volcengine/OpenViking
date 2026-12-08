// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JsonRpcPeer } from '../src/runtime/jsonrpc-peer.mjs';
import test from 'node:test';
import { RouterToolBudget } from '../src/router-tool-budget.mjs';
import { settingsFile, readSelection, revision, saveSelection } from '../src/dsh-host/plugin-settings.mjs';
import { dshHost, closeDshHost } from '../src/dsh-host/manager.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { createRuntimeFactories } from '../src/runtime-factory.mjs';
import { Store } from '../src/store.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath, spawn, supportsPosixSignals } from '../src/platform/index.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { cleanupLiveDshRoot, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability } from './real-dsh.mjs';
const available = await realDshAvailability();
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
// A PATH shim (`dsh` on Unix, `dsh.cmd` on Windows) is not a file in the
// working directory; only a probe that answered with a real path is resolved.
function liveDshBin() {
  return fs.existsSync(available.bin) ? fs.realpathSync(available.bin) : available.bin;
}

test('one real DSH host serves native router/worker presets with separate authority and resume', {
  skip: available.ok ? false : available.reason, timeout: 120000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-shared-' });
  const extraCalls = path.join(root.root, 'extra-calls');
  fs.mkdirSync(path.join(root.dataDir, 'dsh'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root.dataDir, 'dsh', 'worker-mcp.json'), JSON.stringify({ mcpServers: {
    extra: { command: process.execPath, args: [fileURLToPath(new URL('./fake-extra-mcp.mjs', import.meta.url)), extraCalls] },
  } }));
  fs.writeFileSync(path.join(root.workspace, 'AGENTS.md'), 'Instruction marker OVSA_HOST_TEST.');
  const skillDir = path.join(root.workspace, '.dsh', 'skills', 'host-test');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: host-test\ndescription: DISABLED_SKILL_MARKER\n---\nTest only');
  const provider = await startFakeProvider({ reply: body => JSON.stringify(body.messages).includes('auto-allow') ? '{"risk":"low","decision":"allow"}' : 'shared answer', hold: body => JSON.stringify(body.messages).includes('held worker'), toolCall(body) {
    if (!body.tools?.length) return null;
    if (body.tools?.some(x => (x.name ?? x.function?.name) === 'structured_output')) return { name: 'structured_output', input: { status: 'complete', summary: 'fixture done', evidence: ['local fixture'], nextSteps: [], blocker: '' } };
    const latest = JSON.stringify(body.messages.filter(x => x.role === 'user').at(-1));
    if (latest.includes('router-isolation-probe') && !latest.includes('tool_result')) return { name: 'mcp__personal_agent__send_message' };
    if (latest.includes('ralph-probe') && !latest.includes('tool_result')) return { name: 'ralph', input: { objective: 'fixture objective', maxRounds: 1 } };
    if (latest.includes('worktree-probe') && !latest.includes('tool_result')) return { name: 'create_worktree', input: { name: 'plugin-test' } };
    if (latest.includes('team-create-probe') && !latest.includes('tool_result')) return { name: 'team_task_create', input: { subject: 'plugin task', description: 'isolation test' } };
    if (latest.includes('router extra-probe') && !latest.includes('tool_result')) return { name: 'mcp__extra__ping' };
    if (latest.includes('badge-probe') && !latest.includes('tool_result')) return { name: 'skill', input: { name: 'dsh-badge' } };
    if (JSON.stringify(body.messages).includes('tool_result') || JSON.stringify(body.messages).includes('held worker')) return null;
    if (JSON.stringify(body.messages.filter(x => x.role === 'user').at(-1)).includes('extra-probe')) return { name: 'mcp__extra__ping' };
    if (JSON.stringify(body.messages).includes('try-delivery')) return { name: 'mcp__personal_agent__send_message' };
    if (JSON.stringify(body.messages).includes('spawn-held')) return { name: 'subagent', input: { description: 'held child', prompt: 'held worker child' } };
    if (JSON.stringify(body.messages).includes('spawn-check')) return { name: 'subagent', input: { description: 'test child', prompt: 'child-probe' } };
    const worker = JSON.stringify(body.messages).includes('worker t') || JSON.stringify(body.messages).includes('child-probe');
    return { name: `mcp__personal_agent__${worker ? 'task_report' : 'send_message'}` };
  } });
  const store = new Store(path.join(root.dataDir, 'state.sqlite3'), logger);
  const cognition = store.initializeCognition('dsh', 'router-only');
  const config = { ...root, scheduler: 'workers', connectors: [], dshBin: liveDshBin(), dshSkillRoots: [],
    actionSocketPath: localSocketPath(root.dataDir) };
  const seen = [], calls = [];
  const api = await startActionApi({ socketPath: config.actionSocketPath, logger, service: {
    tools({ authority }) { seen.push(authority); return [{ name: authority === 'router-only' ? 'send_message' : 'task_report',
      description: 'test scoped tool', inputSchema: { type: 'object', properties: {} } }]; },
    checkRouterTool() { return { reason: null }; },
    call(tool, input, { authority }) { calls.push({ tool, authority }); return { text: 'accepted' }; },
  } });
  let hostStarts = 0, diagnostic = '';
  const host = dshHost(config, { spawnHost(bin,args,options) {
    hostStarts++;
    // A profile-level Team default must not turn Router into a Team root.
    const patchAt = args.indexOf('--patch');
    if (patchAt >= 0) {
      const file = args[patchAt + 1];
      const patch = JSON.parse(fs.readFileSync(file, 'utf8'));
      patch.push({ id: 'agent-team', config: { defaultEnabled: true } });
      fs.writeFileSync(file, JSON.stringify(patch));
    }
    const env = hermeticDshEnv({ root, env: options.env, apiKey: 'test-only', baseURL: provider.baseURL });
    for (const key of ['DSH_HOME','DSH_AGENTS_HOME','DSH_PERMISSION_MODE','DSH_TELEMETRY_DISABLED']) env[key] = options.env[key];
    const child = spawn(bin,args,{...options,env});
    child.stderr.on('data',chunk => { diagnostic = (diagnostic+chunk).slice(-12000); });
    return child;
  } });
  const specs = [];
  const issue = host.issue.bind(host);
  host.issue = (spec, ...rest) => { specs.push(spec); return issue(spec, ...rest); };
  let runtime;
  const workers = [];
  t.after(async () => { workers.forEach(x=>x.stop()); await runtime?.stop(); await closeDshHost(config);
    await stopActionApi(api); await provider.close(); store.close(); cleanupLiveDshRoot(root.root); });
  const factory = createRuntimeFactories(config,store,logger).dsh;
  let settle;
  const options = { cognitionEpoch: cognition.epoch, authorityToken: 'router-only', model: 'deepseek-official/deepseek-flash',
    onTurnSucceeded:()=>settle?.(), onTurnFailed:x=>settle?.(new Error(x.error)), onTurnAbandoned(){},onAvailable(){},
    startTimeoutMs:60000 };
  runtime = factory(options);
  try { await runtime.start(); } catch(e) { throw new Error(e.message+'\n'+diagnostic); }
  const routerId = runtime.threadId;
  const turn = text => new Promise((resolve,reject)=>{settle=e=>e?reject(e):resolve();runtime.submit([{text,receiptId:text}]);});
  await turn('router first');
  const executor = new WorkerExecutor({ config,logger });
  const run = (id,sessionId=null,prompt=`worker ${id}`) => {
    const handle=executor.start({task:{id,runtime:'dsh',workdir:path.join(root.workspace,id),native_session:sessionId,
      model:'deepseek-official/deepseek-flash',effort:''},prompt,authority:`worker-${id}`});
    workers.push(handle);return handle.done;
  };
  const [a,b]=await Promise.all([run('t1'),run('t2')]);
  assert.equal(a.error,null,diagnostic+'\n'+a.error);
  assert.equal(b.error,null,diagnostic+'\n'+b.error);
  assert.notEqual(a.nativeSession,b.nativeSession);
  assert.equal(hostStarts,1);
  assert.ok(seen.includes('router-only')&&seen.includes('worker-t1')&&seen.includes('worker-t2'));
  const requests=provider.requests.filter(x=>x.method==='POST');
  assert.match(JSON.stringify(requests[0].body), /OVSA_HOST_TEST/);
  assert.doesNotMatch(JSON.stringify(requests[0].body), /DISABLED_SKILL_MARKER/);
  for(const req of requests){
    const names=req.body.tools.map(x=>x.name??x.function?.name);
    const isWorker=JSON.stringify(req.body.messages.filter(x => x.role === 'user')).includes('worker t');
    assert.equal(names.includes('mcp__extra__ping'), isWorker);
    assert.equal(names.includes('write'),true,JSON.stringify(names));
    assert.equal(names.includes('mcp__personal_agent__send_message'),!isWorker);
    assert.equal(names.includes('mcp__personal_agent__task_report'),isWorker);
  }
  assert.deepEqual(calls.map(x => `${x.authority}:${x.tool}`).sort(),
    ['router-only:send_message', 'worker-t1:task_report', 'worker-t2:task_report']);
  const file = settingsFile(config.dataDir);
  const save = (scope, values) => saveSelection(file, scope, values, revision(readSelection(file)));
  const latestTools = start => provider.requests.slice(start).find(x => x.body?.tools)?.body.tools.map(x => x.name ?? x.function?.name) ?? [];
  save('t1', { 'agent-teams': true, ralph: true, worktree: true, badge: true, 'mcp:extra': false });
  let start = provider.requests.length;
  const optional = await run('t1', a.nativeSession, 'worker t1 optional plugins badge-probe');
  assert.equal(optional.error, null, diagnostic + '\n' + optional.error);
  assert.equal(optional.nativeSession, a.nativeSession);
  let selected = latestTools(start);
  for (const name of ['team_task_create', 'ralph', 'create_worktree', 'working_directory']) assert.ok(selected.includes(name), JSON.stringify(selected));
  for (const name of ['mcp__extra__ping']) assert.ok(!selected.includes(name));
  assert.ok(JSON.stringify(provider.requests.slice(start)).includes('powered by dsh'), 'badge skill loads its real content');
  start = provider.requests.length;
  assert.equal((await run('t2', b.nativeSession)).error, null, diagnostic);
  selected = latestTools(start);
  assert.ok(selected.includes('web_search') && selected.includes('mcp__extra__ping'));
  assert.ok(!selected.includes('ralph') && !selected.includes('team_task_create'));
  start = provider.requests.length;
  const loop = await run('t1', a.nativeSession, 'ralph-probe');
  assert.equal(loop.error, null, diagnostic + '\n' + loop.error);
  assert.ok(provider.requests.slice(start).some(x => x.body?.tools?.some(tool => tool.name === 'structured_output')), 'Ralph starts a fresh child');
  const loopResults = provider.requests.slice(start).flatMap(x => x.body?.messages ?? []).flatMap(x => Array.isArray(x.content) ? x.content : []).filter(x => x.type === 'tool_result');
  assert.ok(JSON.stringify(loopResults).includes('Ralph worker reported completion after 1 round.'), 'Ralph returns the completed child report');
  const gitDir = path.join(root.workspace, 't1');
  const git = args => execFileSync('git', args, { cwd: gitDir, stdio: 'pipe' });
  git(['init']);
  fs.writeFileSync(path.join(gitDir, 'tracked.txt'), 'fixture');
  git(['add', 'tracked.txt']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture']);
  start = provider.requests.length;
  assert.equal((await run('t1', a.nativeSession, 'worktree-probe')).error, null, diagnostic);
  assert.ok(fs.existsSync(path.join(gitDir, '.agents', 'worktrees', 'plugin-test', 'tracked.txt')), 'real tool creates checkout');
  start = provider.requests.length;
  assert.equal((await run('t1', a.nativeSession, 'team-create-probe')).error, null, diagnostic);
  assert.ok(JSON.stringify(provider.requests.slice(start)).includes('plugin task'), 'Team tool call reaches real board');
  save('t1', {});
  start = provider.requests.length;
  assert.equal((await run('t1', a.nativeSession)).error, null, diagnostic);
  selected = latestTools(start);
  assert.ok(selected.includes('web_search') && !selected.includes('ralph') && !selected.includes('team_task_create'));
  assert.equal(hostStarts, 1, 'selection changes do not restart the shared host');
  save('t3', { 'auto-review': true });
  const beforeAutoCalls = calls.length;
  start = provider.requests.length;
  const reviewed = await run('t3', null, 'worker t3 auto review');
  assert.equal(reviewed.error, null, diagnostic + '\n' + reviewed.error);
  assert.equal(calls.length, beforeAutoCalls, 'invalid reviewer output fails closed before Core');
  assert.match(JSON.stringify(provider.requests.slice(start)), /AUTO_REVIEW_FAILED/);
  save('t4', { 'auto-review': true });
  const allowed = await run('t4', null, 'worker t4 auto-allow');
  assert.equal(allowed.error, null, diagnostic + '\n' + allowed.error);
  assert.ok(calls.some(x => x.authority === 'worker-t4'), 'valid review allows the real Core call');
  // Completion acknowledges disposal; immediate resume must not race release.
  const resumed=await run('t1',a.nativeSession);
  assert.equal(resumed.error,null,diagnostic+'\n'+resumed.error);
  assert.equal(resumed.nativeSession,a.nativeSession);
  // Bypass WorkerExecutor's policy check to test the plugin's own ownership fence.
  const victim = specs.find(spec => spec.owner === 'task:t1');
  const launch = host.issue({ ...victim, owner: 'task:intruder' }, root.dataDir);
  const descriptor = JSON.parse(fs.readFileSync(launch.args[1]));
  const socket = net.connect({ host: '127.0.0.1', port: descriptor.port });
  let bind;
  const bound = new Promise(resolve => { bind = resolve; });
  const peer = new JsonRpcPeer({ label: 'test-intruder', write: text => socket.write(text),
    onMessage: frame => { if (frame.method === 'host/bound') bind(); } });
  socket.on('data', data => peer.read(data));
  socket.on('error', error => peer.close(error));
  socket.on('connect', () => socket.write(`${JSON.stringify({ ticket: descriptor.ticket })}\n`));
  try {
    await bound;
    await peer.request('initialize', { provider: 'deepseek-official', model: 'deepseek-flash' });
    await assert.rejects(peer.request('session/resume', { sessionId: a.nativeSession }),
      /Session owner, role, directory or policy changed/);
    await assert.rejects(peer.request('superagent/settings/mutate', {}), /Unsupported host method/);
    await assert.rejects(peer.request('session/cancel', { sessionId: routerId }), /Session ownership mismatch/);
  } finally { peer.close(new Error('done')); socket.destroy(); }

  await runtime.stop(); runtime=factory(options); await runtime.start();
  assert.equal(runtime.threadId,routerId);
  await turn('router resumed');
  assert.equal(hostStarts,1,'logical channel replacement must not kill a host with active leases');
  const denied = await run('denied', null, 'try-delivery');
  assert.equal(denied.error, null, diagnostic);
  assert.ok(!calls.some(x => x.authority === 'worker-denied'), 'unlisted delivery tool must never reach Core');
  await turn('extra-probe router');
  assert.equal(fs.existsSync(extraCalls), false, 'a guessed extra tool must not execute for Router');
  const extraResult = await run('extra', null, 'extra-probe worker');
  assert.equal(extraResult.error, null, diagnostic);
  assert.equal(fs.readFileSync(extraCalls, 'utf8'), 'called\n');
  const delegated = await run('delegate', null, 'spawn-check');
  assert.equal(delegated.error, null, diagnostic);
  const childRequest = provider.requests.find(x => JSON.stringify(x.body?.messages).includes('child-probe'));
  assert.ok(childRequest, 'native worker preset must support subagent creation');
  const childTools = childRequest.body.tools.map(x => x.name ?? x.function?.name);
  assert.ok(!childTools.includes('mcp__personal_agent__send_message'));
  assert.ok(childTools.includes('mcp__extra__ping'));
  assert.ok(calls.some(x => x.authority === 'worker-delegate' && x.tool === 'task_report'));
  const waitFor = async predicate => {
    const deadline = Date.now() + 15000;
    while (!predicate() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.ok(predicate(), diagnostic);
  };
  const hasPrompt = text => provider.requests.some(x => JSON.stringify(x.body?.messages).includes(text));
  // A completed parent turn still owns pending subtree work in the new API.
  let subtreeSettled = false;
  const subtree = run('subtree-stop', null, 'spawn-held').then(result => { subtreeSettled = true; return result; });
  const subtreeHandle = workers.at(-1);
  await waitFor(() => hasPrompt('held worker child'));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(subtreeSettled, false, 'session/wait must include pending descendant work');
  subtreeHandle.stop();
  assert.equal((await subtree).error, 'stopped');
  await turn('router after subtree cancellation');
  provider.release();
  save('defaults', { 'agent-teams': true, ralph: true, worktree: true, badge: true, 'auto-review': true });
  const one = run('stop-one', null, 'held worker one');
  const oneHandle = workers.at(-1);
  const two = run('keep-two', null, 'held worker two');
  await waitFor(() => hasPrompt('held worker one') && hasPrompt('held worker two'));
  const profile = path.join(root.dataDir, 'dsh', 'home', 'profiles', 'sdk', 'cordis.patch.yml');
  const oldProfile = fs.readFileSync(profile);
  fs.appendFileSync(profile, '\n');
  const blocked = await run('config-changed');
  assert.match(blocked.error, /DSH settings changed/);
  assert.equal(blocked.nativeSession, null, 'a refused channel has no resumable session');
  fs.writeFileSync(profile, oldProfile);
  oneHandle.stop();
  assert.equal((await one).error, 'stopped');
  start = provider.requests.length;
  const routerCalls = calls.filter(x => x.authority === 'router-only').length;
  await turn('router-isolation-probe');
  const routerRequests = provider.requests.slice(start).filter(x => x.method === 'POST');
  assert.ok(routerRequests.every(x => x.body.tools?.length), 'Router does not invoke Auto review');
  assert.equal(calls.filter(x => x.authority === 'router-only').length, routerCalls + 1);
  const routerTools = latestTools(start);
  for (const name of ['ralph', 'create_worktree', 'working_directory', 'team_task_create', 'wait_agent', 'mcp__extra__ping']) assert.ok(!routerTools.includes(name), name);
  assert.ok(!JSON.stringify(routerRequests).includes('dsh-badge'), 'Worker badge never enters Router catalog');
  assert.ok(!JSON.stringify(routerRequests).includes('Agent Teams is available in this session.'), 'Router Team mode stays off');
  save('router', { badge: true, 'agent-teams': true, ralph: true, worktree: true, 'mcp:extra': true });
  start = provider.requests.length;
  await turn('router badge-probe');
  assert.equal(runtime.threadId, routerId, 'configuration reload resumes native Router history');
  for (const name of ['ralph', 'create_worktree', 'team_task_create', 'mcp__extra__ping']) assert.ok(latestTools(start).includes(name), name);
  assert.ok(JSON.stringify(provider.requests.slice(start)).includes('powered by dsh'));
  start = provider.requests.length;
  await turn('router team-create-probe');
  assert.ok(JSON.stringify(provider.requests.slice(start)).includes('plugin task'));
  start = provider.requests.length;
  await turn('router ralph-probe');
  assert.ok(provider.requests.slice(start).some(x => x.body?.tools?.some(tool => tool.name === 'structured_output')), 'Router Ralph starts a fresh child');
  assert.ok(JSON.stringify(provider.requests.slice(start)).includes('Ralph worker reported completion after 1 round.'), 'Router Ralph completes');
  const beforeExtra = fs.readFileSync(extraCalls, 'utf8');
  await turn('router extra-probe');
  assert.ok(fs.readFileSync(extraCalls, 'utf8').length > beforeExtra.length, 'Router calls opted-in MCP');
  execFileSync('git', ['init'], { cwd: root.workspace, stdio: 'pipe' });
  fs.writeFileSync(path.join(root.workspace, 'router-tracked.txt'), 'fixture');
  execFileSync('git', ['add', 'router-tracked.txt'], { cwd: root.workspace, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture'], { cwd: root.workspace, stdio: 'pipe' });
  await turn('router worktree-probe');
  assert.ok(fs.existsSync(path.join(root.workspace, '.agents', 'worktrees', 'plugin-test', 'router-tracked.txt')));
  save('router', { 'auto-review': true });
  const beforeRouterAuto = calls.length;
  start = provider.requests.length;
  await turn('router-isolation-probe auto-deny');
  assert.equal(calls.length, beforeRouterAuto);
  assert.match(JSON.stringify(provider.requests.slice(start)), /AUTO_REVIEW_FAILED/);
  await turn('router-isolation-probe auto-allow');
  assert.ok(calls.length > beforeRouterAuto);
  save('router', {});
  start = provider.requests.length;
  await turn('router reset');
  for (const name of ['ralph', 'create_worktree', 'team_task_create', 'mcp__extra__ping']) assert.ok(!latestTools(start).includes(name), name);
  save('defaults', {});
  assert.equal(hostStarts, 1, 'Router configuration reload preserves shared host and active Worker');
  provider.release();
  assert.equal((await two).error, null);

  const crash = run('crash', null, 'held worker crash');
  await waitFor(() => hasPrompt('held worker crash'));
  host.child.kill('SIGKILL');
  assert.ok((await crash).error, 'host loss must fail, never report success');
  assert.equal(provider.requests.filter(x => JSON.stringify(x.body?.messages).includes('held worker crash')).length, 1,
    'host must not replay an interrupted worker');
  provider.release();
  await runtime.stop(); runtime = factory(options); await runtime.start();
  assert.equal(runtime.threadId, routerId);
  await turn('router after host crash');
  assert.equal(hostStarts, 2);
  assert.doesNotMatch(diagnostic, /did not activate|not found|invalid config/i);

});

test('releasing a worker kills its native background shell job', {
  skip: !available.ok ? available.reason : !supportsPosixSignals ? 'POSIX process liveness assertion' : false,
  timeout: 60000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-host-job-' });
  const pidFile = path.join(root.root, 'job.pid');
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const command = `${quote(process.execPath)} -e ${quote(script)}`;
  const hasResult = body => JSON.stringify(body.messages).includes('tool_result');
  const provider = await startFakeProvider({ hold: hasResult,
    toolCall: body => hasResult(body) ? null : { name: 'bash', input: { command, description: 'Start a disposable background test process' } } });
  const config = { ...root, connectors: [], dshBin: liveDshBin(), dshSkillRoots: [], actionSocketPath: localSocketPath(root.dataDir) };
  const api = await startActionApi({ socketPath: config.actionSocketPath, logger, service: { tools: () => [] } });
  dshHost(config, { spawnHost(bin, args, options) {
    const env = hermeticDshEnv({ root, env: options.env, apiKey: 'test-only', baseURL: provider.baseURL });
    for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED']) env[key] = options.env[key];
    return spawn(bin, args, { ...options, env });
  } });
  let handle, pid, outcome;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(async () => {
    handle?.stop(); await handle?.done; await closeDshHost(config);
    if (pid && alive()) process.kill(pid, 'SIGKILL');
    await provider.close(); await stopActionApi(api); cleanupLiveDshRoot(root.root);
  });
  handle = new WorkerExecutor({ config, logger }).start({
    task: { id: 'job', runtime: 'dsh', workdir: root.workspace, model: 'deepseek-official/deepseek-flash', effort: '' },
    prompt: 'Run the test job.', authority: 'worker-job',
  });
  handle.done.then(value => { outcome = value; });
  const deadline = Date.now() + 20000;
  while ((!fs.existsSync(pidFile) || provider.requests.filter(x => x.method === 'POST').length < 2) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(fs.existsSync(pidFile), JSON.stringify({ outcome, messages: provider.requests.map(x => x.body?.messages) }).slice(-7000));
  pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
  assert.equal(alive(), true);
  assert.ok(provider.requests.some(x => x.body && hasResult(x.body)), 'shell must have returned its background job');
  handle.stop(); assert.equal((await handle.done).error, 'stopped');
  const stoppedBy = Date.now() + 5000;
  while (alive() && Date.now() < stoppedBy) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(alive(), false, 'disposing the native agent must reap its background process');
});


// Real SDK path: the scripted model keeps trying native writes past the cap.
test('router native budget blocks the seventh write before dispatch', {
  skip: available.ok ? false : available.reason, timeout: 60000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-router-budget-' });
  let step = 0;
  const provider = await startFakeProvider({ toolCall: () => ++step <= 7
    ? { name: 'write', input: { file_path: path.join(root.workspace, `write-${step}.txt`), content: 'test' } } : null });
  const budget = new RouterToolBudget(); let checks = 0;
  const config = { ...root, scheduler: 'workers', connectors: [], dshBin: liveDshBin(), dshSkillRoots: [], actionSocketPath: localSocketPath(root.dataDir) };
  const api = await startActionApi({ socketPath: config.actionSocketPath, logger, service: {
    tools: () => [], checkRouterTool({tool}) { checks++; return {reason: budget.check(tool)}; },
  } });
  let diagnostic = '';
  dshHost(config, { spawnHost(bin,args,options) {
    const env = hermeticDshEnv({root,env:options.env,apiKey:'test-only',baseURL:provider.baseURL});
    for (const key of ['DSH_HOME','DSH_AGENTS_HOME','DSH_PERMISSION_MODE','DSH_TELEMETRY_DISABLED']) env[key]=options.env[key];
    const child=spawn(bin,args,{...options,env}); child.stderr.on('data', x=>diagnostic+=x); return child;
  } });
  const store = new Store(path.join(root.dataDir,'state.sqlite3'), logger);
  const cognition = store.initializeCognition('dsh','router-budget');
  let resolve, reject;
  const done = new Promise((a,b)=>{resolve=a;reject=b;});
  const runtime = createRuntimeFactories(config,store,logger).dsh({cognitionEpoch:cognition.epoch,authorityToken:'router-budget',
    model:'deepseek-official/deepseek-flash', onTurnSucceeded:resolve,onTurnFailed:x=>reject(Error(x.error+' '+diagnostic)),onTurnAbandoned(){},onAvailable(){},startTimeoutMs:60000});
  t.after(async()=>{await runtime.stop();await closeDshHost(config);await stopActionApi(api);await provider.close();store.close();cleanupLiveDshRoot(root.root);});
  await runtime.start();runtime.submit([{text:'Write seven test files.',receiptId:'budget'}]);await done;
  assert.equal(checks,7,diagnostic);
  for(let i=1;i<=6;i++) assert.equal(fs.readFileSync(path.join(root.workspace,`write-${i}.txt`),'utf8'),'test');
  assert.equal(fs.existsSync(path.join(root.workspace,'write-7.txt')),false);
  assert.match(JSON.stringify(provider.requests),/6 times/);
});

for (const background of [false, true]) test(`router shell enforces ${background ? 'background hard cap' : 'foreground short deadline'}`, {
  skip: !available.ok ? available.reason : !supportsPosixSignals ? 'POSIX process liveness assertion' : false, timeout: 60000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'dsh-router-budget-' });
  const pidFile = path.join(root.workspace,'pid');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`;
  const command = `${quote(process.execPath)} -e ${quote(script)}`;
  let step = 0;
  const provider = await startFakeProvider({toolCall:()=>++step === 1 ? {name:'bash', input:{command,
    description:'test deadline',timeoutMs:background?90000:500,run_in_background:background}} : null});
  const budget = new RouterToolBudget(); let checks = 0;
  const config = { ...root, scheduler: 'workers', connectors: [], dshBin: liveDshBin(), dshSkillRoots: [], actionSocketPath: localSocketPath(root.dataDir) };
  const api = await startActionApi({ socketPath: config.actionSocketPath, logger, service: {
    tools: () => [], checkRouterTool({tool}) { checks++; return {reason: budget.check(tool)}; },
  } });
  let diagnostic = '';
  dshHost(config, { spawnHost(bin,args,options) {
    const env = hermeticDshEnv({root,env:options.env,apiKey:'test-only',baseURL:provider.baseURL});
    for (const key of ['DSH_HOME','DSH_AGENTS_HOME','DSH_PERMISSION_MODE','DSH_TELEMETRY_DISABLED']) env[key]=options.env[key];
    const child=spawn(bin,args,{...options,env}); child.stderr.on('data', x=>diagnostic+=x); return child;
  } });
  const store = new Store(path.join(root.dataDir,'state.sqlite3'), logger);
  const cognition = store.initializeCognition('dsh','router-budget');
  let resolve, reject;
  const done = new Promise((a,b)=>{resolve=a;reject=b;});
  const runtime = createRuntimeFactories(config,store,logger).dsh({cognitionEpoch:cognition.epoch,authorityToken:'router-budget',
    model:'deepseek-official/deepseek-flash', onTurnSucceeded:resolve,onTurnFailed:x=>reject(Error(x.error+' '+diagnostic)),onTurnAbandoned(){},onAvailable(){},startTimeoutMs:60000});
  t.after(async()=>{await runtime.stop();await closeDshHost(config);await stopActionApi(api);await provider.close();store.close();cleanupLiveDshRoot(root.root);});
  await runtime.start();runtime.submit([{text:'Write seven test files.',receiptId:'budget'}]);await done;
  assert.equal(checks,1,diagnostic);
  const spawnBy = Date.now()+5000;
  while (!fs.existsSync(pidFile) && Date.now()<spawnBy) await new Promise(r=>setTimeout(r,20));
  assert.ok(fs.existsSync(pidFile),JSON.stringify(provider.requests.map(r=>r.body?.messages)).slice(-4000));
  const pid = Number(fs.readFileSync(pidFile,'utf8'));
  const alive=()=>{try{process.kill(pid,0);return true;}catch{return false;}};
  t.after(()=>{if(alive())process.kill(pid,'SIGKILL');});
  const deadline=Date.now()+35000;
  while(alive()&&Date.now()<deadline) await new Promise(r=>setTimeout(r,25));
  assert.equal(alive(),false,'deadline must stop the process, not merely return the job id');
  assert.ok(dshHost(config).child,'the shared host remains running');
});
