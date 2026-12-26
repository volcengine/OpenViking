// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';
import { safeError, opaqueRef } from '../logger.mjs';
import { chatId, normalizeDwsMessage, messageId, normalizeMessage, parseChatId, parseMessageTarget } from './events.mjs';
import { requestDingTalk, sendGroup } from './api.mjs';
import { checkDws, downloadDwsMedia, DwsSubscription, queryDws, sendDws, sendDwsDirect } from './dws.mjs';
import { directChatId, directMessageId, directOwner, reservedOwnerId, parseDirectMessageTarget, normalizeDirectMessage } from './direct.mjs';
import { DWS_MEDIA_TIMEOUT_MS } from './limits.mjs';
import { pruneDwsMedia } from './media.mjs';
import { loadPolicy } from './policy.mjs';
import { DingTalkState } from './state.mjs';
import { dwsChatPage, dwsHistoryPage, dwsMemberPage, dwsQueryGroup } from './queries.mjs';

// The SDK reconnects a dropped Stream by itself, every second and silently.
// One that stays down this long (a reset secret, a disabled app, no network)
// is reported. The Core restarts the Connector when all receivers are down.
const DOWN_LIMIT_MS = 60_000;
const WATCH_MS = 5_000;
const DWS_RETRY_MS = 60_000;
const DWS_DIRECT_DROP_LOG_INTERVAL_MS = 60_000;
const DWS_NOTICE_AFTER_FAILURES = 3;
const DWS_QUERY_PAGE_LIMIT = 50;
// How long a personal send is remembered, so its echo is not taken for speech.
const DWS_SENT_RETENTION_MS = 6 * 60 * 60 * 1000;

// The SDK reports through console, and stdout carries the Connector protocol.
function quietConsole(logger) {
  console.log = console.info = () => logger.debug('dingtalk_sdk_status');
  console.warn = console.error = (...args) => logger.warn('dingtalk_sdk_warning', {
    error: safeError(args.find((arg) => arg instanceof Error) ?? args.join(' ')),
  });
}

// What a DWS message carried instead of text, for the skipped-content log.
function contentKind(content) {
  if (content == null) return 'missing';
  return Array.isArray(content) ? 'list' : typeof content;
}

export class DingTalkClient {
  #credentials;
  #token;
  #tokenRequest;

  constructor(config, registry, logger) {
    this.config = config;
    this.logger = logger;
    this.registry = registry;
    // The connector worker inherits this env setting. Mirror Core's CSV
    // parsing: trim entries, discard empties, and match IDs exactly.
    this.ignoredSenderIds = new Set((process.env.OV_SUPERAGENT_IGNORED_SENDER_IDS ?? '')
      .split(',').map(id => id.trim()).filter(Boolean));
    this.policy = null;
    this.timeoutMs = Math.min(config.sendTimeoutMs ?? 30_000, 12_000);
    this.stream = null;
    this.state = null;
    this.watch = null;
    this.dwsSends = new Map();
    this.dwsInbound = new Map();
    this.dwsContentSeen = new Set();
    this.directDropLogged = new Map();
    this.allGroupsWarned = false;
    this.dwsFailures = 0;
    this.dwsDegraded = false;
  }

