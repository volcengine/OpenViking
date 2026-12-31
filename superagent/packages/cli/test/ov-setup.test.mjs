// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { configureOpenViking, discoverOpenViking, prepareInstanceOpenViking, readOVSoul, saveOVConnection, takenIdentities, writeOVSoul } from '../src/ov-setup.mjs';
import { BYTEPLUS_OV_URL, canRegisterUser, detectOpenViking, HOSTED_OV_URL, LOCAL_OV_URL, ovAddresses, ovMemoryPage, savedOVConfigPath } from '../src/ov.mjs';
import { Prompter } from '../src/prompt.mjs';
import { stripAnsi } from '../src/ui.mjs';
import { setLanguage } from '../src/i18n.mjs';

function fixture(t, answers) {
  setLanguage('en');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-ov-form-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const input = new PassThrough();
  input.end(answers.join('\n') + '\n');
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk) => { text += chunk; });
  const prompter = new Prompter({ input, output });
  t.after(() => prompter.close());
  return { home, options: { prompter, env: { HOME: home }, homeDir: home }, text: () => text };
}

// A colour terminal, keys typed once what they answer is on screen.
function terminal(t) {
  setLanguage('en');
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 100, rows: 40, getColorDepth: () => 24 });
  let shown = '';
  const waiting = [];
  output.on('data', (chunk) => {
    shown += chunk;
    while (waiting.length && waiting[0][0].test(stripAnsi(shown))) {
      const [, ...keys] = waiting.shift();
      setImmediate(() => { for (const key of keys) input.write(key); });
    }
  });
  const prompter = new Prompter({ input, output, env: {} });
  t.after(() => prompter.close());
  return { prompter, type: (...steps) => waiting.push(...steps), screen: () => stripAnsi(shown) };
}

const remote = 'https://ov.example:9443';
function fetchOV({ local = false, key = 'test-secret', calls = [], version } = {}) {
  return async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.startsWith(LOCAL_OV_URL)) {
      if (!local) throw new Error('offline');
      return Response.json({ status: 'ok', auth_mode: 'dev', result: [] });
    }
    assert.ok(url.startsWith(remote));
    if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'api_key', ...(version === undefined ? {} : { version }) });
    return init.headers['X-API-Key'] === key
      ? Response.json({ status: 'ok', result: [] })
      : Response.json({ status: 'error', message: 'sensitive server details' }, { status: 401 });
  };
}

test('a server is asked what it needs: with nothing set up here, its address and one key are all that is typed', async (t) => {
  const h = fixture(t, ['3', 'ov.example:9443', 'test-secret']);
  const calls = [];
  const result = await configureOpenViking({ ...h.options, fetchImpl: fetchOV({ calls }) });
  assert.deepEqual(result.config, { url: remote, api_key: 'test-secret' });
  assert.equal(result.usable, true);
  assert.deepEqual(result.identity, { mode: 'key' });
  assert.match(h.text(), /\? Which OpenViking keeps the assistant’s memory\n {2}1\) OpenViking on Volcengine\n {2}2\) BytePlus OpenViking\n {2}3\) Enter an OpenViking address\n\? Number/);
  assert.match(h.text(), /\? Address of the OpenViking: \n/, 'no default address stands in the way');
  assert.doesNotMatch(h.text(), /Account|Agent|127\.0\.0\.1/);
  assert.doesNotMatch(h.text(), /test-secret|sensitive server details/);
  assert.ok(calls.every(({ headers }) => !headers['X-OpenViking-Account']));
  assert.deepEqual(fs.readdirSync(h.home), [], 'selecting a connection does not save it');
});

test('a server without authentication is connected on its address alone', async (t) => {
  const h = fixture(t, ['4', 'localhost']);
  const dev = async (url) => {
    if (!/^http:\/\/(127\.0\.0\.1|localhost):1933\//.test(url)) throw new Error('offline');
    return Response.json({ status: 'ok', auth_mode: 'dev', result: { user: 'default' } });
  };
  const result = await configureOpenViking({ ...h.options, fetchImpl: dev });
  assert.deepEqual(result.config, { url: 'http://localhost:1933' });
  assert.deepEqual(result.identity, { mode: 'instance' });
  // The one on the default address answered, so it is offered as what it is.
  assert.match(h.text(), /1\) The OpenViking on this machine\s+127\.0\.0\.1:1933\n/);
  assert.doesNotMatch(h.text(), /\? API Key/);
});

