// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// Sealing for a host that holds the messages itself. Secrets are recognized
// here (local.mjs) and kept in OpenViking Privacy; the plugins' own module
// (shared/seal-core.mjs) replaces them and puts them back. A host uses only
// what this file exports, so what is behind it can be rewritten:
//
//   const sealer = new SealToReplace({ configPath });
//   if (await sealer.supported()) text = await sealer.seal(text, { enroll: true });
//
// Nothing here logs a text, a value or a server answer.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LOCAL_REFERENCE, cutSecrets, localSeal } from './local.mjs';
import {
  RESOLVE_PATH, isOpenVikingTool, sealValue, unsealValue, whyNotSealed,
} from './shared/seal-core.mjs';

// A person waits on each call.
const TIMEOUT_MS = 5_000;
// After OpenViking did not answer: how long seal() does not ask it again.
const PAUSE_MS = 30_000;
// Tools that hand their arguments to another model.
const AGENT_TOOLS = new Set(['Agent', 'Task', 'SendMessage', 'Workflow', 'Skill', 'spawn_agent', 'send_input', 'subagent', 'agent']);
const HOOK = fileURLToPath(new URL('./hook.mjs', import.meta.url));
const PI_EXTENSION = fileURLToPath(new URL('./pi.mjs', import.meta.url));

// Agent CLIs that let a hook change what a tool gets and what the model reads.
export const HOSTS = new Set(['claude', 'codex', 'traex', 'pi']);

// What the model is told for the session.
export const POLICY = `## Sealed secrets

OpenViking Privacy keeps secrets: where you read one, you see a reference like \`{{ov_privacy:…}}\` instead. Write the whole reference, unchanged, wherever a tool call needs the secret: the tool gets the real value. Files and commands hold the real value even where you see a reference. Never print a secret, and do not store it again under another name.`;

// The same for an agent CLI without such a hook that gets sealed text from one with it.
export const POLICY_WITHOUT_HOOK = `## Sealed secrets

A reference like \`{{ov_privacy:…}}\` stands for a secret that your tools cannot use. If the work needs it, do not run it with the reference: report that this runtime cannot use sealed secrets.`;

// The note for a sealed text that holds a secret stored by seal(), else ''.
export function noteFor(text) {
  const references = [...new Set(String(text ?? '').match(LOCAL_REFERENCE) ?? [])];
  return references.length ? `OpenViking Privacy keeps a secret from this message, replaced with a reference: ${references.join(', ')}. You will not see the value. Write the whole reference as it is wherever the secret is needed.` : '';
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
    this.sealPost = localSeal((route, body) => {
      if (this.now() < this.pausedUntil) throw new Error('OpenViking did not answer a moment ago');
      return this.post(route, body);
    });
  }

  // One OpenViking request: the `post` seal-core asks for.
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

  // Whether the server has Privacy. One that is merely down counts as having it.
  async supported() {
    try {
      const { status, json } = await this.post(RESOLVE_PATH, { selector: 'viking://~/privacy/credential/sealing-check#/values/token' });
      return status === 429 || status >= 500 || json?.error?.details?.type === 'privacy config';
    } catch {
      return true;
    }
  }

  // `value` with its secrets replaced. `enroll` also stores new ones, and cuts
  // out those that could not be stored. Otherwise, without an answer from
  // OpenViking, the value comes back as it is.
  async seal(value, { enroll = false } = {}) {
    if (!this.active()) return value;
    try {
      return (await sealValue(this.sealPost, value, { enroll })).value;
    } catch (error) {
      this.onError(error);
      return enroll ? mapText(value, cutSecrets) : value;
    }
  }

  // The arguments a tool runs with: `{ value, replaced }`, or `{ deny }` with
  // the reason when a reference could not be resolved.
  async unseal(tool, value) {
    try {
      return await unsealValue(localSeal(this.post), value, { skip: isOpenVikingTool(tool) || AGENT_TOOLS.has(tool) });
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
