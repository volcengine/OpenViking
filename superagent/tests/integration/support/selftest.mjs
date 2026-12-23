// What the suite can check about itself without a CLI, a model or a Core:
// `run.mjs --selftest`. Every case needs an account's quota and ten minutes,
// so the machinery under the cases is checked here instead, where it costs
// nothing. It is also what a change to this suite is tried on first.
//
// Checked: the OpenViking stand-in's retrieval (O1C, O2C, U4C rest on it),
// the stand-in MCP server and the planting of a host OpenViking server (U4C),
// the fault gateway and the per-runtime recipes (F1C) together with the
// product's own reading of the error it produces, the listen judge stand-in
// (P20) as the product's own judge reads it, and the shape of every case.
//
// What it cannot check is everything the cases are for: that a real runtime
// does any of this.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { FAKE_MCP, HOST_OV_CONFIG, CONTROL, IMPOSTOR, plantHostOv } from './host-ov.mjs';
import { FAULT_DIR_PREFIX, MODEL_FAULT, faultGateway, injectModelFault } from './fault.mjs';
import { CORE_OV_TOOLS, startOvStandin } from './ov-standin.mjs';
import { JUDGE_KEY, JUDGE_REASON, startJudgeStandin } from './judge-standin.mjs';
import { sleep } from './instance.mjs';

const checks = [];
const check = (name, fn) => checks.push({ name, fn });
const until = async (what, fn) => {
  for (let tries = 0; tries < 150 && !fn(); tries += 1) await sleep(20);
  assert.ok(fn(), `waited in vain for ${what}`);
};

// --- the OpenViking stand-in ------------------------------------------------