  // Spec, check and start use one policy snapshot for this worker's lifetime.
  async #getPolicy() {
    if (this.policy) return this.policy;
    const policy = await loadPolicy(this.config.dataDir, this.config.dwsCliBin ?? undefined,
      this.config.dwsAuthMode === 'shared' ? undefined : this.config.dwsConfigDir);
    if (policy.dws && this.config.dwsConfigDir) {
      policy.dws.auditDir = path.join(this.config.dwsConfigDir, 'audit');
    }
    return this.policy = policy;
  }

  async describeManifest(manifest) {
    const policy = await this.#getPolicy();
    if (!policy.dws) {
      return { ...manifest, capabilities: manifest.capabilities.filter(capability => capability !== 'search'), queries: [] };
    }
    const dwsManifest = { ...manifest, version: 'stream-dws-v1',
      operation_timeouts_ms: { 'message.media': DWS_MEDIA_TIMEOUT_MS } };
    if (policy.dws.sendAs !== 'user') return dwsManifest;
    return { ...dwsManifest, actions: {
      ...manifest.actions,
      'message.send': { ...manifest.actions['message.send'], content: ['markdown', 'file'] },
      'message.reply': { ...manifest.actions['message.reply'], content: ['markdown', 'file'] },
    } };
  }

  async preflight() {
    await this.#getPolicy();
    const mixed = this.policy.stream && this.policy.dws;
    if (this.policy.stream || this.policy.dws?.sendAs === 'robot') {
      let credentials;
      try {
        credentials = JSON.parse(await readFile(path.join(this.config.dataDir, 'dingtalk.json'), 'utf8'));
      } catch {
        throw new Error('Configure DingTalk app credentials in the instance data directory (dingtalk.json)');
      }
      const { clientId, clientSecret, robotCode = clientId } = credentials ?? {};
      if (![clientId, clientSecret, robotCode].every((value) => typeof value === 'string' && value.trim() !== '')) {
        throw new Error('DingTalk credentials require clientId, clientSecret and a valid robotCode');
      }
      this.#credentials = { clientId, clientSecret, robotCode };
      if (!mixed) await this.#accessToken();
    }
    // In mixed mode, configuration remains required and remote authentication
    // runs in each transport so one remote outage cannot block the other.
    if (this.policy.dws && !mixed) await checkDws(this.registry, this.policy.dws);
    const owner = directOwner(this.directRoute());
    return { self: { id: this.#credentials?.robotCode ?? this.policy.dws.selfOpenId }, ...(owner && { owner }) };
  }

  async #accessToken() {
    if (this.#token?.expiresAt > Date.now()) return this.#token.value;
    const { clientId, clientSecret } = this.#credentials;
    this.#tokenRequest ??= requestDingTalk('/oauth2/accessToken', { appKey: clientId, appSecret: clientSecret }, this.timeoutMs)
      .then(({ accessToken, expireIn }) => {
        if (typeof accessToken !== 'string' || !accessToken || !Number.isFinite(expireIn) || expireIn <= 0) {
          throw new Error('DingTalk did not return a valid app access token');
        }
        this.#token = { value: accessToken, expiresAt: Date.now() + Math.max(0, expireIn - 60) * 1_000 };
        return accessToken;
      }).finally(() => { this.#tokenRequest = null; });
    return this.#tokenRequest;
  }

  #queryDws(args, timeoutMs = this.timeoutMs) {
    const config = this.policy.dws;
    if (!config) throw new Error('DingTalk read queries require a configured DWS profile');
    return queryDws(this.registry, config, args, timeoutMs);
  }

  // Read only enough pages to satisfy the filtered tool result, within one
  // query budget. Missing/stalled cursors leave the last page partial.
  async *#queryDwsPages(args, nextArgs = []) {
    const deadline = Date.now() + this.timeoutMs;
    const seen = new Set();
    let cursor;
    for (let n = 0; n < DWS_QUERY_PAGE_LIMIT; n++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (n === 0) throw new Error('DingTalk DWS query timed out');
        return;
      }
      const page = await this.#queryDws([...args, ...(cursor === undefined ? [] : [...nextArgs, '--cursor', cursor])], remaining);
      yield page;
      if (page.hasMore !== true) return;
      const next = page.nextCursor;
      if (!['number', 'string'].includes(typeof next) || !String(next).trim() || String(next) === '0' || seen.has(String(next))) return;
      cursor = String(next);
      seen.add(cursor);
    }
  }

  async listChats({ query = '', limit = 100 }) {
    const chats = new Map();
    let hasMore = false;
    let partial = false;
    // The CLI's max-items cannot see our group policy or name filter.
    for await (const page of this.#queryDwsPages(['+my-groups', '--limit', '200'])) {
      const result = dwsChatPage(page, this.policy, query, Infinity);
      for (const chat of result.chats) chats.set(chat.chat_id, chat);
      partial ||= page.partial === true || (Array.isArray(page.failures) && page.failures.length > 0);
      hasMore = result.has_more;
      if (chats.size >= limit) break;
    }
    return { chats: [...chats.values()].slice(0, limit), has_more: chats.size > limit || hasMore || partial };
  }

  // The configured DWS user is the only history identity, regardless of as.
  async listChatMessages({ chat_id: id, limit = 20 }) {
    const group = dwsQueryGroup(this.policy, id);
    const page = await this.#queryDws(['+messages-list', '--group', group,
      '--time', new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      '--forward=false', '--limit', String(limit), '--no-reactions']);
    return dwsHistoryPage(page, group, this.policy.dws.tenantId);
  }

  async searchMessages({ chat_id: id, query, limit = 20, start, end }) {
    const group = dwsQueryGroup(this.policy, id);
    const args = ['+search-msg', '--chat-id', group, '--query', query, '--limit', String(limit),
      '--no-reactions', '--no-enrich'];
    if (start) args.push('--start', start);
    if (end) args.push('--end', end);
    const page = await this.#queryDws(args);
    return dwsHistoryPage(page, group, this.policy.dws.tenantId);
  }

  async listChatMembers(id, { limit = 100 } = {}) {
    const group = dwsQueryGroup(this.policy, id);
    const users = new Map();
    const bots = new Map();
    let hasMore = false;
    let partial = false;
    let first = true;
    // Fetch the complete bot bucket once; continue the user cursor only
    // until enough users are collected or the actual source is exhausted.
    for await (const page of this.#queryDwsPages(
      ['+chat-members-list', '--conversation-id', group, '--single-page'], ['--member-types', 'user'])) {
      const result = dwsMemberPage(first ? page : { ...page, bots: [] }, group, this.policy.dws.userOpenId, Infinity);
      for (const member of result.members) (member.is_bot ? bots : users).set(member.user_id, member);
      first = false;
      partial ||= page.partial === true || (Array.isArray(page.failures) && page.failures.length > 0);
      hasMore = result.has_more;
      if (users.size >= limit) break;
    }
    const members = [...users.values(), ...bots.values()];
    return { members: members.slice(0, limit), has_more: members.length > limit || hasMore || partial };
  }

  async getMedia({ message_id: id }) {
    if (typeof id === 'string' && id.startsWith('dtp_')) throw new Error('DingTalk private media downloads are not supported');
    const { group, message } = parseMessageTarget(id);
    if (this.policy.route(group).channel !== 'dws') {
      throw new Error('DingTalk attachment downloads require a group enabled for DWS');
    }
    this.pruneMedia();
    return downloadDwsMedia(this.registry, this.policy.dws,
      { group, message, tempDir: this.config.tempDir, timeoutMs: Math.max(DWS_MEDIA_TIMEOUT_MS, this.config.sendTimeoutMs ?? 30_000) });
  }

  pruneMedia() {
    try {
      pruneDwsMedia(this.config.tempDir, this.config.retentionMs);
    } catch (error) {
      this.logger.warn('dingtalk_media_prune_failed', { error: safeError(error) });
    }
  }

  directRoute() {
    const config = this.policy.dws;
    return config?.directPeerOpenId ? { profile: config.profile, isOwner: config.directPeerIsOwner, conversationId: config.directConversationId,
      peerOpenId: config.directPeerOpenId, selfOpenId: config.selfOpenId, tenantId: config.tenantId } : null;
  }

  #ignoresDirectPeer(route) {
    return this.ignoredSenderIds.has(route.peerOpenId) || this.ignoredSenderIds.has(directOwner(route)?.id);
  }

  #noteDirectDrop(reason, now) {
    if (now - (this.directDropLogged.get(reason) ?? -Infinity) < DWS_DIRECT_DROP_LOG_INTERVAL_MS) return;
    this.directDropLogged.set(reason, now);
    this.logger.warn('dingtalk_direct_event_dropped', { reason });
  }

  startSubscription(onLine, onUnexpectedExit) {
    this.stopping = null;
    this.state = new DingTalkState(this.config.dataDir, this.policy.dws?.profile);
    this.state.configureDirectRoute(this.directRoute());
    this.onLine = onLine;
    this.onUnexpectedExit = onUnexpectedExit;
    this.dwsFailures = 0;
    this.dwsDegraded = false;
    this.streamDown = !this.policy.stream;
    // Also expire downloads left by an earlier DWS configuration.
    this.pruneMedia();
    if (this.policy.dws) {
      if (this.policy.dws.allGroups && !this.allGroupsWarned) {
        this.allGroupsWarned = true;
        this.logger.warn('dingtalk_dws_all_groups_enabled', {
          detail: 'Unlisted visible groups are received. Admitted messages may be stored in SQLite and synced to OpenViking memory.',
        });
      }
      this.startDws();
      if (this.policy.dws.directPeerOpenId) this.startDirectDws();
    }
    this.drain();
    if (this.policy.stream) {
      quietConsole(this.logger);
      this.startStream();
    }
  }

  startDws() {
    const dws = new DwsSubscription(this.registry, this.policy.dws, this.logger,
      (raw, group) => this.receiveDws(raw, group), (exit, teardownFailed) => {
        if (this.dws !== dws) return;
        this.dws = null;
        if (!teardownFailed && (this.stream?.connected || !this.streamDown)) {
          this.noteDwsFailure();
          this.dwsRetry = setTimeout(() => this.startDws(), DWS_RETRY_MS);
          this.dwsRetry.unref();
        } else {
          this.fail(exit);
        }
      }, () => {
        if (this.dws === dws) this.noteDwsHealthy();
      });
    this.dws = dws;
    dws.start(this.policy.dwsGroups);
  }

  startDirectDws() {
    const config = this.policy.dws;
    const state = this.state;
    const route = this.directRoute();
    const subscription = new DwsSubscription(this.registry, config, this.logger, (raw, _group, subscriptionId) => {
      if (this.directDws !== subscription || this.state !== state || !subscriptionId) return;
      const now = Date.now();
      const event = normalizeDirectMessage(raw, route, now, reason => this.#noteDirectDrop(reason, now));
      if (!event) return;
      if (this.#ignoresDirectPeer(route)) {
        this.#noteDirectDrop('ignored_sender', now);
        return;
      }
      try {
        if (!state.recordDirectInbound(route, event.message.id)) return;
      } catch (error) {
        this.logger.warn('dingtalk_direct_receipt_persist_failed', { error: safeError(error) });
        return;
      }
      this.onLine(JSON.stringify(event));
    }, (exit, teardownFailed) => {
      if (this.directDws !== subscription || this.state !== state) return;
      this.directDws = null;
      if (teardownFailed) {
        // Let the worker supervisor tear down the process tree before restarting.
        this.logger.warn('dingtalk_direct_cleanup_failed');
        this.fail(exit);
        return;
      }
      this.directRetry = setTimeout(() => { if (this.state === state) this.startDirectDws(); }, DWS_RETRY_MS);
      this.directRetry.unref();
    });
    this.directDws = subscription;
    subscription.startDirect(config.directPeerOpenId);
  }

  async replyDirect(id, content, key) {
    const { conversationId } = parseDirectMessageTarget(id);
    const route = this.directRoute();
    if (!route || route.conversationId !== conversationId || this.#ignoresDirectPeer(route) ||
        !this.state?.hasDirectInbound(route, id)) {
      throw new Error('DingTalk private reply is not allowed');
    }
    return this.#sendDirect(route, content, key);
  }

  async #sendDirect(route, content, key) {
    if (content?.type !== 'markdown' || typeof content.text !== 'string') {
      throw new Error('DingTalk private messages support Markdown text only');
    }
    if (!this.directDws?.ready) throw new Error('DingTalk private subscription is not ready');
    const chat = directChatId(route.conversationId);
    if (this.config.dryRun) return { dry_run: true, chat_id: chat };
    const remote = await sendDwsDirect(this.registry, this.policy.dws, {
      route, text: content.text.replace(/^<!-- dingtalk:card -->\r?\n/u, ''), key, cwd: this.config.projectDir,
      timeoutMs: this.config.sendTimeoutMs ?? 30_000,
    });
    return { chat_id: chat, message_id: directMessageId(route.conversationId, remote) };
  }

  noteDwsFailure() {
    this.dwsFailures += 1;
    if (this.dwsDegraded || this.dwsFailures < DWS_NOTICE_AFTER_FAILURES) return;
    this.dwsDegraded = true;
    this.logger.warn('dingtalk_dws_transport_degraded', { failures: this.dwsFailures });
  }

  noteDwsHealthy() {
    const failures = this.dwsFailures;
    this.dwsFailures = 0;
    if (!this.dwsDegraded) return;
    this.dwsDegraded = false;
    this.logger.info('dingtalk_dws_transport_recovered', { failures });
  }

  startStream() {
    const { clientId, clientSecret } = this.#credentials;
    const stream = new DWClient({ clientId, clientSecret, debug: false, keepAlive: true, subscriptions: [] });
    stream.registerCallbackListener(TOPIC_ROBOT, (callback) => {
      if (this.stream === stream) this.receive(callback);
    });
    this.stream = stream;
    void stream.connect();
    let downSince = Date.now();
    this.watch = setInterval(() => {
      if (stream.connected) { downSince = null; this.streamDown = false; return; }
      downSince ??= Date.now();
      if (this.streamDown || Date.now() - downSince < DOWN_LIMIT_MS) return;
      this.streamDown = true;
      const reason = `DingTalk Stream was disconnected for ${DOWN_LIMIT_MS / 1_000} seconds`;
      if (this.dws) {
        // The SDK already owns Stream reconnection. Keep that socket lifecycle
        // in place while DWS continues receiving.
        this.logger.warn('dingtalk_stream_disconnected', { reason });
      } else {
        this.fail({ code: 1, signal: null, stderr: reason });
      }
    }, WATCH_MS);
    this.watch.unref();
  }

  fail(exit) {
    const notify = this.onUnexpectedExit;
    void this.stop().then(
      () => notify(exit),
      (error) => notify({ ...exit, stderr: `${exit.stderr}; ${safeError(error)}` }),
    );
  }

  // A message is committed before DingTalk is acknowledged; one left
  // unacknowledged is delivered again. A callback that cannot be read is
  // acknowledged and dropped: a redelivery would read the same.
  receive(callback) {
    let event = null;
    try {
      event = normalizeMessage(callback, { botId: this.#credentials.robotCode });
    } catch {
      this.logger.warn('dingtalk_message_rejected');
    }
    try {
      if (event && this.policy.route(parseChatId(event.conversation.id)).channel !== 'stream') event = null;
      if (event) this.state.stage(event);
    } catch (error) {
      this.logger.warn('dingtalk_stage_failed', { error: safeError(error) });
      return;
    }
    this.stream?.socketCallBackResponse(callback.headers.messageId, null);
    if (event) this.drain();
  }

  // Staged messages to the Core, in order, each removed once written. One
  // whose group no longer takes the Stream is dropped.
  drain() {
    for (let rows; (rows = this.state.pending()).length;) {
      const done = [];
      try {
        for (const { seq, envelope } of rows) {
          const event = JSON.parse(envelope);
          const { channel } = this.policy.route(parseChatId(event.conversation.id));
          if (channel === 'stream' && !reservedOwnerId(event.actor?.id)) this.onLine(envelope);
          done.push(seq);
        }
      } finally {
        this.state.deliveredMany(done);
      }
    }
  }

  async sendMessage({ chat_id: chat, user_id: user, content, idempotency_key: key }) {
    if (user !== undefined || (typeof chat === 'string' && chat.startsWith('dtd_'))) {
      const route = this.directRoute();
      const owner = directOwner(route);
      const matches = owner && (user === undefined
        ? chat === directChatId(route.conversationId)
        : chat == null && user === owner.id);
      if (!matches || this.#ignoresDirectPeer(route)) throw new Error('DingTalk private target is not authorized');
      if (!this.state?.hasVerifiedDirectRoute(route)) throw new Error('DingTalk private send requires a recent bound private message');
      return this.#sendDirect(route, content, key);
    }
    return this.#sendToGroup(chat, parseChatId(chat), content, key);
  }

  replyMessage({ message_id: id, content, idempotency_key: key }) {
    if (typeof id === 'string' && id.startsWith('dtp_')) return this.replyDirect(id, content, key);
    const { group, message } = parseMessageTarget(id);
    return this.#sendToGroup(chatId(group), group, content, key, message);
  }

  receiveDws(raw, group) {
    if (!group) return;
    if (this.policy.route(group).channel !== 'dws') return;
    const state = this.state;
    const previous = this.dwsInbound.get(group);
    const stage = () => this.stageDws(raw, group, state);
    const next = (previous ? previous.then(stage) : stage()).catch((error) => {
      this.logger.warn('dingtalk_dws_stage_failed', { error: safeError(error) });
    });
    this.dwsInbound.set(group, next);
    return next.then(() => {
      if (this.dwsInbound.get(group) === next) this.dwsInbound.delete(group);
    });
  }

  // Every admitted line goes to the Core at once; the Core decides which wake
  // the agent.
  async stageDws(raw, group, state) {
    if (this.state !== state) return;
    const { selfOpenId, sendAs, tenantId } = this.policy.dws;
    const event = normalizeDwsMessage(raw, { group, tenantId, selfOpenId,
      onSkippedContent: content => this.noteSkippedContent(group, contentKind(content)) });
    if (!event) return;
    if (event.actor.id === selfOpenId) {
      if (sendAs === 'robot') return;
      // A personal send can echo before the CLI returns its message ID.
      await Promise.allSettled([...this.dwsSends].filter(([, chat]) => chat === group).map(([send]) => send));
      if (this.state !== state || state.isDwsSent(event.message.id, Date.now() - DWS_SENT_RETENTION_MS)) return;
      // The user's own speech from another client is never an input.
      event.data.context_only = true;
    }
    this.onLine(JSON.stringify(event));
  }

  noteSkippedContent(group, kind) {
    const key = `${group}:${kind}`;
    if (this.dwsContentSeen.has(key)) return;
    this.dwsContentSeen.add(key);
    this.logger.info('dingtalk_dws_content_skipped', { group: opaqueRef(group), content_type: kind });
  }

  async #sendToGroup(chat, group, content, key, message) {
    const route = this.policy.route(group);
    if (route.channel === 'off') throw new Error('DingTalk group is disabled');
    const useDwsUser = route.channel === 'dws' && this.policy.dws.sendAs === 'user';
    const file = content.type === 'file' ? content.path : null;
    if (file && !useDwsUser) throw new Error('DingTalk file delivery requires a DWS group with sendAs=user');
    if (this.config.dryRun) return { dry_run: true, chat_id: chat };
    if (useDwsUser) {
      const state = this.state;
      const sending = sendDws(this.registry, this.policy.dws, {
        group, message: file ? undefined : message, text: content.text, file, key,
        cwd: this.config.projectDir, timeoutMs: this.config.sendTimeoutMs ?? 30_000,
      }).then((id) => {
        const encoded = messageId(group, id);
        if (state && this.state === state) {
          try {
            state.recordDwsSent(encoded, Date.now() - DWS_SENT_RETENTION_MS);
          } catch (error) {
            this.logger.warn('dingtalk_dws_record_send_failed', { error: safeError(error) });
          }
        }
        return encoded;
      });
      this.dwsSends.set(sending, group);
      try {
        return { chat_id: chat, message_id: await sending };
      } finally {
        this.dwsSends.delete(sending);
      }
    }
    const processQueryKey = await sendGroup({ group, robotCode: this.#credentials.robotCode,
      text: content.text, timeoutMs: this.timeoutMs, token: await this.#accessToken() });
    return { chat_id: chat, process_query_key: processQueryKey };
  }

  stop() {
    return this.stopping ??= this.close();
  }

  async close() {
    clearTimeout(this.dwsRetry);
    clearTimeout(this.directRetry);
    clearInterval(this.watch);
    const { stream, state, dws, directDws } = this;
    this.directDws = null;
    this.stream = null;
    this.state = null;
    this.dws = null;
    this.dwsInbound.clear();
    const results = await Promise.allSettled([
      () => dws?.stop(), () => directDws?.stop(),
      () => stream?.disconnect(), () => state?.close(),
    ].map(async (stop) => stop()));
    const subscriptions = results.slice(0, 2).filter(result => result.status === 'rejected');
    const cleanup = results.slice(2);
    for (const result of cleanup) {
      if (result.status === 'rejected') this.logger.warn('dingtalk_stop_failed', { error: safeError(result.reason) });
    }
    if (subscriptions.length === 1) throw subscriptions[0].reason;
    if (subscriptions.length > 1) {
      throw new AggregateError(subscriptions.map(result => result.reason), 'DingTalk group and private subscriptions did not stop');
    }
  }
}
