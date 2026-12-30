// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { replaceFile, serializeFileEdit } from './file-replace.mjs';
import { updateJudgeManifest } from './deployment-manifest.mjs';
import { createJudge } from './listen-judge.mjs';
import { activeJudge, judgeChoices, validateChoice } from './runtime-judge.mjs';
import { parseListenConfig } from './listen-config.mjs';
import { InstanceLock } from './lock.mjs';

const { parseRuntimeJudge, LISTEN_JUDGE_APIS, listenJudgeUrlProblem, resolveSecretsFilePath, loadSecretsFile } =
  createRequire(import.meta.url)('../../../deployment-config.cjs');
const dedicated = 'LISTEN_JUDGE_API_KEY';
const providers = Object.entries(LISTEN_JUDGE_APIS).map(([api, { baseUrl, path }]) => ({ api, baseUrl, path }));
const requireValue = (ok, code = 'invalid_judge') => {
  if (!ok) throw new Error(code);
};

function endpoint(value, api) {
  requireValue(typeof value === 'string' && value.length <= 2048, 'judge_url');
  const address = value.trim().replace(/\/+$/, '');
  const url = URL.parse(address);
  requireValue(url && !url.username && !url.password && !url.search && !url.hash
    && !listenJudgeUrlProblem(address, api) && !/[\s\\?#]/.test(address)
    && (url.protocol === 'https:' || (url.protocol === 'http:'
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))), 'judge_url');
  return address;
}

function readSecretFile(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  requireValue(info.isFile() && info.size <= 1024 * 1024, 'judge_secret');
  return fs.readFileSync(file, 'utf8');
}

async function replaceSecretFile(file, before, after) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    if (after !== null) fs.writeFileSync(temp, after, { mode: 0o600, flag: 'wx' });
    requireValue(readSecretFile(file) === before, 'judge_changed');
    if (after === null) fs.unlinkSync(file);
    else await replaceFile(temp, file, {
      conflict: 'judge_changed',
      verify: () => requireValue(readSecretFile(file) === before, 'judge_changed'),
    });
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Never expose the key or accept arbitrary environment names from the browser.
// Only the judge-specific entry is writable. Protect keys used by other instances.
async function storeKey(file, apiKey) {
  const before = readSecretFile(file);
  const raw = before ?? '';
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const entries = raw.split(/\r?\n/);
  let replaced = false;
  const next = entries.map(line => {
    if (!/^\s*LISTEN_JUDGE_API_KEY\s*=/.test(line)) return line;
    replaced = true;
    return dedicated + '=' + apiKey;
  });
  if (!replaced) {
    if (next.at(-1) === '') next.pop();
    next.push(dedicated + '=' + apiKey, '');
  }
  const after = next.join(eol);
  if (before === after) return () => {};
  await replaceSecretFile(file, before, after);
  return () => replaceSecretFile(file, after, before);
}

function signature(agent) {
  return JSON.stringify([agent?.listenJudge ?? null, agent?.listenJudgeRuntime ?? null]);
}

function prepare(input, previous, old, host) {
  if (input?.source !== undefined) {
    const config = parseRuntimeJudge(input);
    validateChoice(host, config);
    return { entry: config, config };
  }
  if (input === null) return { entry: null, config: null };
  requireValue(input && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).every(key => ['api', 'baseUrl', 'model', 'threshold', 'apiKey'].includes(key)));
  const { api, model, threshold } = input;
  requireValue(typeof api === 'string' && Object.hasOwn(LISTEN_JUDGE_APIS, api)
    && typeof model === 'string' && model.trim() && model.length <= 128 && !/[\0\r\n]/.test(model));
  const baseUrl = endpoint(input.baseUrl, api);
  const same = previous?.api === api && previous.baseUrl === baseUrl;
  const freshKey = input.apiKey !== undefined;
  if (freshKey) requireValue(typeof input.apiKey === 'string' && /^[\x21-\x7e]{1,4096}$/.test(input.apiKey), 'judge_key');
  else requireValue(same && old && previous.apiKey, 'judge_key');
  const apiKey = freshKey ? input.apiKey : previous.apiKey;
  const entry = { api, model: model.trim(), baseUrl, apiKeyEnv: freshKey ? dedicated : old.apiKeyEnv };
  if (api === 'chat') {
    requireValue(threshold == null);
    if (same && old.body) entry.body = old.body;
    else if (baseUrl !== LISTEN_JUDGE_APIS.chat.baseUrl) entry.body = {};
  } else {
    requireValue(typeof threshold === 'number' && threshold > 0 && threshold <= 1);
    entry.threshold = threshold;
  }
  const config = Object.freeze({ api, model: entry.model, baseUrl, apiKey, threshold: entry.threshold ?? 0.5,
    ...(api === 'chat' ? { body: entry.body ?? LISTEN_JUDGE_APIS.chat.body } : {}) });
  return { entry, config, freshKey };
}