test('setup warns only when the selected OV version is known to update soul through extraction', async (t) => {
  for (const [version, warning] of [
    ['0.5.4', true],
    ['v0.4.18', true],
    ['0.5.5', false],
    ['0.6.0', false],
    [null, false],
    ['development', false],
  ]) {
    const h = fixture(t, ['3', remote, 'test-secret']);
    const result = await configureOpenViking({ ...h.options, fetchImpl: fetchOV({ version }) });
    assert.equal(result.version, version);
    assert.equal(h.text().includes('rewrites the assistant’s role'), warning, `version: ${version}`);
  }
});

// The hosted service checks the key even on /health and reports the key's user.
function fetchHosted({ key = 'hosted-key', user = 'test-user', role, calls = [], endpoint = HOSTED_OV_URL } = {}) {
  return async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.startsWith(LOCAL_OV_URL)) throw new Error('offline');
    assert.ok(url.startsWith(`${endpoint}/`));
    if (init.headers['X-API-Key'] !== key) return Response.json({ status: 'error', message: 'sensitive' }, { status: 401 });
    if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'api_key', user_id: user, ...(role ? { role, account_id: 'acct' } : {}) });
    return Response.json({ status: 'ok', result: { initialized: true, user } });
  };
}

test('the hosted service is the default and needs only an API key; the instance runs as the user that key logs in as', async (t) => {
  const h = fixture(t, ['', 'hosted-key']);
  const calls = [];
  const result = await configureOpenViking({ ...h.options, fetchImpl: fetchHosted({ calls }) });
  assert.deepEqual(result.config, { url: HOSTED_OV_URL, api_key: 'hosted-key', user: 'test-user' });
  assert.equal(result.user, 'test-user');
  assert.deepEqual(result.identity, { mode: 'key' });
  assert.ok(calls.some(({ url }) => url === `${HOSTED_OV_URL}/api/v1/system/status`));
  assert.match(h.text(), /Copy the API key under User management[^\n]*\n\s+https:\/\/console\.volcengine\.com\/vikingdb\/openviking\/\n/);
  assert.match(h.text(), /Connected to OpenViking on Volcengine · user test-user/);
  assert.doesNotMatch(h.text(), /Account|hosted-key/);
});

test('BytePlus uses its own endpoint and the existing key, including for an administrator', async (t) => {
  const form = fixture(t, ['2', 'hosted-key']);
  const calls = [];
  const endpoint = 'https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking';
  const result = await configureOpenViking({ ...form.options, fetchImpl: fetchHosted({ endpoint, role: 'admin', calls }) });
  assert.equal(result.config.url, endpoint);
  assert.deepEqual(result.identity, { mode: 'key' });
  assert.equal(canRegisterUser(result), false);
  assert.ok(calls.some(({ url }) => url === `${endpoint}/api/v1/system/status`));
  assert.ok(calls.every(({ url, headers }) => !headers['X-API-Key'] || url.startsWith(`${endpoint}/`)));
  assert.match(form.text(), /Connected to BytePlus OpenViking · account acct · user test-user\n/);
  assert.doesNotMatch(form.text(), /hosted-key|console\.volcengine\.com|recommended/);
  assert.match(form.text(), /https:\/\/console\.byteplus\.com\/vikingdb\/openviking\n/);
  assert.doesNotMatch(form.text(), /openviking\.ai/);
  assert.equal(await ovMemoryPage(endpoint), 'https://console.byteplus.com/vikingdb/openviking');
});

test('an administrator key runs the instance as it is, with no question about users', async (t) => {
  const h = fixture(t, ['1', 'hosted-key']);
  const result = await configureOpenViking({ ...h.options, instanceId: 'bob', fetchImpl: fetchHosted({ user: 'alice', role: 'admin' }) });
  assert.deepEqual(result.identity, { mode: 'key' });
  assert.equal(result.config.api_key, 'hosted-key');

  const own = fixture(t, ['3', remote, 'admin-key']);
  const direct = await configureOpenViking({ ...own.options, instanceId: 'bob', fetchImpl: fetchKeys({ 'admin-key': { user: 'boss', role: 'admin' } }) });
  assert.deepEqual(direct.identity, { mode: 'key' });
  assert.doesNotMatch(own.text(), /Which identity|new user/i);
});

