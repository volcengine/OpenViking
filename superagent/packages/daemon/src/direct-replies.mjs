// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { allowsDirectDelegation } from './lark-delegation.mjs';
import { resolveRouterModel } from './runtime-catalog.mjs';
import { availableChatModels, loadPiModels } from './pi-models.mjs';
import { codexText } from './direct-codex.mjs';

const UNAVAILABLE = '当前私聊仅支持简短问答，暂时无法安全生成回复。需要执行任务时，请联系实例所有者。';
const INSTRUCTIONS = 'Answer a simple question or chat briefly in the user’s language using only the supplied text. '
  + 'If the request needs action, files, research, scheduling or extended work, briefly explain that this chat cannot do it. '
  + 'You cannot take actions, make commitments or hand work off. Return plain text.';

export async function directText(config, snapshot, text, signal, load = loadPiModels) {
  const { model, resolvedModel } = resolveRouterModel(snapshot);
  const id = model === 'codex:' ? resolvedModel : model || resolvedModel;
  if (!text || text.length > 4096) return null;
  if (snapshot.runtime === 'codex') return codexText(config, id, INSTRUCTIONS, text, signal);
  // Never forward a private message to a different provider or a general agent CLI.
  if (snapshot.runtime !== 'pi' || !id) return null;
  const { models } = await load();
  const selected = (await availableChatModels(models, '')).find(m => m.provider + '/' + m.id === id);
  signal.throwIfAborted();
  if (!selected) return null;
  const response = await models.completeSimple(selected, {
    systemPrompt: INSTRUCTIONS, messages: [{ role: 'user', content: text, timestamp: Date.now() }], tools: [],
  }, { signal, maxRetries: 0, maxTokens: 512 });
  if (response.stopReason !== 'stop' || response.content.some(x => !['text', 'thinking'].includes(x.type))) return null;
  return response.content.filter(x => x.type === 'text').map(x => x.text).join('');
}

// The restricted input never shares a transcript, steer, tool authority or queue
// with the router. The only output capability is one reply to the original event.
export class DirectReplies {
  active = new Map();

  constructor(host, answer = directText, timeoutMs = 15_000) {
    this.host = host;
    this.answer = answer;
    this.timeoutMs = timeoutMs;
  }

  restricted(event) {
    return event?.source === 'lark' && event.chatType === 'p2p'
      && this.host.config.scheduler === 'workers'
      && !allowsDirectDelegation(this.host.store, this.host.connectors, event);
  }

  // Old inbox rows and dropped steers can outlive both a switch and an
  // account change. The stored event, not a prompt tag, identifies the sender.
  take(item) {
    if (item.scope?.kind && item.scope.kind !== 'lark') return false;
    if (item.chatType && item.chatType !== 'p2p') return false;
    const seq = item.seq ?? item.directAccess?.seq;
    if (!Number.isSafeInteger(seq)) return Boolean(item.directAccess?.delegationDenied);
    const row = this.host.store.inboundBySeq(seq);
    if (!row) return Boolean(item.directAccess || item.scope?.kind === 'lark');
    if (!this.restricted(row)) return false;
    this.handle(row);
    return true;
  }

  handle(row) {
    const { store, logger } = this.host;
    if (this.stopped || this.host.shuttingDown || this.active.has(row.seq) || store.decisionOutcome(row.seq)) return;
    store.isolateDirectInput(row.seq);
    if (!row.replyRoute || row.senderType !== 'user' || !row.senderId
      || !['message.created', 'message.edited'].includes(row.kind)) {
      store.recordDecision({ row, outcome: 'silent' });
      return;
    }
    // Keep one extra slot for a short busy response. A stuck connector
    // must not turn the overload path into an unbounded send queue.
    if (this.active.size >= 3) {
      store.recordDecision({ row, outcome: 'silent' });
      return;
    }
    const controller = new AbortController();
    const busy = this.active.size >= 2;
    this.active.set(row.seq, controller);
    void this.respond(row, controller, busy).catch(() => {
      if (!this.stopped && !this.host.shuttingDown) store.recordDecision({ row, outcome: 'missing' });
      logger.warn('direct_reply_failed', { seq: row.seq });
    }).finally(() => this.active.delete(row.seq));
  }

  async respond(row, controller, busy) {
    const { config, agentRuntime, actions, store } = this.host;
    const { signal } = controller;
    let text;
    if (!busy && !row.attachments?.length) {
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const snapshot = agentRuntime.snapshot({ catalog: 'cached' });
        text = await Promise.race([
          new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true })),
          this.answer(config, snapshot, row.content, signal),
        ]);
      } catch {
        // Failure, timeout or an unsupported model must never start an agent.
      } finally {
        clearTimeout(timer);
      }
    }
    if (this.stopped || this.host.shuttingDown || store.decisionOutcome(row.seq)) return;
    if (store.newerAcceptedSeq(row.scopeKey, row.seq)) {
      store.recordDecision({ row, outcome: 'silent' });
      return;
    }
    const reply = typeof text === 'string' && text.trim() && text.length <= Math.min(1500, config.maxReplyChars ?? Infinity) ? text.trim() : UNAVAILABLE;
    await actions.replyDirectText(row, reply);
  }

  stop() {
    this.stopped = true;
    for (const controller of this.active.values()) controller.abort();
  }
}