export class JudgeSettings {
  constructor(host, { env = process.env, makeJudge = createJudge } = {}) {
    this.host = host;
    this.makeJudge = makeJudge;
    this.file = resolveSecretsFilePath(env);
    // An explicit environment value takes priority over the file at next startup.
    this.externalKey = Object.hasOwn(env, dedicated) && env[dedicated] !== loadSecretsFile(env)[dedicated];
    this.revision = randomUUID();
    this.signature = null;
    const { manifestPath, instanceId } = host.config;
    if (manifestPath && fs.existsSync(manifestPath)) {
      const agents = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).agents;
      this.signature = signature(agents.find(agent => agent.id === instanceId));
    }
  }

  view() {
    const active = this.host.config.listenJudge;
    const editor = { revision: this.revision, providers, current: null, ...judgeChoices(this.host) };
    if (active?.source) {
      editor.current = { ...active };
      return editor;
    }
    if (active) {
      const { api, baseUrl, model, threshold } = active;
      let safeUrl;
      try { safeUrl = endpoint(baseUrl, api); } catch { safeUrl = ''; }
      editor.current = { api, model, baseUrl: safeUrl, ...(api === 'chat' ? {} : { threshold }) };
    }
    return editor;
  }

  async save(body, controller) {
    const { config, listenFile } = this.host;
    requireValue(listenFile && config.manifestPath, 'judge_unavailable');
    return serializeFileEdit(listenFile.path, () => serializeFileEdit(config.manifestPath,
      () => this.saveLocked(body, controller)));
  }

  async saveLocked(body, controller) {
    const { config, listenFile, harness } = this.host;
    const listen = harness?.listen;
    requireValue(listen && listenFile && config.manifestPath && this.file, 'judge_unavailable');
    requireValue(body.judgeRevision === this.revision, 'judge_changed');
    requireValue(!listen.judging?.size, 'judge_busy');
    const lock = new InstanceLock(listenFile.path + '.lock');
    lock.acquire();
    try {
      try { controller.assertFresh(body.expected); }
      catch { throw new Error('judge_changed'); }
      if (body.judge === null) {
        const raw = fs.existsSync(listenFile.path) ? fs.readFileSync(listenFile.path, 'utf8') : '{}';
        const levels = parseListenConfig(raw, { judge: true });
        requireValue(controller.state?.level !== 'smart' && levels.default !== 'smart'
          && ![...levels.chats.values()].some(chat => chat.level === 'smart'), 'judge_in_use');
      }
      let next, active;
      await updateJudgeManifest(config.manifestPath, async (manifest, deployment) => {
        const agent = manifest.agents.find(item => item.id === config.instanceId);
        const old = deployment.agents.find(item => item.id === config.instanceId)?.listenJudge;
        requireValue(agent && signature(agent) === this.signature, 'judge_changed');
        requireValue(Boolean(old) === Boolean(config.listenJudge), 'judge_changed');
        next = prepare(body.judge, config.listenJudge, old, this.host);
        const v = next.config;
        active = activeJudge(this.host, v, { makeJudge: this.makeJudge });
        if (next.freshKey) {
          requireValue(!deployment.agents.some(item => item.id !== config.instanceId
            && item.listenJudge?.apiKeyEnv === dedicated), 'judge_shared_key');
          requireValue(!this.externalKey && !Object.hasOwn(manifest.env, dedicated), 'judge_shared_key');
        }
        if (next.entry?.source) {
          delete agent.listenJudge;
          agent.listenJudgeRuntime = next.entry;
        } else {
          delete agent.listenJudgeRuntime;
          if (next.entry) agent.listenJudge = next.entry;
          else delete agent.listenJudge;
        }
        next.signature = signature(agent);
        if (next.freshKey) return storeKey(this.file, v.apiKey);
      });
      this.signature = next.signature;
      this.revision = randomUUID();
      config.listenJudge = next.config;
      listen.judge = active;
      listen.lastError = listen.failingSince = null;
      listenFile.judge = controller.judge = Boolean(active);
      listenFile.stamp = null;
      return this.view();
    } finally {
      lock.release();
    }
  }
}