test('a machine already on the hosted service goes on with it on Enter', async (t) => {
  const h = fixture(t, ['']);
  fs.mkdirSync(path.join(h.home, '.openviking'));
  const cli = path.join(h.home, '.openviking', 'ovcli.conf');
  fs.writeFileSync(cli, JSON.stringify({ url: HOSTED_OV_URL, api_key: 'hosted-key' }));
  const result = await configureOpenViking({ ...h.options, fetchImpl: fetchHosted({ role: 'user' }) });
  assert.equal(result.config.url, HOSTED_OV_URL);
  assert.equal(result.configPath, cli);
  assert.match(h.text(), /1\) The connection already set up here\s+OpenViking on Volcengine · account acct · user test-user\n/);
  assert.doesNotMatch(h.text(), /console\.volcengine\.com/);
});

test('a rejected key is asked again on the spot, without the menu', async (t) => {
  const h = fixture(t, ['1', 'wrong-key', 'hosted-key']);
  const result = await configureOpenViking({ ...h.options, fetchImpl: fetchHosted() });
  assert.equal(result.config.api_key, 'hosted-key');
  assert.match(h.text(), /did not accept this API key \(HTTP 401\); paste it again/);
  assert.equal(h.text().split('Which OpenViking').length, 2);
  assert.doesNotMatch(h.text(), /wrong-key|hosted-key|sensitive/);
});

test('a key a page put spaces or other characters into is refused before it is sent', async (t) => {
  const h = fixture(t, ['1', 'hosted key', '钥匙', 'hosted-key']);
  const calls = [];
  await configureOpenViking({ ...h.options, fetchImpl: fetchHosted({ calls }) });
  assert.equal(h.text().split('does not look like an API key').length, 3);
  assert.ok(calls.every(({ headers }) => [undefined, 'hosted-key'].includes(headers['X-API-Key'])));
});

test('a server that does not answer, or is something else, is said so and its address asked again', async (t) => {
  const h = fixture(t, ['3', 'not an address', 'down.example', 'www.example', remote, 'test-secret']);
  const ov = fetchOV();
  const result = await configureOpenViking({ ...h.options, fetchImpl: async (url, init) => {
    if (url.startsWith('https://www.example')) return new Response('<html>', { status: 404, headers: { 'content-type': 'text/html' } });
    if (!url.startsWith(remote)) throw new TypeError('fetch failed');
    return ov(url, init);
  } });
  assert.equal(result.url, remote);
  assert.match(h.text(), /does not look like an address/);
  assert.match(h.text(), /Cannot reach down\.example/);
  assert.match(h.text(), /www\.example answers, but not like an OpenViking \(HTTP 404\)/);
});

test('a network that fails after the key is typed is tried again with the same key', async (t) => {
  const h = fixture(t, ['1', 'hosted-key', 'y']);
  const hosted = fetchHosted();
  let failures = 1;
  const result = await configureOpenViking({ ...h.options, fetchImpl: async (url, init) => {
    if (url.startsWith(HOSTED_OV_URL) && failures-- > 0) throw new TypeError('fetch failed');
    return hosted(url, init);
  } });
  assert.equal(result.config.api_key, 'hosted-key');
  assert.match(h.text(), /Cannot reach OpenViking on Volcengine/);
});

test('addresses: a scheme and port are filled in, pages of a server name the server, and anything else is no address', () => {
  for (const [typed, expected] of [
    ['https://ov.example:9443/', ['https://ov.example:9443']],
    ['ov.example', ['https://ov.example', 'http://ov.example']],
    ['http://ov.example', ['http://ov.example', 'https://ov.example']],
    ['ov.example:1933', ['http://ov.example:1933', 'https://ov.example:1933']],
    ['10.0.0.5', ['http://10.0.0.5:1933', 'http://10.0.0.5', 'https://10.0.0.5']],
    ['localhost:2000', ['http://localhost:2000', 'https://localhost:2000']],
    ['http://10.0.0.5:1933/studio/#/files', ['http://10.0.0.5:1933']],
    ['https://gw.example/openviking/mcp', ['https://gw.example/openviking']],
    ['https://console.volcengine.com/vikingdb/openviking/region:cn', [HOSTED_OV_URL]],
    ['https://openviking.ai/byteplus/?utm_source=docs', [BYTEPLUS_OV_URL]],
    ['https://console.byteplus.com/vikingdb/openviking/', [BYTEPLUS_OV_URL]],
    ['ovcli', []], ['two words', []], ['ftp://ov.example', []], ['https://me:pw@ov.example', []], ['', []],
  ]) assert.deepEqual(ovAddresses(typed), expected, typed);
});

