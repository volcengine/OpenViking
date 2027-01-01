// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// OpenViking's own sealing (shared/seal-core.mjs, generated from the plugins'
// library) for a host that holds the messages itself. OpenViking recognizes
// and stores the secrets; this package asks it, and plugs into agent CLIs:
//
//   const sealer = new SealToReplace({ configPath });
//   if (await sealer.supported()) text = await sealer.seal(text, { enroll: true });
//
// Nothing here logs a text, a value or a server answer.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SESSION_TEXT, isOpenVikingTool, sealNote, sealValue, unsealValue, whyNotSealed,
} from './shared/seal-core.mjs';

// A person waits on each call.
const TIMEOUT_MS = 5_000;
// After OpenViking did not answer: how long seal() does not wait for it.
const PAUSE_MS = 30_000;
// Tools that hand their arguments to another model.
const AGENT_TOOLS = new Set(['Agent', 'Task', 'SendMessage', 'Workflow', 'Skill', 'spawn_agent', 'send_input', 'subagent', 'agent']);
const AUTO_REFERENCE = /\{\{ov_privacy:[^\s:{}]+:viking:\/\/~\/privacy\/auto\/[^#\s/{}]+#\/values\/[^{}\s]+\}\}/g;
const HOOK = fileURLToPath(new URL('./hook.mjs', import.meta.url));
const PI_EXTENSION = fileURLToPath(new URL('./pi.mjs', import.meta.url));

// Agent CLIs that let a hook change what a tool gets and what the model reads.
export const HOSTS = new Set(['claude', 'codex', 'traex', 'pi']);

// What the model is told for the session.
export const POLICY = `## Sealed secrets\n\n${SESSION_TEXT}`;

// The note for a sealed text that holds a newly stored secret, else ''.
export function noteFor(text) {
  const references = [...new Set(String(text ?? '').match(AUTO_REFERENCE) ?? [])];
  return references.length ? sealNote(references) : '';
}

// Every string of a JSON-like value through `edit`.
function mapText(value, edit) {
  if (typeof value === 'string') return edit(value);
  if (Array.isArray(value)) return value.map((item) => mapText(item, edit));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapText(item, edit)]));
  return value;
}

export class SealToReplace {
  // `configPath`: an ovcli.conf. `onError(error)`: a seal or unseal that failed.
  // `active()`: whether to seal now.
  constructor({ configPath, active = () => true, onError = () => {}, fetch = globalThis.fetch, now = Date.now }) {
    Object.assign(this, { configPath, active, onError, fetch, now, pausedUntil: 0, tail: Promise.resolve() });
    this.post = this.post.bind(this);
  }

  // The `post` seal-core asks for.
  async post(route, body) {
    const config = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
    const headers = { 'Content-Type': 'application/json' };
    for (const [key, name] of [['api_key', 'X-API-Key'], ['account', 'X-OpenViking-Account'], ['user', 'X-OpenViking-User'], ['agent', 'X-OpenViking-Agent']]) {
      if (config[key]) headers[name] = config[key];
    }
    try {
      const response = await this.fetch(`${String(config.url).replace(/\/$/, '')}${route}`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error',
      });
      if (response.status >= 500) this.pausedUntil = this.now() + PAUSE_MS;
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* seal-core reports it as malformed */ }
      return { status: response.status, json };
    } catch (error) {
      this.pausedUntil = this.now() + PAUSE_MS;
      throw error;
    }
  }

  // Whether the server, or a gateway in front of it, has the seal route. One
  // that is merely down counts as having it.
  async supported() {
    try {
      await sealValue(this.post, 'sealing check');
      return true;
    } catch (error) {
      return !(error.status < 500 && error.status !== 429) && !/^malformed response/.test(error.message);
    }
  }

  // `value` with its secrets replaced. `enroll` also stores new ones. Without
  // an answer from OpenViking the value comes back as it is, each text through
  // `otherwise` when given.
  async seal(value, { enroll = false, otherwise = null } = {}) {
    if (!this.active()) return value;
    try {
      if (this.now() < this.pausedUntil) throw new Error('OpenViking did not answer a moment ago');
      return (await sealValue(this.post, value, { enroll })).value;
    } catch (error) {
      this.onError(error);
      return otherwise ? mapText(value, otherwise) : value;
    }
  }

  // The arguments a tool runs with: `{ value, replaced }`, or `{ deny }` with
  // the reason when a reference could not be resolved.
  async unseal(tool, value) {
    try {
      return await unsealValue(this.post, value, { skip: isOpenVikingTool(tool) || AGENT_TOOLS.has(tool) });
    } catch (error) {
      this.onError(error);
      return { deny: `OpenViking blocked this tool call: the secret values could not be put back in place of the references, because ${whyNotSealed(error)}. The tool did not run. Try again later.` };
    }
  }

  // A handler that gets each item sealed by `seal(item)`: items are sealed
  // side by side and handed on in the order they came.
  inOrder(seal, next) {
    return (item) => {
      const sealed = seal(item);
      const handed = this.tail.then(async () => next(await sealed));
      this.tail = handed.catch(() => {});
      return handed;
    };
  }
}

// The hook command of one agent CLI. Tools whose name contains `keep` get
// their references as they are and answer sealed: the host does that itself.
function hookCommand(configPath, { keep = '', codex = false } = {}) {
  return [process.execPath, HOOK, configPath, keep].map((part) => JSON.stringify(part)).join(' ') + (codex ? ' --codex' : '');
}

// Each of these is a no-op without a `configPath`.

// Claude Code settings `hooks` with sealing added.
export function claudeHooks(configPath, { keep, hooks = {} } = {}) {
  if (!configPath) return hooks;
  const group = { hooks: [{ type: 'command', command: hookCommand(configPath, { keep }), timeout: 30 }] };
  return { ...hooks, PreToolUse: [...(hooks.PreToolUse ?? []), group], PostToolUse: [...(hooks.PostToolUse ?? []), group] };
}

// The same as Codex / TraeX `-c` overrides. An override sets an event's whole
// list, so `args` that already set one get the hook added to theirs.
export function codexHooks(configPath, { keep, args = [] } = {}) {
  if (!configPath) return args;
  const group = `{hooks=[{type="command",command=${JSON.stringify(hookCommand(configPath, { keep, codex: true }))},timeout=30}]}`;
  const out = [...args];
  for (const event of ['PreToolUse', 'PostToolUse']) {
    const index = out.findIndex((arg) => arg.startsWith(`hooks.${event}=[`));
    if (index >= 0) out[index] = `${out[index].slice(0, -1)},${group}]`;
    else out.push('-c', `hooks.${event}=[${group}]`);
  }
  return out;
}

// Pi: the extension to load, and the environment it reads.
export function piExtension(configPath, { keep = '' } = {}) {
  if (!configPath) return { args: [], env: {} };
  return { args: ['--extension', PI_EXTENSION], env: { SEAL_TO_REPLACE_CONFIG: configPath, SEAL_TO_REPLACE_KEEP: keep } };
}
