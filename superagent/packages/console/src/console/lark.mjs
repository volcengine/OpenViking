// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The Lark bot as the platform shows it now: its name and avatar, and the
// group chats it has joined, read with the instance's own lark-cli profile and
// the bot identity (what the daemon's list_chats reads). Nothing here writes.
// Results are cached for a minute per instance so a page refresh does not
// spawn lark-cli again; errors never carry lark-cli's own output.

import { execFile } from 'node:child_process';
import { bundledLarkCli } from '../../../daemon/src/lark-cli-bin.mjs';

const TIMEOUT_MS = 8_000;
const MAX_BUFFER = 4 * 1024 * 1024;
const MAX_PAGES = 3;
const CACHE_MS = 60_000;
const AVATAR_CACHE_MS = 10 * 60_000;
const AVATAR_CACHE_MAX = 128;
const AVATAR_BYTES = 512 * 1024;
// Lark serves avatars from its own CDNs; the console fetches nothing else.
const AVATAR_HOST = /(^|\.)(feishucdn\.com|larksuitecdn\.com|feishu\.cn|larksuite\.com|larkoffice\.com|byteimg\.com)$/;

function oneLine(value, max = 120) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function defaultLarkRunner(env = process.env) {
  const bin = env.LARK_CLI_BIN || bundledLarkCli({ env });
  return (args) => new Promise((resolve) => {
    execFile(bin, args, { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, env, windowsHide: true }, (error, stdout) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        timedOut: Boolean(error?.killed),
        missing: error?.code === 'ENOENT',
        stdout: String(stdout ?? ''),
      });
    });
  });
}

class LarkReadError extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}

// lark-cli prints { ok, data } or { ok: false, error: { type, subtype, code } }
// on stdout, also when it exits non-zero.
function parse(result) {
  if (result.missing || result.timedOut) throw new LarkReadError('failed');
  let parsed = null;
  try { parsed = JSON.parse(result.stdout); } catch {}
  if (!parsed || typeof parsed !== 'object') throw new LarkReadError('failed');
  if (parsed.ok === false || result.code !== 0) {
    const error = parsed.error ?? {};
    const text = `${error.type ?? ''} ${error.subtype ?? ''} ${error.code ?? ''}`.toLowerCase();
    const forbidden = /authori[sz]ation|permission|forbidden|scope|99991672|99991663|99991679/.test(text);
    throw new LarkReadError(forbidden ? 'forbidden' : 'failed');
  }
  return parsed.data ?? parsed;
}

function httpsUrl(value) {
  try {
    const url = new URL(String(value ?? ''));
    return url.protocol === 'https:' && AVATAR_HOST.test(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

async function readBot(run, profile) {
  const data = parse(await run(['--profile', profile, 'api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--json']));
  const bot = data?.bot ?? data;
  return {
    name: oneLine(bot?.app_name, 100) || null,
    avatarUrl: httpsUrl(bot?.avatar_url),
  };
}

async function readChats(run, profile) {
  const chats = new Map();
  let pageToken = '';
  let hasMore = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = parse(await run(['--profile', profile, 'im', '+chat-list', '--as', 'bot', '--types', 'group',
      '--sort', 'active_time', '--page-size', '100', '--format', 'json', ...(pageToken ? ['--page-token', pageToken] : [])]));
    for (const chat of Array.isArray(data?.chats) ? data.chats : []) {
      const id = String(chat?.chat_id ?? '');
      if (!id || chats.has(id)) continue;
      chats.set(id, { id, name: oneLine(chat?.name) || null, avatarUrl: httpsUrl(chat?.avatar) });
    }
    hasMore = Boolean(data?.has_more);
    const next = typeof data?.page_token === 'string' ? data.page_token : '';
    if (!hasMore || !next || next === pageToken) break;
    pageToken = next;
  }
  return { items: [...chats.values()], hasMore };
}

async function settle(promise) {
  try {
    return { state: 'ok', value: await promise };
  } catch (error) {
    return { state: error instanceof LarkReadError ? error.kind : 'failed', value: null };
  }
}

export function createLarkReader({ runner = null, env = process.env, now = Date.now, avatarCacheMax = AVATAR_CACHE_MAX } = {}) {
  const run = runner ?? defaultLarkRunner(env);
  const cache = new Map(); // instance id -> { at, promise }
  const avatarCache = new Map(); // url -> { at, promise }

  async function fetchAvatar(url, fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' });
      if (response.url && !httpsUrl(response.url)) return null;
      const type = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      if (!response.ok || !/^image\/(png|jpeg|gif|webp)$/.test(type)) return null;
      const body = Buffer.from(await response.arrayBuffer());
      return body.length <= AVATAR_BYTES ? { type, body } : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function load(agent) {
    const [bot, chats] = await Promise.all([settle(readBot(run, agent.profile)), settle(readChats(run, agent.profile))]);
    return {
      at: now(),
      bot: bot.state === 'ok' ? bot.value : null,
      botState: bot.state,
      chats: chats.state === 'ok' ? chats.value : { items: [], hasMore: false },
      chatsState: chats.state,
    };
  }

  async function raw(agent) {
    if (!agent.connectors.includes('lark') || !agent.profile) return null;
    const cached = cache.get(agent.id);
    if (cached && now() - cached.at < CACHE_MS) return cached.promise;
    const entry = { at: now(), promise: load(agent) };
    cache.set(agent.id, entry);
    // A failed read is not kept: the next refresh tries again.
    entry.promise.then((result) => {
      if (result.botState !== 'ok' && result.chatsState !== 'ok' && cache.get(agent.id) === entry) cache.delete(agent.id);
    });
    return entry.promise;
  }

  return {
    // What the channels page shows: no URLs, only whether an avatar exists.
    async read(agent) {
      const result = await raw(agent);
      if (!result) return { state: 'unknown', bot: null, chats: { state: 'unknown', items: [], hasMore: false } };
      return {
        state: 'ok',
        checkedAt: result.at,
        bot: result.bot ? { name: result.bot.name, avatar: Boolean(result.bot.avatarUrl) } : null,
        botState: result.botState,
        chats: {
          state: result.chatsState,
          hasMore: result.chats.hasMore,
          items: result.chats.items.map((chat) => ({ id: chat.id, name: chat.name, avatar: Boolean(chat.avatarUrl) })),
        },
      };
    },
    // An avatar the last read found, fetched by the server so the page keeps
    // its img-src 'self' policy. Only URLs Lark returned are ever fetched.
    async avatar(agent, chatId, fetchImpl = globalThis.fetch) {
      const result = await raw(agent);
      if (!result) return null;
      const url = chatId ? result.chats.items.find((chat) => chat.id === chatId)?.avatarUrl : result.bot?.avatarUrl;
      if (!url) return null;
      const cached = avatarCache.get(url);
      if (cached && now() - cached.at < AVATAR_CACHE_MS) {
        // Refresh insertion order for LRU eviction.
        avatarCache.delete(url);
        avatarCache.set(url, cached);
        return cached.promise;
      }
      const entry = { at: now(), promise: fetchAvatar(url, fetchImpl) };
      // Delete before setting so an expired key moves to the MRU tail in Map order.
      avatarCache.delete(url);
      avatarCache.set(url, entry);
      if (avatarCache.size > avatarCacheMax) {
        const oldestKey = avatarCache.keys().next().value;
        if (oldestKey !== undefined) avatarCache.delete(oldestKey);
      }
      entry.promise.then((image) => {
        if (!image && avatarCache.get(url) === entry) avatarCache.delete(url);
      });
      return entry.promise;
    },
  };
}