test('an API key server replaces a stale configured identity with the one the key logs in as', async (t) => {
  // A path is taken where an address is, for a connection kept in a file.
  const h = fixture(t, ['3', '~/remote.json']);
  fs.writeFileSync(path.join(h.home, 'remote.json'), JSON.stringify({ url: remote, api_key: 'test-secret', account: 'team', user: 'stale' }));
  const result = await configureOpenViking({ ...h.options, fetchImpl: async (url, init) => {
    if (url.startsWith(LOCAL_OV_URL)) throw new Error('offline');
    if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'api_key' });
    assert.equal(init.headers['X-API-Key'], 'test-secret');
    return Response.json({ status: 'ok', result: { initialized: true, user: 'amy' } });
  } });
  assert.deepEqual(result.config, { url: remote, api_key: 'test-secret', user: 'amy' });
  assert.match(h.text(), /Connected to ov\.example:9443 · user amy\n/);
  assert.doesNotMatch(h.text(), /account team|user stale|test-secret/);
  // Without a reported user nothing is guessed: the configured one is not shown as the key's.
  const unknown = await detectOpenViking({ env: h.options.env, homeDir: h.home, configPath: path.join(h.home, 'remote.json'),
    fetchImpl: async (url) => (url.endsWith('/health') ? Response.json({ status: 'ok', auth_mode: 'api_key' }) : Response.json({ status: 'ok', result: [] })) });
  assert.equal(unknown.user, null);
});

test('discovery lists each config source once, with addresses and failed checks', async (t) => {
  const h = fixture(t, []);
  const preferred = path.join(h.home, 'instance.json');
  fs.writeFileSync(preferred, JSON.stringify({ url: remote, api_key: 'test-secret' }));
  fs.mkdirSync(path.join(h.home, '.openviking'));
  fs.writeFileSync(path.join(h.home, '.openviking', 'ovcli.conf'), JSON.stringify({ url: remote, api_key: 'wrong' }));
  const entries = await discoverOpenViking({ ...h.options, preferredConfigPath: preferred,
    env: { HOME: h.home, OPENVIKING_CLI_CONFIG_FILE: preferred },
    fetchImpl: fetchOV() });
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map(({ usable }) => usable), [true, false, false]);
  assert.equal(entries[0].url, remote);
});

test('a shared config the instance already copied is not offered again; one that would change something is', async (t) => {
  const h = fixture(t, []);
  const shared = { url: remote, api_key: 'test-secret', account: 'team', user: 'owner', plugin: { recall: false } };
  const current = path.join(h.home, 'asd.json');
  fs.writeFileSync(current, JSON.stringify({ ...shared, url: `${remote}/`, actor_peer_id: 'asd' }));
  fs.mkdirSync(path.join(h.home, '.openviking'));
  const cli = path.join(h.home, '.openviking', 'ovcli.conf');
  fs.writeFileSync(cli, JSON.stringify(shared));
  const found = async () => (await discoverOpenViking({ ...h.options, preferredConfigPath: current, fetchImpl: fetchOV() }))
    .map(({ configPath, local }) => (local ? 'local' : configPath));
  assert.deepEqual(await found(), [current, 'local']);
  fs.writeFileSync(cli, JSON.stringify({ ...shared, plugin: { recall: true } }));
  assert.deepEqual(await found(), [current, cli, 'local']);
});

test('one row for each server and user: beside a connection that works, no stale copy and no broken one is offered', async (t) => {
  const h = fixture(t, ['1']);
  const elsewhere = path.join(h.home, 'elsewhere.conf');
  fs.writeFileSync(elsewhere, JSON.stringify({ url: 'https://other.example', api_key: 'expired' }));
  h.options.env = { ...h.options.env, OPENVIKING_CLI_CONFIG_FILE: elsewhere };
  fs.mkdirSync(path.join(h.home, '.openviking'));
  fs.writeFileSync(path.join(h.home, '.openviking', 'ovcli.conf'), JSON.stringify({ url: remote, api_key: 'wrong' }));
  fs.mkdirSync(path.dirname(savedOVConfigPath(h.home)), { recursive: true });
  fs.writeFileSync(savedOVConfigPath(h.home), JSON.stringify({ url: remote, api_key: 'test-secret' }));
  const result = await configureOpenViking({ ...h.options, fetchImpl: async (url, init) => {
    if (url.startsWith(LOCAL_OV_URL)) throw new Error('offline');
    if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'api_key' });
    return init.headers['X-API-Key'] === 'test-secret'
      ? Response.json({ status: 'ok', result: { initialized: true, user: 'amy' } })
      : Response.json({ status: 'error' }, { status: 401 });
  } });
  assert.equal(result.user, 'amy');
  const menu = h.text();
  assert.match(menu, /1\) The connection already set up here\s+ov\.example:9443 · user amy\n {2}2\) OpenViking on Volcengine/);
  assert.doesNotMatch(menu, /ovcli\.conf|ov-connection\.json|test-secret|wrong|https:\/\/ov/, 'paths, schemes and keys stay off the menu');
});