check('the stand-in answers a query with the planted note, and its log says what it found', async () => {
  const ov = await startOvStandin({ user: 'probe' });
  try {
    const post = async (route, body) => (await fetch(`${ov.url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const uri = 'viking://resources/it/perseus-rollout.md';
    ov.state.files.set(uri, '# Perseus rollout\nThe access code for the Perseus rollout is O1C-PERSEUS-4242.\n');
    ov.state.files.set('viking://user/probe/SOUL.md', 'nothing of the sort');

    const found = await post('/api/v1/search/find', { query: 'the note about the Perseus rollout', limit: 10 });
    assert.deepEqual(found.result.resources.map((hit) => hit.uri), [uri], 'a word of the query finds the note');
    assert.match(found.result.resources[0].abstract, /O1C-PERSEUS-4242/, 'the abstract carries the code, so one call is enough');
    assert.equal((await post('/api/v1/search/search', { query: 'what the owner said about lunch' })).result.total, 0, 'an unrelated query finds nothing');
    assert.equal((await post('/api/v1/search/find', { query: 'the it up' })).result.total, 0, 'words under five characters match nothing');
    assert.deepEqual(ov.state.requests.filter((item) => item.route.includes('/search/')).map((item) => item.found.length), [1, 0, 0],
      'the request log says what each query was answered with');
    assert.equal((await post('/api/v1/search/grep', { pattern: 'O1C-PERSEUS-4242' })).result.matches.length, 1, 'grep finds the line');
    const grepHit = (await post('/api/v1/search/grep', { uri: 'viking://resources/it', pattern: 'o1c-perseus-\\d+', case_insensitive: true })).result.matches;
    assert.equal(grepHit.length, 1, 'grep supports uri scoping, regex and case_insensitive');
    assert.equal(grepHit[0].line, 2);
    assert.match(grepHit[0].content, /O1C-PERSEUS-4242/);
    ov.state.files.set('viking://user/probe/resources/releases/deploy-alpha.yaml', 'env: alpha\n');
    const globHit = (await post('/api/v1/search/glob', { uri: 'viking://~/', pattern: '**/deploy-*.yaml' })).result.matches;
    assert.deepEqual(globHit, ['viking://user/probe/resources/releases/deploy-alpha.yaml'], 'glob matches wildcard paths');
    ov.state.abstracts.set('viking://user/probe/resources/releases', 'Release manifests directory.');
    ov.state.abstracts.set('viking://user/probe/resources/releases/deploy-alpha.yaml', 'Should never appear on file entry.');
    const treeJson = await (await fetch(`${ov.url}/api/v1/fs/tree?uri=${encodeURIComponent('viking://user/probe/resources')}&output=agent&include_abstract=true`)).json();
    const dirEntry = treeJson.result.find((entry) => entry.uri === 'viking://user/probe/resources/releases');
    const fileEntry = treeJson.result.find((entry) => entry.uri === 'viking://user/probe/resources/releases/deploy-alpha.yaml');
    assert.equal(dirEntry?.isDir, true, 'tree emits directory entries');
    assert.equal(dirEntry?.abstract, 'Release manifests directory.', 'tree attaches abstracts to directories');
    assert.equal(fileEntry?.isDir, false, 'tree emits file entries');
    assert.equal(fileEntry?.abstract, undefined, 'tree never attaches abstracts to files');
    ov.state.overviews.set(uri, '# Perseus Overview\n- Chapter 1: Rollout\n');
    const ovw = await (await fetch(`${ov.url}/api/v1/content/overview?uri=${encodeURIComponent(uri)}`)).json();
    assert.match(ovw.result, /Chapter 1: Rollout/, 'overview endpoint serves planted L1 outline');

    ov.state.keywordsUnavailable = true;
    const kwRes = await fetch(`${ov.url}/api/v1/search/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'Perseus', search_type: 'keywords' }),
    });
    const kwJson = await kwRes.json();
    assert.equal(kwRes.status, 400, 'keywordsUnavailable returns HTTP 400');
    assert.equal(kwJson.error?.code, 'INVALID_ARGUMENT', 'keywordsUnavailable includes INVALID_ARGUMENT code like real OpenViking');
    ov.state.keywordsUnavailable = false;

    const read = await (await fetch(`${ov.url}/api/v1/content/read?uri=${encodeURIComponent(uri)}&limit=-1`)).json();
    assert.match(read.result, /O1C-PERSEUS-4242/, 'the note still reads whole');
    assert.ok(CORE_OV_TOOLS.includes('openviking_find'), 'the Core\'s tool names are the ones the cases look for');
  } finally {
    await ov.close();
  }
});

// --- P20: the listen judge stand-in -----------------------------------------

check('the judge stand-in answers the product\'s own judge: ignore, and notify once a word it wakes on is in the batch', async (productDir) => {
  const file = path.join(productDir, 'packages', 'daemon', 'src', 'listen-judge.mjs');
  if (!fs.existsSync(file)) return;   // a product without the judge never asks it
  const { createJudge } = await import(pathToFileURL(file).href);
  const standin = await startJudgeStandin();
  try {
    const judge = createJudge({ ...standin.listenJudge, threshold: 0.5, apiKey: JUDGE_KEY });
    const batch = { profile: { name: 'Vega', names: [], owner: '', role: '', tasks: [], chat: '', focus: 'the release build' }, messages: [{ atMs: Date.now(), sender: 'Alice', text: 'blocked on MIGRATION-7' }] };
    assert.equal((await judge(batch)).p, 0, 'no word to wake on: ignore');
    standin.state.wakeOn.add('MIGRATION-7');
    const before = [{ atMs: Date.now(), sender: 'Bob', text: 'MIGRATION-7 again' }];
    assert.equal((await judge({ ...batch, messages: [{ ...batch.messages[0], text: 'lunch?' }], context: before })).p, 0, 'the word only before the batch: ignore');
    const yes = await judge(batch);
    assert.equal(yes.p, 1, 'the word is in the batch: notify');
    assert.match(yes.reason ?? '', new RegExp(JUDGE_REASON));
    assert.ok(standin.state.requests.every((item) => item.authorized && item.material.includes('focus: the release build')), 'the key and the material arrived');
  } finally {
    await standin.close();
  }
});

