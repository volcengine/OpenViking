// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { editCard } from './card-messages.mjs';
import { validateCard } from './card-images.mjs';

// Handlers are trusted code. No module names, tool calls, or routing decisions
// come from the callback. Only the original delivery can opt a message in.
const attendance = {
  id: 'attendance',
  initial: () => ({ members: [] }),
  actions: {
    join({ members }, { actor }) {
      if (!members.includes(actor)) members.push(actor);
    },
    leave(state, { actor }) {
      state.members = state.members.filter(id => id !== actor);
    },
  },
  render({ members }) {
    const text = content => ({ tag: 'plain_text', content });
    const button = (label, action) => ({
      tag: 'button', text: text(label), width: 'fill', type: action === 'join' ? 'primary' : 'default',
      behaviors: [{ type: 'callback', value: { handler: this.id, action } }],
    });
    return {
      schema: '2.0', config: { update_multi: true },
      header: { template: 'blue', title: text('报名统计') },
      body: { elements: [{ tag: 'markdown', content: '已报名 **' + members.length + '** 人' },
        button('我要报名', 'join'), button('取消我的报名', 'leave')] },
    };
  },
};

export function registry(plugins = [attendance]) {
  const entries = new Map();
  for (const plugin of plugins) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(plugin.id) || entries.has(plugin.id)) throw Error('invalid fast card id');
    entries.set(plugin.id, plugin);
  }
  return entries;
}

const builtins = registry();
function render(plugin, state) {
  const card = plugin.render(structuredClone(state));
  if (card?.config?.update_multi !== true) throw Error('fast cards require shared updates');
  validateCard(card);
  return card;
}

export function startCard(id, plugins = builtins) {
  const plugin = plugins.get(id);
  if (!plugin) throw Error('unknown fast card');
  return render(plugin, plugin.initial());
}

export class FastCards {
  constructor({ store, connectors, config, logger }, plugins = builtins) {
    Object.assign(this, { store, connectors, config, logger, plugins });
    this.pending = new Map();
  }

  handler(event) {
    if (event.source !== 'lark' || event.messageType !== 'card_action' || !event.fastCard || event.question) return null;
    // The harness deduplicates and filters before invoking the returned handler.
    // Never fall through to model input if a plugin was removed or an edit fails.
    return accepted => {
      void this.enqueue(accepted).catch(() => this.logger.warn('fast_card_failed'));
    };
  }

  enqueue(event) {
    const id = event.parentId;
    const previous = this.pending.get(id) ?? Promise.resolve();
    const job = previous.catch(() => {}).then(() => this.run(event));
    this.pending.set(id, job);
    return job.finally(() => { if (this.pending.get(id) === job) this.pending.delete(id); });
  }

  async run(event) {
    const { config, store, connectors } = this;
    const id = event.parentId;
    if (config.dryRun || event.senderType !== 'user' || !event.senderId) return;
    // Re-read after waiting for earlier updates on this message.
    const row = store.db.prepare('SELECT scope_json FROM lark_cards WHERE message_id=? AND profile=? AND question_json IS NULL')
      .get(id, config.profile);
    const scope = row && JSON.parse(row.scope_json);
    const { value, option, message_id } = event.data.interaction;
    const plugin = this.plugins.get(scope?.fastCard);
    if (!plugin || message_id !== id || scope.instance !== event.connectorInstance || scope.conversation.id !== event.chatId
        || scope.conversation.thread_id !== (event.threadId ?? null) || scope.fastCard !== value?.handler
        || typeof value.action !== 'string' || !Object.hasOwn(plugin.actions, value.action)) return;
    const state = scope.fastState ?? plugin.initial();
    const context = { actor: event.senderId, owner: connectors.isOwner(event), option, value };
    if (plugin.authorize && !await plugin.authorize(context, structuredClone(state))) return;
    await plugin.actions[value.action](state, context);
    scope.fastState = state;
    const serialized = JSON.stringify(scope);
    if (Buffer.byteLength(serialized) > 128 * 1024) throw Error('fast card state too large');
    const client = { updateCard: (message_id, card) => connectors.invoke(scope.instance, 'card.update', { message_id, card }) };
    await editCard(client, id, render(plugin, state));
    store.db.prepare('UPDATE lark_cards SET scope_json=? WHERE message_id=? AND profile=?')
      .run(serialized, id, config.profile);
  }
}