test('a connection whose key stopped working asks for a new key only, and the file it came from is left alone', async (t) => {
  const h = fixture(t, ['1', 'test-secret']);
  fs.mkdirSync(path.join(h.home, '.openviking'));
  const cli = path.join(h.home, '.openviking', 'ovcli.conf');
  const stale = JSON.stringify({ url: remote, api_key: 'expired', plugin: { recall: true } });
  fs.writeFileSync(cli, stale);
  const result = await configureOpenViking({ ...h.options, fetchImpl: fetchOV() });
  assert.match(h.text(), /1\) The connection already set up here\s+ov\.example:9443 · its API key no longer works; enter a new one\n/);
  assert.deepEqual(result.config, { url: remote, api_key: 'test-secret', plugin: { recall: true } });
  assert.equal(result.configPath, null, 'the file does not hold this key');
  assert.equal(fs.readFileSync(cli, 'utf8'), stale);
});

test('a configured server that is down says so, and works on the row once it is started', async (t) => {
  const h = fixture(t, ['1', '1']);
  fs.mkdirSync(path.join(h.home, '.openviking'));
  fs.writeFileSync(path.join(h.home, '.openviking', 'ovcli.conf'), JSON.stringify({ url: LOCAL_OV_URL }));
  let up = false;
  const result = await configureOpenViking({ ...h.options, fetchImpl: async () => {
    if (!up) throw new TypeError('fetch failed');
    return Response.json({ status: 'ok', auth_mode: 'dev', result: { user: 'default' } });
  }, detect: async (options) => {
    const answer = await detectOpenViking(options);
    // Started while the menu is open, after the first choice was refused.
    if (options.config && !answer.usable) up = true;
    return answer;
  } });
  assert.match(h.text(), /127\.0\.0\.1:1933 · not answering now/);
  assert.match(h.text(), /Cannot reach 127\.0\.0\.1:1933/);
  assert.equal(result.usable, true);
});

test('a configured local connection is checked with its identity without an anonymous duplicate', async (t) => {
  const h = fixture(t, ['1']);
  fs.mkdirSync(path.join(h.home, '.openviking'));
  const config = { url: `${LOCAL_OV_URL}/`, account: 'team', user: 'owner' };
  fs.writeFileSync(path.join(h.home, '.openviking', 'ovcli.conf'), JSON.stringify(config));
  const calls = [];
  const result = await configureOpenViking({ ...h.options, fetchImpl: async (url, init) => {
    calls.push(url);
    assert.equal(init.headers['X-OpenViking-Account'], 'team');
    assert.equal(init.headers['X-OpenViking-User'], 'owner');
    return Response.json({ status: 'ok', auth_mode: 'trusted', result: [] });
  } });
  assert.equal(result.usable, true);
  assert.deepEqual(result.identity, { mode: 'instance' });
  assert.equal(calls.length, 4, 'discovery and the selected config each check health and identity');
  assert.match(h.text(), /Connected to 127\.0\.0\.1:1933 · account team\n/);
  assert.match(h.text(), /1\) The connection already set up here\s+127\.0\.0\.1:1933 · account team\n {2}2\) OpenViking on Volcengine/);
});

test('a Trusted server asks for its key, Account and User, and only because it needs them', async (t) => {
  const h = fixture(t, ['1', 'root-key', '', 'owner']);
  const result = await configureOpenViking({ ...h.options, fetchImpl: async (url, init) => {
    if (url.endsWith('/health') && !init.headers['X-API-Key']) return Response.json({ status: 'ok', auth_mode: 'trusted' });
    if (init.headers['X-API-Key'] !== 'root-key') return Response.json({ status: 'error', message: 'private server details' }, { status: 401 });
    if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'trusted' });
    return init.headers['X-OpenViking-Account'] && init.headers['X-OpenViking-User']
      ? Response.json({ status: 'ok', result: { user: init.headers['X-OpenViking-User'] } })
      : Response.json({ status: 'error', message: 'private server details' }, { status: 400 });
  } });
  assert.deepEqual(result.config, { url: LOCAL_OV_URL, api_key: 'root-key', account: 'default', user: 'owner' });
  assert.deepEqual(result.identity, { mode: 'instance' });
  assert.match(h.text(), /1\) The OpenViking on this machine\s+127\.0\.0\.1:1933 · needs an API key\n/);
  assert.match(h.text(), /tells people apart by Account and User/);
  assert.doesNotMatch(h.text(), /HTTP 40|private server details|root-key/);
});

