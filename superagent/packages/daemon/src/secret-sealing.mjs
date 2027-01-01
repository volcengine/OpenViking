// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Sealing (agents[].sealSecrets): a secret someone sends is stored in the
// agent's own OpenViking Privacy, and everything after the Connector (the
// ledger, the model, the OpenViking session) holds its `{{ov_privacy:…}}`
// reference. The rules are the plugins' own (seal-core.mjs, linked from
// examples/agent-hook-plugin/lib); this file says where the daemon
// applies them:
//
// - an event, before the harness stores it (harness.mjs), new secrets enrolled;
// - what a Core tool returns to the model (actions/api.mjs);
// - a runtime's own tools, through seal-hook.mjs or pi-mcp-extension.mjs:
//   values go into the arguments, references into the result.
//
// The arguments of Core tools keep their references: a message, a timer or a
// task brief would carry the value to a chat, the ledger or another model.
//
// `sealSecrets` is 'auto' unless the instance says otherwise: on where the
// server has the seal route and the router's runtime can take values back into
// its tools. While OpenViking cannot answer, 'auto' keeps the agent working:
// keys known by their format are cut out here, and the rest passes. With
// `true`, nothing passes unsealed.
//
// Nothing here logs a text, a value or a server answer.

import { OVConnection, readOVConfig } from './ov-connection.mjs';
import { redactKeys } from './logger.mjs';
import {
  SESSION_TEXT, isOpenVikingTool, sealNote, sealValue, unsealValue, whyNotSealed, withheld,
} from '@openviking/agent-hook-lib/seal-core.mjs';

