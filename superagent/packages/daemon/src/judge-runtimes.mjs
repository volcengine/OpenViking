// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { availableChatModels, loadPiModels } from './pi-models.mjs';
import { getRuntimeDefinition, modelIdPattern } from './runtime-catalog.mjs';
import { CHAT_SYSTEM, parseJudgeVerdict } from './listen-judge.mjs';

export const judgeRuntimes = Object.freeze(['pi']);
const cached = new WeakMap();

// The manifest requires a leading alphanumeric even when a runtime permits
// arbitrary model slugs. Never offer an entry that cannot be saved.
export function judgeModelId(runtime, id) {
  return typeof id === 'string' && /^[A-Za-z0-9]/.test(id) && modelIdPattern(runtime).test(id);
}

const CACHE_MS = 60_000;

async function piVersion(target) {
  const dir = getAgentDir();
  const files = await Promise.all(['auth.json', 'models.json', 'models-store.json', 'settings.json'].map(async name => {
    try {
      const filename = path.join(dir, name);
      const file = await stat(filename, { bigint: true });
      // Pi initializes both missing stores with {} during discovery. This
      // carries no credentials or models and must not invalidate a cold start.
      if (file.size === 2n && (name === 'auth.json' || name === 'models-store.json')
        && await readFile(filename, 'utf8') === '{}') return null;
      return [file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }));
  return JSON.stringify([dir, target.model, target.effort, ...files]);
}

// One lazy model registry per active judge. Share cold starts, never prompts,
// completions, sessions or credentials between instances. A settings save
// creates a new judge. File changes invalidate the registry even within its TTL.
export function createPiJudge(load = loadPiModels) {
  let cached;
  return async (config, target, material, { signal, assertCurrent }) => {
    const version = await piVersion(target);
    signal.throwIfAborted();
    if (cached?.version !== version || cached.expires <= Date.now()) {
      cached = { version, expires: Date.now() + CACHE_MS, pending: load() };
    }
    const entry = cached;
    const invalidate = () => { if (cached === entry) cached = null; };
    signal.addEventListener('abort', invalidate, { once: true });
    try {
      return await askPi(config, target, material, {
        load: () => entry.pending, signal,
        async beforeSend() {
          if (version !== await piVersion(target)) throw new Error('Pi configuration changed');
          assertCurrent();
        },
      });
    } catch (error) {
      invalidate();
      throw error;
    } finally {
      signal.removeEventListener('abort', invalidate);
    }
  };
}

export async function askPi(_config, target, material, {
  load = loadPiModels, signal = AbortSignal.timeout(10_000), beforeSend,
} = {}) {
  const { models } = await load();
  signal.throwIfAborted();
  // Check current availability on every call. An explicit model needs no default sorting.
  const available = await availableChatModels(models, '');
  const item = available.find(m => m.provider + '/' + m.id === target.model);
  if (!item) throw new Error('Pi model unavailable');
  await beforeSend?.();
  signal.throwIfAborted();
  // Only the model API. No agent session, workspace, extensions or tools.
  const response = await models.completeSimple(item, {
    systemPrompt: CHAT_SYSTEM, messages: [{ role: 'user', content: material, timestamp: Date.now() }], tools: [],
  }, {
    signal, maxRetries: 0,
    ...(target.effort && target.effort !== 'off' ? { reasoning: target.effort } : {}),
  });
  if (response.stopReason !== 'stop' || response.content.some(x => x.type === 'toolCall')) throw new Error('Pi decision failed');
  signal.throwIfAborted();
  const parts = response.content.filter(x => x.type === 'text');
  if (parts.some(x => typeof x.text !== 'string')) throw new Error('Pi decision failed');
  return parseJudgeVerdict(parts.map(x => x.text).join(''));
}

export function cachedChoices(host, runtime) {
  return cached.get(host)?.get(runtime)?.models ?? [];
}

// Fetch only when the owner opens this runtime's picker. The browser cannot
// pass arbitrary CLI arguments, executable paths, endpoints or credentials.
export async function runtimeCatalog(host, runtime, {
  loadPi = loadPiModels,
} = {}) {
  if (!judgeRuntimes.includes(runtime)) return { status: 400, body: { error: 'invalid_runtime' } };
  if (!cached.has(host)) cached.set(host, new Map());
  const cache = cached.get(host);
  const old = cache.get(runtime);
  if (old?.pending) return old.pending;
  if (old?.expires > Date.now()) return { status: 200, body: { runtime, models: old.models } };
  const pending = (async () => {
    try {
      const entries = (await availableChatModels((await loadPi()).models)).map(item => ({
          id: item.provider + '/' + item.id, efforts: item.reasoning ? getRuntimeDefinition('pi').efforts : ['off'],
        }));
      const models = entries.filter(m => judgeModelId(runtime, m.id))
        .map(m => ({ id: m.id, efforts: [...(m.efforts || [])], defaultEffort: m.defaultEffort || '' }));
      cache.set(runtime, { models, expires: Date.now() + (models.length ? 60_000 : 5000) });
      return { status: 200, body: { runtime, models } };
    } catch {
      cache.delete(runtime);
      return { status: 400, body: { error: 'judge_catalog_unavailable' } };
    }
  })();
  cache.set(runtime, { pending, models: old?.models ?? [] });
  return pending;
}