test('← in a form goes back to the menu as it was, and leaves the menu when setup lets it', async (t) => {
  const { prompter, type, screen } = terminal(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-ov-form-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  prompter.navigable = true;
  type([/Which OpenViking/, '\r'], [/API Key › /, '\x1b[D'], [/Which OpenViking[^]*Which OpenViking/, '\x1b[D']);
  await assert.rejects(configureOpenViking({ prompter, env: { HOME: home }, homeDir: home, canGoBack: true, title: null,
    fetchImpl: async () => { throw new TypeError('fetch failed'); } }), { name: 'GoBack' });
  assert.match(screen(), /←/);
});

// An API key server that knows who each key is.
function fetchKeys(keys) {
  return async (url, init) => {
    if (url.startsWith(LOCAL_OV_URL)) throw new Error('offline');
    const who = keys[init.headers['X-API-Key']];
    if (!who) return Response.json({ status: 'error' }, { status: 401 });
    if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'api_key', account_id: 'team', user_id: who.user, role: who.role });
    return Response.json({ status: 'ok', result: { initialized: true, user: who.user } });
  };
}

test('a key another instance logs in with is used without a question, and setup says they share a memory', async (t) => {
  const h = fixture(t, ['3', remote, 'amy-key']);
  const other = path.join(h.home, 'asd.json');
  fs.writeFileSync(other, JSON.stringify({ url: `${remote}/`, api_key: 'amy-key', user: 'amy' }));
  const taken = takenIdentities({ agents: [{ id: 'asd', displayName: 'Ken', ovConfig: other }, { id: 'fresh', ovConfig: null }], exclude: 'fresh', homeDir: h.home });
  const result = await configureOpenViking({ ...h.options, taken, instanceId: 'fresh',
    fetchImpl: fetchKeys({ 'amy-key': { user: 'amy', role: 'user' } }) });
  assert.match(h.text(), /Ken uses the same OpenViking user: they share one memory/);
  assert.deepEqual(result.identity, { mode: 'key' });
  assert.equal(result.sharedWith, 'Ken');
  assert.equal(result.config.user, 'amy');
});

test('the key of the owner\'s own OpenViking CLI is used without a remark; a Trusted server derives a user', async (t) => {
  const h = fixture(t, ['']);
  fs.mkdirSync(path.join(h.home, '.openviking'));
  fs.writeFileSync(path.join(h.home, '.openviking', 'ovcli.conf'), JSON.stringify({ url: remote, api_key: 'bob-key' }));
  const taken = takenIdentities({ agents: [], homeDir: h.home });
  assert.equal(taken.length, 1);
  const result = await configureOpenViking({ ...h.options, taken, instanceId: 'fresh',
    fetchImpl: fetchKeys({ 'bob-key': { user: 'bob', role: 'user' } }) });
  assert.deepEqual(result.identity, { mode: 'key' });
  assert.equal(result.sharedWith, null);
  assert.doesNotMatch(h.text(), /share one memory/);
});

