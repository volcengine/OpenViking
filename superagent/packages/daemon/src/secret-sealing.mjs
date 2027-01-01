// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Sealing (agents[].sealSecrets): a secret someone sends is stored in the
// agent's own OpenViking Privacy, and everything after the Connector (the
// ledger, the model, the OpenViking session) holds its `{{ov_privacy:…}}`
// reference. The rules are the plugins' own (shared/seal-core.mjs, generated
// from examples/agent-hook-plugin/lib); this file says where the daemon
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
// When sealing cannot be done nothing passes unsealed. Nothing here logs a
// text, a value or a server answer.

import { OVConnection, readOVConfig } from './ov-connection.mjs';
import {
  SESSION_TEXT, isOpenVikingTool, sealNote, sealValue, unsealValue, whyNotSealed, withheld,
} from './shared/seal-core.mjs';

// A person waits on each call.
const SEAL_TIMEOUT_MS = 10_000;
// Tools that hand their arguments to another model, in the runtimes with hooks.
const AGENT_TOOLS = new Set(['Agent', 'Task', 'SendMessage', 'Workflow', 'Skill', 'spawn_agent', 'send_input', 'subagent', 'agent']);
// An automatically stored secret, as opposed to one saved under a name.
const AUTO_REFERENCE = /\{\{ov_privacy:[^\s:{}]+:viking:\/\/~\/privacy\/auto\/[^#\s/{}]+#\/values\/[^{}\s]+\}\}/g;

export function isCoreTool(name) {
  return /personal[_-]agent/.test(String(name ?? ''));
}

export function sealingPolicy(config) {
  return config?.sealSecrets ? `## Sealed secrets\n\n${SESSION_TEXT}` : '';
}

// The plugins' note for a line that brought a new secret, else ''.
export function sealedLineNote(content) {
  const references = [...new Set(String(content ?? '').match(AUTO_REFERENCE) ?? [])];
  return references.length ? sealNote(references) : '';
}

function withheldMessage(error) {
  return `[OpenViking withheld this message: ${whyNotSealed(error)}. Its text is not shown so that no secret reaches the model. `
    + 'Tell the sender it could not be read, and ask them to send it again later.]';
}

export class SecretSealer {
  constructor({ configPath, logger = null, connect = () => new OVConnection(readOVConfig(configPath), { timeoutMs: SEAL_TIMEOUT_MS }) }) {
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

  // Refuses a start that would withhold every message: a server, or a gateway
  // in front of it, without the seal route. An OpenViking that is merely down
  // does not stop the daemon.
  async assertSupported() {
    try {
      await sealValue(this.post, 'sealing check');
    } catch (error) {
      if (error?.status === 404) throw new Error(`sealSecrets is on, but ${whyNotSealed(error)}. It needs OpenViking 0.5.7 or newer, reachable at /api/v1/privacy-configs/seal; or turn sealSecrets off.`);
      this.logger?.warn('sealing_check_failed', { status: error?.status ?? null });
    }
  }

  // A Connector EVENT with its secrets replaced; rejects when that fails.
  async seal(envelope) {
    const { title, text } = envelope.content ?? {};
    const data = envelope.data ?? {};
    const { form, input } = data.interaction ?? {};
    // What a person typed: new secrets are enrolled. Identifiers and button
    // values in `data` only have registered ones replaced.
    const typed = await sealValue(this.post, { title, text, form, input }, { enroll: true });
    const interaction = data.interaction && { ...data.interaction, form: typed.value.form, input: typed.value.input };
    const facts = await sealValue(this.post, interaction ? { ...data, interaction } : data);
    if (typed.sealed || facts.sealed) {
      this.logger?.info('event_sealed', { stored: typed.temporary.length, sealed: typed.sealed + facts.sealed });
    }
    return {
      ...envelope,
      content: { ...envelope.content, title: typed.value.title, text: typed.value.text },
      data: facts.value,
    };
  }

  // The same for an event on its way in. Never rejects: one that cannot be
  // sealed comes back without its text, so the agent can say so.
  async sealEvent(envelope) {
    try {
      return await this.seal(envelope);
    } catch (error) {
      this.logger?.warn('event_seal_failed', { reason: error?.reason ?? 'seal_failed', status: error?.status ?? null });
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
    try {
      return { value: (await sealValue(this.post, value)).value };
    } catch (error) {
      this.logger?.warn('tool_result_seal_failed', { status: error?.status ?? null });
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
