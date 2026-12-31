// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isLocalSoul } from '../../daemon/src/conversation-policy.mjs';
import { OVConnection, readOVConfig } from '../../daemon/src/ov-connection.mjs';
import { listDirectory } from '../../daemon/src/ov-person.mjs';
import { availableInstanceOvConfig } from './manifest.mjs';
import {
  BYTEPLUS_OV_CONSOLE_URL, BYTEPLUS_OV_URL, HOSTED_OV_CONSOLE_URL, HOSTED_OV_URL, LOCAL_OV_URL, PEER_FIELDS,
  canRegisterUser, detectOpenViking, instanceOvConfig, instanceUserName,
  ovAddresses, ovMissing, ovPlace, requestNamesUser, savedOVConfigPath, writeInstanceOvConfig,
} from './ov.mjs';
import { GoBack, KEY_TAIL } from './prompt.mjs';
import { t } from './i18n.mjs';

// Only display the address, never URL credentials or a query string.
function address(value) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, '')}`;
  } catch { return t('地址未配置', 'no address configured'); }
}

function sourceConfig(detected) {
  return detected.config ?? (detected.configPath ? readOVConfig(detected.configPath) : { url: detected.url });
}

const canonical = (value) => (Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    : value);

// Older OV releases let memory extraction update soul.md. An absent or
// unfamiliar version cannot prove that behavior, so it never blocks setup or
// produces a speculative warning.
function hasLegacySoulExtraction(version) {
  if (typeof version !== 'string') return false;
  const match = version.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return false;
  const parts = match.slice(1).map((part) => Number(part ?? 0));
  return parts[0] === 0 && (parts[1] < 5 || (parts[1] === 5 && parts[2] < 5));
}

function warnAboutLegacySoulExtraction(prompter, version) {
  if (!hasLegacySoulExtraction(version)) return;
  prompter.warn(t(`OpenViking ${version} 会自动改写助手的角色设定，建议升级到 0.5.5 以上`,
    `OpenViking ${version} rewrites the assistant’s role on its own; upgrade it to 0.5.5 or later`));
}

// Everything an instance copy takes from a config: all of it but the peer the
// copy drops. Null for a file that cannot be read.
function connectionKey(configPath) {
  let config;
  try { config = { ...readOVConfig(configPath) }; } catch { return null; }
  for (const field of PEER_FIELDS) delete config[field];
  config.url = String(config.url ?? '').replace(/\/+$/, '');
  return JSON.stringify(canonical(config));
}

export async function discoverOpenViking({
  env = process.env, homeDir = env.HOME || os.homedir(), fetchImpl = globalThis.fetch,
  preferredConfigPath, detect = detectOpenViking,
} = {}) {
  const sources = [];
  const seen = new Set();
  const add = (configPath, more = {}) => {
    if (!configPath || seen.has(configPath)) return;
    seen.add(configPath);
    sources.push({ configPath, ...more });
  };
  add(preferredConfigPath, { current: true });
  add((env.OPENVIKING_CLI_CONFIG_FILE || '').trim());
  // The connection entered in setup last time, and the OpenViking CLI's own.
  for (const file of [savedOVConfigPath(homeDir), path.join(homeDir, '.openviking', 'ovcli.conf')]) {
    if (fs.existsSync(file)) add(file);
  }
  // Choosing either of two identical connections gives the instance the same
  // config (its own identity is kept), so only the first is offered.
  const keys = new Set();
  const unique = sources.filter(({ configPath }) => {
    const key = connectionKey(configPath);
    if (key === null) return true;
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
  // Only the instance being edited may contribute a private config.
  const candidates = await Promise.all(unique.map(async (source) => ({
    ...await detect({ env, homeDir, fetchImpl, ...source }), ...source,
  })));
  // A configured local connection already checks this service with its identity.
  // Probing it again without credentials produces misleading Trusted-mode errors.
  if (!candidates.some(({ url }) => url === LOCAL_OV_URL)) {
    const source = { config: { url: LOCAL_OV_URL }, local: true };
    const result = await detect({ env, homeDir, fetchImpl, ...source });
    if (result.usable && result.authMode !== 'dev') {
      result.usable = false;
      result.reason = t('OpenViking 服务已启动，请配置身份信息和凭据', 'OpenViking is running; configure identity and credentials');
    }
    candidates.push({ ...result, ...source });
  }
  return candidates;
}

// An API key alone decides who a request runs as; the server ignores Account
// and User headers. Keep the user the key logs in as, which names the
// instance's private area (mail archive paths), instead of a typed or stale one.
function keyIdentity(config, result) {
  if (result.authMode !== 'api_key' || !result.user) return config;
  const { account: _account, ...rest } = config;
  return { ...rest, user: result.user };
}

// Who the other instances, and the owner's own OpenViking CLI (which their
// Claude Code or Codex plugins use too), are in OV. Under an API key the key is
// the identity, so one of theirs is not handed to another instance unasked.
// `instance` names one of the owner's instances among them.
export function takenIdentities({ agents = [], exclude = null, homeDir = os.homedir() } = {}) {
  const taken = [];
  for (const agent of agents) {
    if (agent.id === exclude || !agent.ovConfig) continue;
    try {
      const config = readOVConfig(agent.ovConfig);
      taken.push({ instance: agent.displayName || agent.id, url: config.url, user: config.user ?? null, apiKey: config.api_key ?? null });
    } catch {}
  }
  try {
    const config = readOVConfig(path.join(homeDir, '.openviking', 'ovcli.conf'));
    // Its user field does not say who its key logs in as; only the key does.
    if (config.api_key) taken.push({ url: config.url, user: null, apiKey: config.api_key });
  } catch {}
  return taken;
}

// The ids of the instances that keep something of theirs with this OpenViking
// user, on this machine or on another one: two instances of one id would run
// each other's timers. None when it cannot be read.
export async function knownInstances(detected, { fetchImpl = globalThis.fetch } = {}) {
  const connection = new OVConnection(sourceConfig(detected), { fetch: fetchImpl });
  const entries = await listDirectory((route) => connection.json(route), 'viking://~/resources/superagent').catch(() => null);
  return (entries ?? []).filter(({ isDir }) => isDir).map(({ uri }) => String(uri).replace(/\/+$/, '').split('/').pop());
}

// Who of `taken` already logs in as this identity on that server, if anyone.
function holderOf(taken, { url, apiKey, user }) {
  return taken.find((other) => address(other.url) === address(url)
    && (Boolean(apiKey && other.apiKey === apiKey) || Boolean(user && other.user === user))) ?? null;
}

// Who the instance is in OV. Where requests name the user, each instance gets
// its own (instanceOvConfig). Under an API key the instance is whoever the key
// logs in as: the key the owner gave also opens that memory for them in
// OpenViking itself, which the key of a user made here would not. Two cases
// make a user of the instance's own: a Root key, which reads and writes no
// memory itself, and an administrator's key when the owner, changing an
// instance, asks for one; neither key is kept then.
async function chooseIdentity({ prompter, instanceId, changing }, { result, config }) {
  if (requestNamesUser(result.authMode, config)) return { mode: 'instance' };
  if (ovMissing(result) === 'user') {
    prompter.info(t('这是 Root Key，读写不了记忆，会用它给助手新建一个用户。新用户的 Key 存在这台机器上，设置完会告诉你在哪',
      'This is a Root key, which reads and writes no memory: it is used to create a user for the assistant. That user’s key is kept on this machine; setup says where at the end'));
    return { mode: 'register' };
  }
  if (!changing || !canRegisterUser(result, config)) return { mode: 'key' };
  return { mode: await prompter.select(t('用谁的身份', 'Which identity to use'), [
    { label: t(`直接用 ${result.user}`, `${result.user}, the key’s own user`),
      hint: t('你用这个 Key 也能看到它的记忆', 'you see its memory with the same key'), value: 'key' },
    { label: t('给这个实例新建用户', 'A new user for this instance'),
      hint: t(`${instanceUserName(result.user, instanceId)}，记忆和你的分开`, `${instanceUserName(result.user, instanceId)}, its memory apart from yours`), value: 'register' },
  ]) };
}

const askKey = (prompter) => prompter.secret('API Key', {
  tail: KEY_TAIL,
  validate: (value) => (/^[\x21-\x7e]+$/.test(value) ? null
    : t('这不像一个 API Key，重新复制一次', 'That does not look like an API key; copy it again')),
});

// Trusted mode takes the identity from the request, so someone has to say it.
async function askIdentity(prompter, config) {
  prompter.info(t('这个服务按 Account 和 User 区分身份（Trusted 模式）', 'This server tells people apart by Account and User (Trusted mode)'));
  const validate = (value) => (/^[A-Za-z0-9_.@-]+$/.test(value) ? null
    : t('只能用字母、数字和 _ . @ -', 'Use letters, digits and _ . @ - only'));
  const account = await prompter.text('Account', { initial: config.account || 'default', validate });
  const user = await prompter.text('User', { initial: config.user || '', validate });
  return { account, user };
}

async function check({ prompter, detect, env, homeDir, fetchImpl }, config) {
  const spin = prompter.spin(t('正在连接', 'Connecting'));
  try {
    return await detect({ env, homeDir, fetchImpl, config });
  } finally { spin.stop(); }
}

function unanswered(place, { httpStatus, authMode }) {
  if (!httpStatus) return t(`连不上 ${place}，确认它在运行，并且这台机器能访问`, `Cannot reach ${place}: check that it is running and that this machine can get to it`);
  return httpStatus >= 500 || authMode
    ? t(`${place} 出错了（HTTP ${httpStatus}）`, `${place} failed (HTTP ${httpStatus})`)
    : t(`${place} 有响应，但不像是 OpenViking（HTTP ${httpStatus}）`, `${place} answers, but not like an OpenViking (HTTP ${httpStatus})`);
}

// Finds out what the server needs by asking it, and asks the owner for just
// that, one thing at a time, until it lets the instance in. Null when what is
// missing cannot be typed here: the server does not answer, or is not one.
// `config` comes back as it was given when nothing had to be asked.
async function connect(ctx, start, known = null) {
  const { prompter } = ctx;
  let config = start;
  let result = known;
  for (;;) {
    result ??= await check(ctx, config);
    const missing = ovMissing(result);
    const place = ovPlace(config.url);
    if (!missing || missing === 'user') return { config, result };
    if (missing === 'key') {
      if (config.api_key) {
        prompter.warn(t(`${place} 没有接受这个 API Key（HTTP ${result.httpStatus}），重新贴一次`,
          `${place} did not accept this API key (HTTP ${result.httpStatus}); paste it again`));
      }
      config = { ...config, api_key: await askKey(prompter) };
    } else if (missing === 'identity') {
      if (config.account && config.user) prompter.warn(result.reason);
      config = { ...config, ...await askIdentity(prompter, config) };
    } else {
      prompter.warn(unanswered(place, result));
      // A key typed a moment ago is not typed again for a network that failed.
      if (!config.api_key || !await prompter.confirm(t('再试一次', 'Try again'), true)) return null;
    }
    result = null;
  }
}

async function hostedServer(ctx, provider) {
  const { prompter } = ctx;
  const byteplus = provider === 'byteplus';
  const url = byteplus ? BYTEPLUS_OV_URL : HOSTED_OV_URL;
  const page = byteplus ? BYTEPLUS_OV_CONSOLE_URL : HOSTED_OV_CONSOLE_URL;
  prompter.info(t(`在「用户管理」复制 API Key\n    ${page}`, `Copy the API key under User management\n    ${page}`));
  return connect(ctx, { url, api_key: await askKey(prompter) });
}

// The path in what was typed for an address, when it is one: an OpenViking
// client config works in place of its server's address.
export function typedConfigPath(input, homeDir) {
  return /^(~|\.{0,2})[\\/]|^[A-Za-z]:[\\/]/.test(input) ? path.resolve(input.replace(/^~/, homeDir)) : null;
}

// The server a typed address means: of the ones it may stand for, the one that
// is an OpenViking, or else one that answers at all.
export async function findOpenViking(input, { detect = detectOpenViking, env = process.env, homeDir = os.homedir(), fetchImpl = globalThis.fetch } = {}) {
  const tried = await Promise.all(ovAddresses(input).map(async (url) => ({ url, result: await detect({ env, homeDir, fetchImpl, config: { url } }) })));
  const is = (...kinds) => tried.find(({ result }) => kinds.includes(ovMissing(result)));
  return is(null, 'key', 'identity') ?? is('other') ?? tried[0];
}

// A server by its address.
async function ownServer(ctx) {
  const { prompter, homeDir } = ctx;
  for (;;) {
    const input = await prompter.text(t('OpenViking 的地址', 'Address of the OpenViking'), {
      initial: ctx.typed,
      validate: (value) => (typedConfigPath(value, homeDir) || ovAddresses(value).length ? null
        : t('这不像一个地址，填域名或 IP 加端口', 'That does not look like an address; enter a host name, or an IP address and port')),
    });
    ctx.typed = input;
    const configPath = typedConfigPath(input, homeDir);
    if (configPath) {
      let config;
      try { config = readOVConfig(configPath); } catch {
        prompter.warn(t('读不了这个文件，确认路径和 JSON 格式', 'Cannot read that file; check its path and that it is JSON'));
        continue;
      }
      const found = await connect(ctx, config);
      if (found) return { ...found, configPath: found.config === config ? configPath : null };
      continue;
    }
    const spin = prompter.spin(t('正在连接', 'Connecting'));
    let server;
    try { server = await findOpenViking(input, ctx); } finally { spin.stop(); }
    const found = await connect(ctx, { url: server.url }, server.result);
    if (found) return found;
  }
}

// The connections this machine has already, one row for each server and user.
// One that cannot be used as it is stays offered, as a new key or a server
// started again makes it work, but only while no other connection works.
export function connectionRows(candidates, typed = null) {
  const rows = typed ? [{ ...typed, typed: true }] : [];
  const at = (row) => address(row.url || row.config?.url);
  for (const candidate of candidates) {
    if (!candidate.url && !candidate.config?.url) continue;
    const missing = ovMissing(candidate);
    // A server only guessed to be here is mentioned when it answers.
    if (candidate.local && missing && !candidate.authMode) continue;
    const here = rows.filter((row) => at(row) === at(candidate));
    if (here.some((row) => missing || (!row.missing && (!row.user || !candidate.user || row.user === candidate.user)))) continue;
    rows.push({ ...candidate, missing });
  }
  // A Root key is enough: it makes the assistant a user.
  const works = (row) => !row.missing || row.missing === 'user';
  return rows.some(works) ? rows.filter((row) => works(row) || row.current) : rows;
}

function rowLabel(row) {
  if (row.typed) return t('用刚才填的连接', 'The connection just entered');
  if (row.current) return t('保持现在的连接', 'Keep the current connection');
  return row.local ? t('本机的 OpenViking', 'The OpenViking on this machine') : t('沿用已有连接', 'The connection already set up here');
}

// Under Trusted mode the server does not say the account; the config does.
const accountOf = (result, config) => result.account ?? (result.authMode === 'trusted' ? config.account : null) ?? null;

function rowHint(row) {
  const place = ovPlace(row.url || row.config?.url);
  const user = row.user && !requestNamesUser(row.authMode, sourceConfig(row)) ? row.user : null;
  const account = row.missing ? null : accountOf(row, sourceConfig(row));
  const state = { key: row.local ? t('需要 API Key', 'needs an API key') : t('API Key 失效了，需要重新填', 'its API key no longer works; enter a new one'),
    identity: t('还差 Account 和 User', 'needs an Account and User'), server: t('现在连不上', 'not answering now'),
    other: t('现在用不了', 'not usable now') }[row.missing];
  return [place, account ? t(`账号 ${account}`, `account ${account}`) : null, user ? t(`用户 ${user}`, `user ${user}`) : null, state].filter(Boolean).join(' · ');
}

// Where the assistant's memory is kept: a connection this machine has, the
// hosted service, or a server by its address. What a server needs beyond that
// is found out from the server. Failures return to the menu; nothing is
// persisted here. `preferredConfigPath` is the connection of the instance
// being changed. `canGoBack` lets ← leave the menu; `leaveTo` names a last
// row that does too. `previous` is what the menu returned before, offered
// again when ← comes back to it. `taken` (takenIdentities) and `instanceId`
// decide who the instance is in OV (chooseIdentity).
export async function configureOpenViking({
  prompter, env = process.env, homeDir = env.HOME || os.homedir(), fetchImpl = globalThis.fetch,
  preferredConfigPath, detect = detectOpenViking, title = 'OpenViking', canGoBack = false, leaveTo = null, previous = null,
  taken = [], instanceId = null,
} = {}) {
  if (title) prompter.section(title);
  const ctx = { prompter, env, homeDir, fetchImpl, detect, instanceId, changing: Boolean(preferredConfigPath), typed: '' };
  let candidates = null;
  for (;;) {
    if (!candidates) {
      const spin = prompter.spin(t('查找已有连接', 'Finding existing connections'));
      try {
        candidates = await discoverOpenViking({ env, homeDir, fetchImpl, preferredConfigPath, detect });
      } finally { spin.stop(); }
    }
    const rows = connectionRows(candidates, previous && !previous.configPath ? previous : null);
    const before = rows.findIndex((row) => previous && (row.typed || (row.configPath && row.configPath === previous.configPath)));
    const ready = rows.findIndex((row) => !row.missing || row.missing === 'user');
    const mark = prompter.mark();
    const choice = await prompter.select(t('助手的记忆存在哪个 OpenViking', 'Which OpenViking keeps the assistant’s memory'), [
      ...rows.map((row) => ({ label: rowLabel(row), hint: rowHint(row), value: row })),
      { label: ovPlace(HOSTED_OV_URL), value: 'hosted' },
      { label: ovPlace(BYTEPLUS_OV_URL), value: 'byteplus' },
      { label: t('输入 OpenViking 地址', 'Enter an OpenViking address'), value: 'own' },
      ...(leaveTo ? [{ label: leaveTo, value: 'leave' }] : []),
    ], {
      back: canGoBack, label: 'OpenViking',
      initial: [before, ready].find((index) => index >= 0) ?? rows.length,
    });
    if (choice === 'leave') throw new GoBack();
    let chosen;
    try {
      if (choice === 'hosted' || choice === 'byteplus') chosen = await hostedServer(ctx, choice);
      else if (choice === 'own') chosen = await ownServer(ctx);
      else {
        const config = sourceConfig(choice);
        chosen = await connect(ctx, config);
        if (chosen?.config === config) chosen.configPath = choice.configPath;
      }
      if (!chosen) { candidates = null; continue; }
      const { config, result, configPath = null } = chosen;
      const identity = await chooseIdentity(ctx, { result, config });
      const account = accountOf(result, config);
      const user = identity.mode === 'key' ? result.user : null;
      const place = ovPlace(config.url);
      prompter.success([
        t(`已连接 ${place}`, `Connected to ${place}`),
        account ? t(`账号 ${account}`, `account ${account}`) : null,
        user ? t(`用户 ${user}`, `user ${user}`) : null,
      ].filter(Boolean).join(' · '));
      warnAboutLegacySoulExtraction(prompter, result.version);
      const holder = identity.mode === 'key'
        ? holderOf(taken.filter(({ instance }) => instance), { url: config.url, apiKey: config.api_key, user: result.user }) : null;
      if (holder) {
        prompter.info(t(`和 ${holder.instance} 用同一个 OpenViking 用户，它们共用一份记忆`,
          `${holder.instance} uses the same OpenViking user: they share one memory`));
      }
      return { ...result, usable: true, configPath, config: keyIdentity(structuredClone(config), result), identity, sharedWith: holder?.instance ?? null };
    } catch (error) {
      // ← inside a form is back at the menu, as it was before the form.
      if (!(error instanceof GoBack)) throw error;
      prompter.rewind(mark);
    }
  }
}

// The connection offered to the next new instance. A file new instances find
// anyway is not copied: the copy would go stale and still be found first. An
// administrator's key that created the instance's user is not kept anywhere.
export function saveOVConnection(detected, { env = process.env, homeDir = env.HOME || os.homedir() } = {}) {
  const target = savedOVConfigPath(homeDir);
  const found = [(env.OPENVIKING_CLI_CONFIG_FILE || '').trim(), target, path.join(homeDir, '.openviking', 'ovcli.conf')];
  if (detected.identity?.mode === 'register') return null;
  if (detected.configPath && found.includes(detected.configPath)) return null;
  const config = { ...sourceConfig(detected) };
  for (const field of PEER_FIELDS) delete config[field];
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally { fs.rmSync(temporary, { force: true }); }
  return target;
}

// The instance's soul in OpenViking, read and written with the instance's own
// identity (its ovConfig). A missing soul reads as empty; a release that
// refuses `replace` on a missing file (404) gets `create`. The write does not
// wait for indexing: the file is readable at once, while a file at the user
// root (viking://~/SOUL.md) makes OV summarize the whole root first, which
// takes longer than the request timeout.
export async function readOVSoul({ configPath, uri, fetchImpl = globalThis.fetch }) {
  if (isLocalSoul(uri)) {
    try {
      return fs.readFileSync(uri, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return '';
      throw error;
    }
  }
  const connection = new OVConnection(readOVConfig(configPath), { fetch: fetchImpl });
  try {
    const { result } = await connection.json(`/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=0&limit=-1&raw=true`);
    return String(result ?? '');
  } catch (error) {
    if (error?.httpStatus === 404) return '';
    throw error;
  }
}

export async function writeOVSoul({ configPath, uri, content, fetchImpl = globalThis.fetch }) {
  if (isLocalSoul(uri)) {
    fs.mkdirSync(path.dirname(uri), { recursive: true, mode: 0o700 });
    fs.writeFileSync(uri, content, { mode: 0o600 });
    return uri;
  }
  const connection = new OVConnection(readOVConfig(configPath), { fetch: fetchImpl });
  const write = (mode) => connection.json('/api/v1/content/write', { uri, content, mode, wait: false });
  try {
    await write('replace');
  } catch (error) {
    if (error?.httpStatus !== 404) throw error;
    await write('create');
  }
  return uri;
}

// A changed connection gets a new private file. Existing files are left intact
// until the caller saves the manifest; cancelling only removes pending files.
export async function prepareInstanceOpenViking({
  agent, detected, pending, env, homeDir, fetchImpl, detect = detectOpenViking, reserved = new Set(), registrations,
}) {
  if (agent.ovConfig && detected.configPath === agent.ovConfig && detected.identity?.mode !== 'register') return agent.ovConfig;
  const target = availableInstanceOvConfig(env, agent.id, reserved);
  const config = await instanceOvConfig({ detected, instanceId: agent.id, fetchImpl, registrations });
  writeInstanceOvConfig({ config, target, exclusive: true });
  pending.add(target);
  const checked = await detect({ env, homeDir, fetchImpl, configPath: target });
  if (!checked?.usable) throw new Error(t(`OpenViking（${agent.id}）不可用：${checked?.reason ?? '检查失败'}`,
    `OpenViking (${agent.id}) is unavailable: ${checked?.reason ?? 'check failed'}`));
  return target;
}