test('a Root key, which reads and writes no memory, makes the assistant a user and is not kept', async (t) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
    const key = init.headers['X-API-Key'];
    if (!url.startsWith(remote)) throw new Error('offline');
    if (url.endsWith('/health')) {
      if (!key) return Response.json({ status: 'ok', auth_mode: 'api_key' });
      return Response.json({ status: 'ok', auth_mode: 'api_key', account_id: 'default', user_id: key === 'root-key' ? 'default' : 'bob', role: key === 'root-key' ? 'root' : 'user' });
    }
    if (!key) return Response.json({ status: 'error' }, { status: 401 });
    if (url.endsWith('/users')) return Response.json({ status: 'ok', result: { user_key: 'bob-key' } });
    if (url.includes('/content/read')) return Response.json({ status: 'error', error: { code: 'PERMISSION_DENIED' } }, { status: key === 'root-key' ? 403 : 404 });
    return Response.json({ status: 'ok', result: { user: key === 'root-key' ? 'default' : 'bob' } });
  };
  const h = fixture(t, ['3', remote, 'root-key']);
  const detected = await configureOpenViking({ ...h.options, instanceId: 'bob', fetchImpl });
  assert.match(h.text(), /This is a Root key, which reads and writes no memory/);
  assert.deepEqual(detected.identity, { mode: 'register' });
  assert.equal(saveOVConnection(detected, h.options), null, 'the Root key is not left for the next instance');
  const prepared = await prepareInstanceOpenViking({ ...h.options, agent: { id: 'bob' }, detected, pending: new Set(), fetchImpl });
  assert.deepEqual(JSON.parse(fs.readFileSync(prepared, 'utf8')), { url: remote, api_key: 'bob-key', user: 'bob' });
  assert.deepEqual(calls.filter(({ url }) => url.includes('/admin/')), [
    { url: `${remote}/api/v1/admin/accounts/default/users`, method: 'POST', body: { user_id: 'bob', role: 'user' } }]);
  assert.doesNotMatch(h.text(), /root-key|bob-key/);

  // Saved in a config it is reported as what it is, not as a working connection.
  const file = path.join(h.home, 'root.json');
  fs.writeFileSync(file, JSON.stringify({ url: remote, api_key: 'root-key' }));
  const saved = await detectOpenViking({ env: {}, homeDir: h.home, configPath: file, fetchImpl });
  assert.equal(saved.usable, false);
  assert.match(saved.reason, /Root key/);
});

test('choosing a new user on the current admin connection writes a new config and preserves the old file until save', async (t) => {
  const h = fixture(t, ['1', '2']);
  const current = path.join(h.home, 'current.json');
  const original = JSON.stringify({ url: remote, api_key: 'admin-key', user: 'boss' });
  fs.writeFileSync(current, original);
  const registrations = [];
  const keys = fetchKeys({ 'admin-key': { user: 'boss', role: 'admin' }, 'new-key': { user: 'boss.fresh', role: 'user' } });
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/users')) {
      registrations.push({ url, body: JSON.parse(init.body), key: init.headers['X-API-Key'] });
      return Response.json({ status: 'ok', result: { user_key: 'new-key' } });
    }
    return keys(url, init);
  };
  const detected = await configureOpenViking({ ...h.options, preferredConfigPath: current, instanceId: 'fresh', fetchImpl });
  assert.match(h.text(), /1\) boss, the key’s own user[^\n]*\n {2}2\) A new user for this instance\s+boss\.fresh, its memory apart from yours\n/);
  assert.equal(detected.configPath, current);
  assert.equal(detected.identity.mode, 'register');
  const pending = new Set();
  const prepared = await prepareInstanceOpenViking({ ...h.options, agent: { id: 'fresh', ovConfig: current }, detected, pending, fetchImpl });
  assert.notEqual(prepared, current);
  assert.deepEqual(registrations, [{ url: `${remote}/api/v1/admin/accounts/team/users`,
    body: { user_id: 'boss.fresh', role: 'user' }, key: 'admin-key' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(prepared, 'utf8')), { url: remote, api_key: 'new-key', user: 'boss.fresh' });
  if (supportsFileModes) assert.equal(fs.statSync(prepared).mode & 0o777, 0o600);
  assert.deepEqual([...pending], [prepared]);
  assert.equal(fs.readFileSync(current, 'utf8'), original);
  // Keeping the existing key still reuses the connection without registration.
  assert.equal(await prepareInstanceOpenViking({ ...h.options, agent: { id: 'fresh', ovConfig: current },
    detected: { ...detected, identity: { mode: 'key' } }, pending, fetchImpl }), current);
  assert.equal(registrations.length, 1);
});

test('changing an instance keeps its connection on Enter, and can leave without choosing', async (t) => {
  const current = (home) => {
    const file = path.join(home, 'bob.json');
    fs.writeFileSync(file, JSON.stringify({ url: remote, api_key: 'test-secret' }));
    return file;
  };
  const h = fixture(t, ['']);
  const file = current(h.home);
  const kept = await configureOpenViking({ ...h.options, preferredConfigPath: file, leaveTo: 'Back', fetchImpl: fetchOV() });
  assert.equal(kept.configPath, file);
  assert.match(h.text(), /1\) Keep the current connection\s+ov\.example:9443\n {2}2\) OpenViking on Volcengine\n {2}3\) BytePlus OpenViking\n {2}4\) Enter an OpenViking address\n {2}5\) Back\n/);
  const leave = fixture(t, ['5']);
  await assert.rejects(configureOpenViking({ ...leave.options, preferredConfigPath: current(leave.home), leaveTo: 'Back', fetchImpl: fetchOV() }), { name: 'GoBack' });
});