// A person waits on each call.
const SEAL_TIMEOUT_MS = 10_000;
const AUTO_TIMEOUT_MS = 5_000;
// 'auto' after a failure: how long the next calls do not wait for OpenViking.
const AUTO_PAUSE_MS = 30_000;
// Runtimes whose own tools get the value of a reference (seal-hook.mjs,
// pi-mcp-extension.mjs). On another one a pasted key would stop working.
const UNSEALING_RUNTIMES = new Set(['claude', 'codex', 'traex', 'pi']);
// Tools that hand their arguments to another model, in the runtimes with hooks.
const AGENT_TOOLS = new Set(['Agent', 'Task', 'SendMessage', 'Workflow', 'Skill', 'spawn_agent', 'send_input', 'subagent', 'agent']);
// An automatically stored secret, as opposed to one saved under a name.
const AUTO_REFERENCE = /\{\{ov_privacy:[^\s:{}]+:viking:\/\/~\/privacy\/auto\/[^#\s/{}]+#\/values\/[^{}\s]+\}\}/g;

export function isCoreTool(name) {
  return /personal[_-]agent/.test(String(name ?? ''));
}

export function sealsFor(config, runtime) {
  return config?.sealSecrets === true || (config?.sealSecrets === 'auto' && UNSEALING_RUNTIMES.has(runtime));
}

export function sealingPolicy(config, runtime) {
  return sealsFor(config, runtime) ? `## Sealed secrets\n\n${SESSION_TEXT}` : '';
}

// The plugins' note for a line that brought a new secret, else ''.
export function sealedLineNote(content) {
  const references = [...new Set(String(content ?? '').match(AUTO_REFERENCE) ?? [])];
  return references.length ? sealNote(references) : '';
}

const KEY_REMOVED = '[OpenViking could not store a secret in this message, so it was removed. Ask the sender to send it again later.]';

function withheldMessage(error) {
  return `[OpenViking withheld this message: ${whyNotSealed(error)}. Its text is not shown so that no secret reaches the model. `
    + 'Tell the sender it could not be read, and ask them to send it again later.]';
}

// A value with the keys in it cut out, for 'auto' without OpenViking.
function withoutKeys(value) {
  if (typeof value === 'string') return redactKeys(value);
  if (Array.isArray(value)) return value.map(withoutKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutKeys(item)]));
  return value;
}

export class SecretSealer {
  // `auto`: the lenient mode above. `active()`: whether the router's current
  // runtime is sealed for; it can change with /runtime.
  constructor({ configPath, logger = null, auto = false, active = () => true, now = Date.now,
    connect = () => new OVConnection(readOVConfig(configPath), { timeoutMs: auto ? AUTO_TIMEOUT_MS : SEAL_TIMEOUT_MS }) }) {
    Object.assign(this, { auto, active, now, pausedUntil: 0 });
    this.connect = connect;
    this.logger = logger;
    this.post = this.post.bind(this);
  }

  // The core's `post`: an answer with its status, or a rejection when none came.
  async post(route, body) {
    try {
      const json = await this.connect().json(route, body);
      return { status: 200, json };
    } catch (error) {
      if (!error?.httpStatus) {
        throw error?.timedOut ? Object.assign(new Error('timed out'), { name: 'TimeoutError' }) : error;
      }
      return { status: error.httpStatus, json: { status: 'error', error: { message: error.message } } };
    }
  }

  // sealValue, without a wait for an OpenViking that just failed ('auto').
  async sealed(value, options) {
    if (this.auto && this.now() < this.pausedUntil) throw new Error('OpenViking did not answer a moment ago');
    try {
      return await sealValue(this.post, value, options);
    } catch (error) {
      if (this.auto) this.pausedUntil = this.now() + AUTO_PAUSE_MS;
      throw error;
    }
  }

  // Whether to seal at all, asked once at start. `true` refuses a start that would withhold every message: a server, or a gateway
  // in front of it, without the seal route. An OpenViking that is merely down
  // does not stop the daemon.
  async supported() {
    try {
      await sealValue(this.post, 'sealing check');
    } catch (error) {
      // An answer that is not the route's: absent, refused, or something else's.
      if (this.auto && (error?.status < 500 || /^malformed response/.test(error?.message))) {
        this.logger?.info('sealing_off', { status: error.status ?? null });
        return false;
      }
      if (error?.status === 404) throw new Error(`sealSecrets is on, but ${whyNotSealed(error)}. It needs OpenViking 0.5.7 or newer, reachable at /api/v1/privacy-configs/seal; or turn sealSecrets off.`);
      this.logger?.warn('sealing_check_failed', { status: error?.status ?? null });
    }
    return true;
  }

  // A Connector EVENT with its secrets replaced; rejects when that fails.
  async seal(envelope) {
    if (!this.active()) return envelope;
    const { title, text } = envelope.content ?? {};
    const data = envelope.data ?? {};
    const { form, input } = data.interaction ?? {};
    // What a person typed: new secrets are enrolled. Identifiers and button
    // values in `data` only have registered ones replaced.
    const typed = await this.sealed({ title, text, form, input }, { enroll: true });
    const interaction = data.interaction && { ...data.interaction, form: typed.value.form, input: typed.value.input };
    const facts = await this.sealed(interaction ? { ...data, interaction } : data);
    if (typed.sealed || facts.sealed) {
      this.logger?.info('event_sealed', { stored: typed.temporary.length, sealed: typed.sealed + facts.sealed });
    }
    return {
      ...envelope,
      content: { ...envelope.content, title: typed.value.title, text: typed.value.text },
      data: facts.value,
    };
  }

  // The same for an edited version of a stored line, which is compared with it.
  // 'auto' lets an edit through without OpenViking when neither holds a secret.
  async sealEdit(envelope, stored) {
    try {
      return await this.seal(envelope);
    } catch (error) {
      const text = String(envelope.content?.text ?? '');
      if (this.auto && redactKeys(text) === text && !String(stored).includes('{{ov_privacy:')) return envelope;
      throw error;
    }
  }

  // The same for an event on its way in. Never rejects: one that cannot be
  // sealed comes back without its text, so the agent can say so.
  async sealEvent(envelope) {
    try {
      return await this.seal(envelope);
    } catch (error) {
      this.logger?.warn('event_seal_failed', { reason: error?.reason ?? 'seal_failed', status: error?.status ?? null });
      if (this.auto) {
        const { title, text, ...rest } = envelope.content ?? {};
        const typed = withoutKeys({ title, text, data: envelope.data ?? {} });
        const cut = JSON.stringify(typed) !== JSON.stringify({ title, text, data: envelope.data ?? {} });
        return { ...envelope, data: typed.data, content: { ...rest, title: typed.title,
          text: cut ? `${typed.text ?? ''}\n${KEY_REMOVED}` : typed.text } };
      }
      return {
        ...envelope,
        content: { text: withheldMessage(error) },
        // Flags and times the harness reads; no text.
        data: Object.fromEntries(Object.entries(envelope.data ?? {})
          .filter(([, value]) => ['boolean', 'number'].includes(typeof value))),
      };
    }
  }

  // What the model reads of a tool result. Never rejects.
  async sealResult(value) {
    if (!this.active()) return { value };
    try {
      return { value: (await this.sealed(value)).value };
    } catch (error) {
      this.logger?.warn('tool_result_seal_failed', { status: error?.status ?? null });
      if (this.auto) return { value: withoutKeys(value) };
      return { withheld: withheld(whyNotSealed(error)) };
    }
  }

  // The arguments a runtime's own tool runs with. Never rejects.
  async unsealInput(tool, value) {
    try {
      return await unsealValue(this.post, value, { skip: isCoreTool(tool) || isOpenVikingTool(tool) || AGENT_TOOLS.has(tool) });
    } catch (error) {
      this.logger?.warn('tool_input_unseal_failed', { status: error?.status ?? null });
      return { deny: `OpenViking blocked this tool call: the secret values could not be put back in place of the references, because ${whyNotSealed(error)}. The tool did not run. Try again later.` };
    }
  }
}
