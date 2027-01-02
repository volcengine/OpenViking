// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { dshHost, closeDshHost } from '../src/dsh-host/manager.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { createRuntimeFactories } from '../src/runtime-factory.mjs';
import { Store } from '../src/store.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath, spawn, supportsPosixSignals } from '../src/platform/index.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { connectDshSession } from './dsh-session-client.mjs';
import { dshCommand, sanitizeDshEnv } from '../src/dsh-runtime.mjs';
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
  fs.writeFileSync(path.join(root.workspace, 'AGENTS.md'), 'Instruction marker OVSA_HOST_TEST.');
  const skillDir = path.join(root.workspace, '.dsh', 'skills', 'host-test');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: host-test\ndescription: DISABLED_SKILL_MARKER\n---\nTest only');
  const provider = await startFakeProvider({ reply: 'shared answer', hold: body => JSON.stringify(body.messages).includes('held worker'), toolCall(body) {
    if (JSON.stringify(body.messages).includes('tool_result') || JSON.stringify(body.messages).includes('held worker')) return null;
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
    call(tool, input, { authority }) { if (tool !== 'task_check') calls.push({ tool, authority }); return { text: 'accepted' }; },
  } });
  let hostStarts = 0, diagnostic = '';
  const host = dshHost(config, { spawnHost(bin,args,options) {
    hostStarts++;
    const env = hermeticDshEnv({ root, env: options.env, apiKey: 'test-only', baseURL: provider.baseURL });
    for (const key of ['DSH_HOME','DSH_AGENTS_HOME','DSH_PERMISSION_MODE','DSH_TELEMETRY_DISABLED']) env[key] = options.env[key];
    const child = spawn(bin,args,{...options,env});
    child.stderr.on('data',chunk => { diagnostic = (diagnostic+chunk).slice(-12000); });
    return child;
  } });
  const specs = [];
  const connect = host.connect.bind(host);
  host.connect = (spec, ...rest) => { specs.push(spec); return connect(spec, ...rest); };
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
    assert.equal(names.includes('write'),isWorker,JSON.stringify(names));
    assert.equal(names.includes('mcp__personal_agent__send_message'),!isWorker);
    assert.equal(names.includes('mcp__personal_agent__task_report'),isWorker);
  }
  assert.deepEqual(calls.map(x => `${x.authority}:${x.tool}`).sort(),
    ['router-only:send_message', 'worker-t1:task_report', 'worker-t2:task_report']);
  // Completion acknowledges disposal; immediate resume must not race release.
  const resumed=await run('t1',a.nativeSession);
  assert.equal(resumed.error,null,diagnostic+'\n'+resumed.error);
  assert.equal(resumed.nativeSession,a.nativeSession);
  // Bypass WorkerExecutor's policy check to test the plugin's own ownership fence.
  const victim = specs.find(spec => spec.owner === 'task:t1');
  const intruder = await connectDshSession(host, { ...victim, owner: 'task:intruder' });
  const route = { provider: 'deepseek-official', model: 'deepseek-flash' };
  try {
    await assert.rejects(intruder.request('session/resume', { sessionId: a.nativeSession, ...route }),
      error => /Session owner, role, directory or policy changed/.test(error.message) && error.data.code === 'SESSION_LOST');
    for (const method of ['superagent/settings/mutate', 'superagent/credentials/set', 'host/register']) {
      await assert.rejects(intruder.request(method, {}), /Unsupported host method/);
    }
    await assert.rejects(intruder.request('session/cancel', { sessionId: routerId }), /Session ownership mismatch/);
  } finally { await intruder.close(); }

  await runtime.stop(); runtime=factory(options); await runtime.start();
  assert.equal(runtime.threadId,routerId);
  await turn('router resumed');
  assert.equal(hostStarts,1,'replacing one connection must not kill a host with active leases');
  const denied = await run('denied', null, 'try-delivery');
  assert.equal(denied.error, null, diagnostic);
  assert.ok(!calls.some(x => x.authority === 'worker-denied'), 'unlisted delivery tool must never reach Core');
  const delegated = await run('delegate', null, 'spawn-check');
  assert.equal(delegated.error, null, diagnostic);
  const childRequest = provider.requests.find(x => JSON.stringify(x.body?.messages).includes('child-probe'));
  assert.ok(childRequest, 'native worker preset must support subagent creation');
  const childTools = childRequest.body.tools.map(x => x.name ?? x.function?.name);
  assert.ok(!childTools.includes('mcp__personal_agent__send_message'));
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
  const one = run('stop-one', null, 'held worker one');
  const oneHandle = workers.at(-1);
  const two = run('keep-two', null, 'held worker two');
  await waitFor(() => hasPrompt('held worker one') && hasPrompt('held worker two'));
  const profile = path.join(root.dataDir, 'dsh', 'home', 'profiles', 'sdk-preset', 'cordis.patch.yml');
  fs.appendFileSync(profile, '\n');
  // Active workers keep the live host alive; new workers and router turns reuse
  // it instead of failing or spinning in a reload loop.
  const reused = await run('config-changed');
  assert.equal(reused.error, null, diagnostic + '\n' + reused.error);
  assert.ok(reused.nativeSession, 'a reused host still opens a resumable session');
  assert.equal(hostStarts, 1);
  oneHandle.stop();
  assert.equal((await one).error, 'stopped');
  await turn('router while worker runs');
  assert.ok((await runtime.listModels()).length > 0);
  assert.equal(hostStarts, 1);
  provider.release();
  assert.equal((await two).error, null);
  // Once every worker has left, the router reloads onto a fresh host with the
  // updated profile on its next turn.
  await turn('router after workers drained');
  assert.equal(hostStarts, 2);

  const crash = run('crash', null, 'held worker crash');
  await waitFor(() => hasPrompt('held worker crash'));
  host.host.child.kill('SIGKILL');
  assert.ok((await crash).error, 'host loss must fail, never report success');
  assert.equal(provider.requests.filter(x => JSON.stringify(x.body?.messages).includes('held worker crash')).length, 1,
    'host must not replay an interrupted worker');
  provider.release();
  await runtime.stop(); runtime = factory(options); await runtime.start();
  assert.equal(runtime.threadId, routerId);
  await turn('router after host crash');
  assert.equal(hostStarts, 3);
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
    toolCall: body => hasResult(body) ? null : { name: 'bash', input: { command, run_in_background: true, description: 'Start a disposable background test process' } } });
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