test('a typed connection is kept privately for the next instance; a file new instances find anyway is not copied', async (t) => {
  const h = fixture(t, []);
  const saved = saveOVConnection({ usable: true, configPath: null, config: {
    url: remote, api_key: 'test-secret', account: 'team', user: 'owner', actor_peer_id: 'primary', agent_id: 'old',
  } }, h.options);
  assert.equal(saved, savedOVConfigPath(h.home));
  if (supportsFileModes) assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(saved, 'utf8')), { url: remote, api_key: 'test-secret', account: 'team', user: 'owner' });
  const detected = await detectOpenViking({ env: h.options.env, homeDir: h.home, fetchImpl: fetchOV() });
  assert.equal(detected.configPath, saved);
  assert.equal(detected.usable, true);

  const cli = path.join(h.home, '.openviking', 'ovcli.conf');
  fs.mkdirSync(path.dirname(cli));
  fs.writeFileSync(cli, JSON.stringify({ url: remote, api_key: 'rotated' }));
  const before = fs.readFileSync(saved, 'utf8');
  assert.equal(saveOVConnection({ usable: true, configPath: cli }, h.options), null);
  assert.equal(fs.readFileSync(saved, 'utf8'), before, 'a copy of ovcli.conf would go stale when its key rotates');
});

test('setup reads and seeds the soul in OpenViking with the instance identity; a missing soul reads as empty', async (t) => {
  const h = fixture(t, []);
  const configPath = path.join(h.home, 'instance.json');
  fs.writeFileSync(configPath, JSON.stringify({ url: remote, api_key: 'test-secret', user: 'bot' }));
  const uri = 'viking://~/SOUL.md';
  const calls = [];
  const answers = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const [status, body] = answers.shift();
    return new Response(JSON.stringify(body), { status });
  };
  answers.push([200, { status: 'ok', result: 'You are the bot.' }]);
  assert.equal(await readOVSoul({ configPath, uri, fetchImpl }), 'You are the bot.');
  assert.equal(calls[0].url, `${remote}/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=0&limit=-1&raw=true`);
  assert.equal(calls[0].init.headers['X-API-Key'], 'test-secret');
  assert.equal(calls[0].init.headers['X-OpenViking-User'], 'bot');
  answers.push([404, { status: 'error' }]);
  assert.equal(await readOVSoul({ configPath, uri, fetchImpl }), '');
  answers.push([500, { status: 'error' }]);
  await assert.rejects(() => readOVSoul({ configPath, uri, fetchImpl }), /HTTP 500/);

  // An older release refuses replace on a missing file: create makes it then.
  // Neither waits for indexing, which at the user root outlasts the timeout.
  answers.push([404, { status: 'error' }], [200, { status: 'ok', result: {} }]);
  assert.equal(await writeOVSoul({ configPath, uri, content: 'seed', fetchImpl }), uri);
  assert.deepEqual(calls.slice(-2).map(({ url, init }) => [url, JSON.parse(init.body)]), [
    [`${remote}/api/v1/content/write`, { uri, content: 'seed', mode: 'replace', wait: false }],
    [`${remote}/api/v1/content/write`, { uri, content: 'seed', mode: 'create', wait: false }],
  ]);
});

test('where the owner reads the memory: the console of the hosted service, or the Studio a server has', async () => {
  assert.equal(await ovMemoryPage(HOSTED_OV_URL), 'https://console.volcengine.com/vikingdb/openviking/');
  const page = (status, type) => async (url) => {
    assert.equal(url, `${remote}/studio/`);
    return new Response('<html>', { status, headers: { 'content-type': type } });
  };
  assert.equal(await ovMemoryPage(`${remote}/`, { fetchImpl: page(200, 'text/html; charset=utf-8') }), `${remote}/studio/`);
  assert.equal(await ovMemoryPage(remote, { fetchImpl: page(404, 'text/html') }), null);
  assert.equal(await ovMemoryPage(remote, { fetchImpl: page(200, 'application/json') }), null);
  assert.equal(await ovMemoryPage(remote, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }), null);
});
