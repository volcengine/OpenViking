// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { WEIXIN_CHANNEL_VERSION } from '../weixin/api.mjs';
import { TELEGRAM_VERSION } from '../telegram/api.mjs';
import { QQ_VERSION } from '../qq/api.mjs';
import { SLACK_VERSION } from '../slack/api.mjs';
import { ONEBOT_MEDIA_MS, ONEBOT_VERSION } from '../onebot/api.mjs';
import { connectorManifest } from './protocol.mjs';
import { DOC_COMMENT_CONVERSATION, MAX_COMMENT_CHARS } from '../lark-doc-comments.mjs';

const EMPTY_SCHEMA = Object.freeze({ type: 'object', additionalProperties: false });

// `actions` are the external side effects the Core may route through its
// outbox. `content` lists the message bodies an action accepts; `idempotent`
// means the provider honours the idempotency key, so an UNCERTAIN attempt may
// be retried with the same key; `interim: false` refuses interim messages
// there; `voice: true` takes a voice and an opener for one message. `conversations` narrows an action for targets in
// one type of conversation (null: not there at all). `queries` are read-only
// operations.
const LARK_CONTENT = ['markdown', 'file', 'file_key', 'sticker', 'card'];
// A Lark document comment takes a plain-text reply in its own thread, and
// the comment API has no idempotency key, so an uncertain reply is never
// retried. It is read in the document's narrow side panel, so it takes the
// result alone: no interim message. A document takes no new
// message outside a comment.
const LARK_DOC_COMMENT = Object.freeze({
  content: ['markdown'], mentions: false, idempotent: false, card_images: false, max_text_chars: MAX_COMMENT_CHARS,
  interim: false,
});
const WEIXIN_CONTENT = ['markdown', 'file'];

const MANIFESTS = Object.freeze({
  dingtalk: connectorManifest({
    name: 'dingtalk', version: 'stream-openapi-v1', capabilities: ['events', 'actions', 'search'],
    actions: {
      'message.send': { content: ['markdown'] },
      'message.reply': { content: ['markdown'] },
    },
    queries: ['chat.list', 'chat.messages', 'message.search', 'chat.members.list', 'message.media'],
    auth_schema: EMPTY_SCHEMA, config_schema: EMPTY_SCHEMA,
  }),
  qq: connectorManifest({
    name: 'qq', version: QQ_VERSION, capabilities: ['events', 'actions'],
    actions: {
      'message.send': { content: ['markdown', 'file'] },
      'message.reply': { content: ['markdown', 'file'] },
    },
    queries: ['message.media'], auth_schema: EMPTY_SCHEMA, config_schema: EMPTY_SCHEMA,
  }),
  telegram: connectorManifest({
    name: 'telegram', version: TELEGRAM_VERSION, capabilities: ['events', 'actions'],
    actions: {
      'message.send': { content: ['markdown', 'file'] },
      'message.reply': { content: ['markdown', 'file'] },
    },
    queries: ['message.media'], auth_schema: EMPTY_SCHEMA, config_schema: EMPTY_SCHEMA,
  }),
  // A workspace-internal Slack app over Socket Mode. Replies thread like
  // Lark's; Slack has no idempotency key, so an uncertain send stays blocked.
  slack: connectorManifest({
    name: 'slack', version: SLACK_VERSION, capabilities: ['events', 'actions'],
    actions: {
      'message.send': { content: ['markdown', 'file'], mentions: true },
      'message.reply': { content: ['markdown', 'file'], mentions: true, thread: true },
      'message.react': {},
      'message.retract': {},
    },
    queries: ['message.media', 'chat.members.list', 'chat.list', 'chat.messages', 'thread.messages'], auth_schema: EMPTY_SCHEMA, config_schema: EMPTY_SCHEMA,
  }),
  // A QQ account driven by a OneBot v11 implementation (NapCat, LLOneBot,
  // Lagrange.OneBot). A reply quotes its target; QQ has no threads. OneBot
  // has no idempotency key, so an uncertain send stays blocked. Text over
  // 4000 characters is refused by the Core before it reserves the outbox.
  onebot: connectorManifest({
    name: 'onebot', version: ONEBOT_VERSION, capabilities: ['events', 'actions'],
    actions: {
      'message.send': { content: ['markdown', 'file'], mentions: true, max_text_chars: 4000 },
      'message.reply': { content: ['markdown', 'file'], mentions: true, max_text_chars: 4000 },
      'message.react': {},
      'message.retract': {},
    },
    queries: ['message.media', 'chat.list', 'chat.messages', 'chat.members.list'],
    operation_timeouts_ms: { 'message.media': ONEBOT_MEDIA_MS },
    auth_schema: EMPTY_SCHEMA, config_schema: EMPTY_SCHEMA,
  }),
  lark: connectorManifest({
    name: 'lark',
    version: 'lark-cli-v1',
    capabilities: ['events', 'actions', 'search'],
    actions: {
      'message.send': { content: LARK_CONTENT, mentions: true, idempotent: true, card_images: true,
        conversations: { [DOC_COMMENT_CONVERSATION]: null } },
      'message.reply': { content: LARK_CONTENT, mentions: true, thread: true, idempotent: true, card_images: true,
        conversations: { [DOC_COMMENT_CONVERSATION]: LARK_DOC_COMMENT } },
      'message.react': {},
      'message.retract': {},
    },
    queries: ['chat.list', 'chat.messages', 'message.search', 'thread.messages', 'message.media', 'message.versions'],
    auth_schema: EMPTY_SCHEMA,
    config_schema: EMPTY_SCHEMA,
  }),
  // A Feishu/Lark meeting: a message sent to it is spoken. What was not said is
  // reported as not sent; interim messages would only talk over people.
  'lark-meeting': connectorManifest({
    name: 'lark-meeting',
    version: 'meeting-realtime-v1',
    capabilities: ['events', 'actions'],
    actions: {
      'message.send': { content: ['markdown'], interim: false, voice: true },
      'message.reply': { content: ['markdown'], interim: false },
    },
    queries: [],
    // A head count, then up to 20 s of waiting for a gap to speak in.
    operation_timeouts_ms: { 'message.send': 45_000, 'message.reply': 45_000 },
    auth_schema: EMPTY_SCHEMA,
    config_schema: EMPTY_SCHEMA,
  }),
  weixin: connectorManifest({
    name: 'weixin',
    version: `openclaw-weixin-protocol/${WEIXIN_CHANNEL_VERSION}`,
    capabilities: ['events', 'actions'],
    actions: {
      'message.send': { content: WEIXIN_CONTENT },
      'message.reply': { content: WEIXIN_CONTENT },
    },
    queries: ['message.media'],
    auth_schema: EMPTY_SCHEMA,
    config_schema: EMPTY_SCHEMA,
  }),
  // A mailbox the owner reads over IMAP and answers over SMTP. A reply speaks
  // as the owner to whoever wrote, so the owner approves each one on a card
  // first (`approval`). SMTP has no idempotency key: an uncertain send is never
  // retried.
  email: connectorManifest({
    name: 'email',
    version: 'imap-smtp-v1',
    capabilities: ['events', 'actions'],
    actions: {
      'message.reply': { content: ['markdown'], approval: true },
    },
    queries: [],
    auth_schema: EMPTY_SCHEMA,
    config_schema: EMPTY_SCHEMA,
  }),
});

export function getConnectorManifest(id) {
  const manifest = MANIFESTS[id];
  if (!manifest) throw new Error(`unknown connector: ${id}`);
  return manifest;
}