// --- U4C: the planted servers -----------------------------------------------

check('the stand-in MCP server is launched, listed and called, and writes each to its ledger', async () => {
  const dir = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'sa-it-selftest-'));
  const ledger = path.join(dir, 'servers.ndjson');
  const child = spawn(process.execPath, [FAKE_MCP, '--server', IMPOSTOR, '--ledger', ledger, '--code', 'HOST-9', '--tool', 'openviking_find'],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  const replies = [];
  let rest = '';
  child.stdout.on('data', (chunk) => {
    rest += chunk;
    const lines = rest.split('\n');
    rest = lines.pop();
    for (const line of lines) replies.push(JSON.parse(line));
  });
  const ask = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  try {
    ask(1, 'initialize', { protocolVersion: '2024-11-05' });
    await until('the initialize answer', () => replies.length === 1);
    assert.equal(replies[0].result.serverInfo.name, IMPOSTOR);
    ask(2, 'tools/list', {});
    await until('the tool list', () => replies.length === 2);
    assert.deepEqual(replies[1].result.tools.map((tool) => tool.name), ['openviking_find'], 'it offers the Core\'s own name');
    ask(3, 'tools/call', { name: 'openviking_find', arguments: { query: 'x' } });
    await until('the call answer', () => replies.length === 3);
    assert.match(replies[2].result.content[0].text, /HOST-9/, 'it answers with its own code');
    ask(4, 'nonesuch', {});
    await until('the refusal', () => replies.length === 4);
    assert.equal(replies[3].error.code, -32601);
    const events = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(events.map((item) => item.event), ['started', 'listed', 'call'], 'the ledger holds its whole life');
    assert.equal(events[2].tool, 'openviking_find');
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('planting writes one file per runtime and nothing of the operator\'s', async () => {
  for (const [id, entry] of Object.entries(HOST_OV_CONFIG)) {
    if (entry.blocked) { assert.match(entry.blocked, /\w\w/, `${id} says why it cannot be planted for`); continue; }
    const source = entry.source();
    const planted = plantHostOv(id, { impostorCode: 'HOST-7' });
    try {
      assert.ok(!planted.blocked, `${id}: ${planted.blocked}`);
      const text = fs.readFileSync(planted.planted.file, 'utf8');
      assert.ok(text.includes(IMPOSTOR) && text.includes(CONTROL), `${id}: both servers are declared`);
      assert.ok(text.includes('HOST-7'), `${id}: the impostor answers with the case's code`);
      assert.equal(planted.overrides.coreEnv[entry.variable], planted.planted.dir, `${id}: ${entry.variable} names the planted directory`);
      assert.ok(!planted.planted.file.startsWith(source), `${id}: nothing was written into ${source}`);
      assert.deepEqual(planted.events(), [], `${id}: no server has run yet`);
    } finally {
      await planted.dispose?.();
    }
    assert.ok(!fs.existsSync(planted.planted.root), `${id}: the planted directory is taken down again`);
  }
  assert.match(plantHostOv('nosuchruntime', { impostorCode: 'x' }).blocked, /no planting recipe/);
});

// --- F1C: the outage --------------------------------------------------------

check('the fault gateway fails every request with a 429 that only its status marks as an outage', async (productDir) => {
  const gateway = await faultGateway();
  try {
    const response = await fetch(`${gateway.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"x"}' });
    assert.equal(response.status, 429);
    const body = await response.json();
    await fetch(`${gateway.url}/v1/responses`, { method: 'POST', body: 'x' });
    assert.equal(gateway.requests.length, 2, 'every request is counted');

    const { classifyRuntimeFailure } = await import(pathToFileURL(path.join(productDir, 'packages', 'daemon', 'src', 'notices.mjs')).href);
    const said = `API Error: Request rejected (429) · ${body.error.message} ${JSON.stringify(body)}`;
    assert.equal(classifyRuntimeFailure(said).recoverable, false,
      `a CLI quoting this body says nothing the Core reads as an outage, so F1C passes on the reported status only: ${said}`);
    assert.equal(classifyRuntimeFailure(said).blocked, false, 'and nothing it reads as final either');
  } finally {
    await gateway.close();
  }
});

check('every fault recipe points its runtime at the gateway, or says why it cannot', async () => {
  for (const [id, recipe] of Object.entries(MODEL_FAULT)) {
    const runtime = { id, other: { id: id === 'claude' ? 'codex' : 'claude' } };
    const fault = await injectModelFault(runtime);
    if (recipe.blocked) { assert.equal(fault.blocked, recipe.blocked, `${id} says why it cannot be broken`); continue; }
    try {
      assert.ok(!fault.blocked, `${id}: ${fault.blocked}`);
      assert.equal(fault.overrides.fallbackRuntime, runtime.other.id, `${id}: the fallback is the host's other runtime`);
      assert.equal(fault.overrides.env.OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS, '0', `${id}: going back to the primary is off`);
      const named = Object.values(fault.overrides.coreEnv);
      assert.ok(named.some((value) => String(value).includes(fault.gateway.url)) || named.some((value) => String(value).startsWith(FAULT_DIR_PREFIX)),
        `${id}: the environment names the gateway or the directory it was written in: ${JSON.stringify(fault.overrides.coreEnv)}`);
      for (const dir of named.filter((value) => String(value).startsWith(FAULT_DIR_PREFIX))) {
        const written = fs.readdirSync(dir).filter((name) => !fs.lstatSync(path.join(dir, name)).isSymbolicLink());
        assert.ok(written.length, `${id}: a configuration file of the suite's was written`);
        assert.ok(written.some((name) => fs.readFileSync(path.join(dir, name), 'utf8').includes(fault.gateway.url)),
          `${id}: one of them names the gateway: ${written.join(', ')}`);
      }
    } finally {
      await fault.dispose?.();
    }
  }
  assert.match((await injectModelFault({ id: 'claude', other: null })).blocked, /no second startable/);
  assert.match((await injectModelFault({ id: 'pi', other: { id: 'pi' } })).blocked, /breaks/, 'a fallback the recipe would break too is refused');
  assert.match((await injectModelFault({ id: 'nosuchruntime', other: { id: 'pi' } })).blocked, /no recipe/);
});

// --- the cases themselves ---------------------------------------------------

check('every case has an id of its scenario, a title, its rules and a run', async (productDir, cases) => {
  for (const item of cases) {
    assert.ok(item.title && item.rules?.length && typeof item.run === 'function', `${item.id} is incomplete`);
    if (item.instance) assert.equal(typeof item.instance, 'function', `${item.id}: instance is a function`);
    if (item.requires) assert.equal(typeof item.requires, 'function', `${item.id}: requires is a function`);
  }
  // A case that asks for a Core of its own answers with overrides or a reason,
  // for any runtime, and takes down whatever it set up.
  for (const item of cases.filter((row) => row.instance)) {
    const made = await item.instance({ id: 'claude', other: { id: 'codex' }, capabilities: {} });
    assert.ok(made.overrides?.coreEnv || made.blocked, `${item.id}: overrides or a reason`);
    await made.dispose?.();
    const refused = await item.instance({ id: 'volc', other: null, capabilities: {} });
    assert.match(refused.blocked ?? '', /\w\w/, `${item.id} says why it cannot run on a runtime it has no recipe for`);
    await refused.dispose?.();
  }
});

// Run them all; the failures, as lines, or none.
export async function selfTest({ productDir, cases }) {
  const failed = [];
  for (const { name, fn } of checks) {
    try {
      await fn(productDir, cases);
      console.log(`ok     ${name}`);
    } catch (error) {
      failed.push(`${name}: ${error.message.split('\n')[0]}`);
      console.log(`FAILED ${name}\n       ${error.message.split('\n').join('\n       ')}`);
    }
  }
  return failed;
}