// Whoever started the host reads why the plugin did not load and ends it. When
// that process is killed first, nothing but the end of stdin tells the host.
for (const [why, breakPlugin] of [
  ['cannot be imported', dir => fs.appendFileSync(path.join(dir, 'src', 'index.ts'), "\nimport 'no-such-package';\n")],
  ['is not for this DSH', dir => {
    const file = path.join(dir, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...manifest, engines: { dsh: '>=99.0.0' } }));
  }],
]) {
  test(`a host whose plugin ${why} does not outlive a daemon that was killed`, {
    skip: !available.ok ? available.reason : !supportsPosixSignals ? 'POSIX process liveness assertion' : false,
    timeout: 60_000,
  }, async t => {
    const root = prepareLiveDshRoot({ prefix: 'dsh-orphan-' });
    const plugin = path.join(root.root, 'plugin');
    fs.cpSync(fileURLToPath(new URL('../../dsh-plugin', import.meta.url)), plugin, { recursive: true });
    breakPlugin(plugin);
    const { command, args } = dshCommand({ bin: liveDshBin() });
    args[args.indexOf('--patch') + 1] = path.join(plugin, 'cordis.patch.yml');
    const log = path.join(root.root, 'stderr.log');
    const daemon = spawn(process.execPath, ['-e', `
      const [log, command, ...args] = process.argv.slice(1);
      const host = require('node:child_process').spawn(command, args, { detached: true, stdio: ['pipe', 'ignore', require('node:fs').openSync(log, 'w')] });
      host.stdin.write('{"id":1,"method":"superagent/hello"}\\n');
      process.stdout.write(String(host.pid));
      setInterval(() => {}, 1000);
    `, log, command, ...args], {
      cwd: root.workspace, stdio: ['ignore', 'pipe', 'inherit'],
      env: sanitizeDshEnv(hermeticDshEnv({ root }), { dataDir: root.dataDir }),
    });
    const pid = Number(await new Promise(resolve => daemon.stdout.once('data', resolve)));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    t.after(() => { daemon.kill('SIGKILL'); if (alive()) process.kill(-pid, 'SIGKILL'); cleanupLiveDshRoot(root.root); });
    const until = async (predicate, ms) => {
      const deadline = Date.now() + ms;
      while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      return predicate();
    };
    assert.ok(await until(() => /ovsa-host.*(?:failed to import|is incompatible with dsh)/.test(fs.readFileSync(log, 'utf8')), 30_000), fs.readFileSync(log, 'utf8'));
    assert.ok(alive(), 'the one who started it decides, while it is there');
    daemon.kill('SIGKILL');
    assert.ok(await until(() => !alive(), 10_000), 'left behind');
  });
}
