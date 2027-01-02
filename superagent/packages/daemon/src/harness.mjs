// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { groupAccess, larkGroup, groupInputFacts } from './lark-group-access.mjs';
import { resolveAudience } from './governance-policy.mjs';
import { normalizeEvent, deterministicFilter } from './event.mjs';
import { commandCandidate, parseCommand } from './commands.mjs';
import { GroupBurstRouter } from './group-burst.mjs';
import { BOT_SENDERS, ContextPadding, formatInboundLine, groupExternal, resolveReplyTarget, eventDeliveryItem, scopeContext, senderLabel } from './runtime-input.mjs';
import { opaqueRef, safeError } from './logger.mjs';
import { parseProtocolLine } from './connectors/protocol.mjs';
import { isGated } from './listen.mjs';

// What to fetch for a line. The owner's standing instructions apply even
// when deciding whether to speak. The sender's apply to what a person wrote.
// Both are cached. At delivery the runtime decides which blocks to repeat.
// The context search reads OV on the ingress path, which every later
// line waits behind, so it runs only where the agent is likely to answer:
// direct chats, lines that @mention it, document comments, and events outside
// chats such as mail. Pushed Skills (agents[].ovSkillRecall) go the same
// lines, under the workers scheduler too: there a Skill that fits tells the
// router to hand the line to a worker (agent/workers.md), which is shown them
// again with its brief.
function recallScope(event, mention) {
  const fromPerson = !BOT_SENDERS.has(event.senderType) && !['recall', 'reaction'].includes(event.messageType);
  const likelyAnswered = !event.chatId || event.chatType === 'p2p' || event.chatType === 'doc_comment'
    || mention === 'me' || mention === 'mixed';
  const humanMessage = fromPerson && event.messageType !== 'card_action';
  return { sender: fromPerson, search: humanMessage && likelyAnswered, skills: humanMessage && likelyAnswered };
}

// Whom a line calls, as far as the daemon can tell, for the event_delivered
// log: me (an @mention or a quote of the agent's message), owner (the owner
// wrote it), other (it @mentions or quotes someone else) or none. Whether it
// continues someone's exchange is the model's reading, not counted here.
function addressing({ owner, mention, replyTo }) {
  if (mention === 'me' || mention === 'mixed' || replyTo?.kind === 'me') return 'me';
  if (owner) return 'owner';
  if (mention === 'other' || replyTo?.kind === 'user') return 'other';
  return 'none';
}

// What an inbox notice says about a waiting input: where it is and who wrote
// it, never its text.
function inputMeta(event, { owner = false, mention = null } = {}) {
  return {
    chatId: event.chatId ?? null,
    threadId: event.threadId ?? null,
    source: event.source ?? null,
    instance: event.connectorInstance ?? null,
    kind: event.kind ?? null,
    chatType: event.chatId ? event.chatType ?? null : null,
    from: event.senderId || event.senderName ? senderLabel(event) : null,
    owner: Boolean(owner),
    mention: mention ?? null,
  };
}

// Session resets, bursts and SQLite restores may deliver the item without its
// inbox metadata. Keep timing separate from authority and from the message.
function groupTiming(event, { idleForMs, botsSinceHuman, undecided = false }) {
  if (!larkGroup(event)) return {};
  return { groupDelivery: { undecided, ...(Number.isFinite(idleForMs) && { idleForMs }),
    ...(Number.isSafeInteger(botsSinceHuman) && { botsSinceHuman }) } };
}

// Only older items lack structured timing. Read the first daemon header, never
// a quote or the message body. A stale tag can request a refresh, not a grant.
function legacyGroupHeader(item) {
  if (item.groupDelivery) return '';
  return /^(?:\[Lark edit [^\]\r\n]+\] )?\[chat=([^\]\r\n]*? source=lark chat_type=group [^\]\r\n]*)\] /.exec(item.text)?.[1] ?? '';
}

function groupHints(item, meta) {
  if (item.groupDelivery) return item.groupDelivery;
  const header = legacyGroupHeader(item);
  const idle = / idle=(\d+)s(?: undecided=1)?$/.exec(header);
  const bots = / bots_since_human=(\d+)(?: |$)/.exec(header);
  return { undecided: meta?.undecided ?? header.endsWith(' undecided=1'),
    ...(idle && { idleForMs: Number(idle[1]) * 1000 }),
    ...(bots && { botsSinceHuman: Number(bots[1]) }) };
}

// The harness: canonical Connector EVENT -> persistence -> AgentRuntime.submit.
// Owns validation, filtering, dedupe and ordered admission. Chat capabilities
// (slash commands, roster warm-up, burst batching) run only on eligible events.
// Provider decoding and outbound actions live outside this input pipeline.
export class Harness {
  contextPadding = new ContextPadding();

  constructor({
    config,
    store,
    logger,
    recordActivity,
    runtime,
    roster = null,
    liveness = null,
    recall = null,
    prepareEvent = (event) => event,
    eventHandler = () => null,
    onSlashCommand,
    approvalReply = () => null,
    onInboundChat = null,
    afterEvent = null,
    isOwner = () => false,
    mentionTarget = () => null,
    isStopping = () => false,
    inbox = null,
    taskHint = null,
    listen = null,
    canListMessages = () => false,
  }) {
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.recordActivity = recordActivity;
    this.runtime = runtime;
    this.roster = roster;
    this.liveness = liveness;
    this.recall = recall;
    this.prepareEvent = prepareEvent;
    this.eventHandler = eventHandler;
    this.onSlashCommand = onSlashCommand;
    this.approvalReply = approvalReply;
    this.onInboundChat = onInboundChat;
    this.afterEvent = afterEvent;
    this.isOwner = isOwner;
    this.mentionTarget = mentionTarget;
    this.isStopping = isStopping;
    // The inbox scheduler's waiting inputs (inbox.mjs); null under legacy.
    this.inbox = inbox;
    // Workers scheduler: a line naming the tasks an input may belong to.
    this.taskHint = taskHint;
    // The listen gate (listen.mjs): which group lines wake the model.
    this.listen = listen;
    // Whether the event's Connector can read the chat history the context
    // block points at.
    this.canListMessages = canListMessages;
    this.ingressBarrier = Promise.resolve();
    this.pendingIngress = 0;
    this.groupBurst = new GroupBurstRouter({
      submit: (items, options) => this.runtime.submit(items, options),
      recheckQueuedItem: item => this.recheckQueuedItem(item),
      isConnected: () => this.runtime.snapshot().session.connected,
      isTurnInProgress: () => this.runtime.snapshot().work.turnInProgress,
    });
  }

  handleConnectorEvent(envelope) {
    return this.handleEventLine(JSON.stringify(envelope));
  }

  handleEventLine(line) {
    if (this.isStopping()) return;
    if (Buffer.byteLength(line, 'utf8') > this.config.maxEventBytes) {
      this.logger.warn('event_dropped_oversize', { bytes: Buffer.byteLength(line, 'utf8') });
      this.recordActivity('system.event_dropped', {
        summary: '收到的事件体积超过本机限制',
        status: 'DROPPED',
        metadata: { reason: 'oversize', bytes: Buffer.byteLength(line, 'utf8') },
      });
      return;
    }
    let parsed;
    try {
      parsed = parseProtocolLine(line);
      if (parsed.type !== 'EVENT') throw new Error('expected a Connector EVENT');
    } catch (error) {
      this.logger.warn('event_invalid_json', { error: safeError(error) });
      this.recordActivity('system.event_dropped', {
        summary: '收到无法解析的 Connector 事件',
        status: 'DROPPED',
        metadata: { reason: 'invalid_json', error: safeError(error) },
      });
      return;
    }

    let event;
    try {
      event = this.prepareEvent(normalizeEvent(parsed));
    } catch (error) {
      this.logger.warn('event_invalid_shape', { error: safeError(error) });
      this.recordActivity('system.event_dropped', {
        summary: 'Connector 事件缺少必要字段',
        status: 'DROPPED',
        metadata: { reason: 'invalid_shape', error: safeError(error) },
      });
      return;
    }
    const policy = this.groupPolicy(event);
    if (policy) event = resolveAudience(this.store.db, event);
    const access = groupAccess(policy, event);
    const filterReason = deterministicFilter(event, this.config) ?? (access === 'observe_only' ? 'governance_observe_only' : null);
    const mention = this.mentionTarget(event);
    // Only eligible, replyable messages can invoke local slash commands: a
    // direct chat as before, a group line only when it @mentions the bot itself.
    // A slash in any other event body remains ordinary model input.
    const commandText = filterReason || access === 'external_redacted' ? null : commandCandidate(event, { mention });
    const command = commandText === null ? null : parseCommand(commandText);
    // The owner answering a numbered draft (发送 N ...) is the Core's to
    // carry out, like a slash command; it never reaches the model as such.
    const approval = commandText === null || command ? null : this.approvalReply(commandText, event);
    const handler = this.eventHandler(event);
    const input = !command && !approval && !filterReason && !handler;
    const owner = this.isOwner(event);
    const replyTo = input ? resolveReplyTarget(this.store, event) : null;
    // Decided before the line is stored, so the row carries its verdict from
    // the start and nothing awaits in between.
    const verdict = input && this.listen && isGated(event) ? this.listen.verdict(event, { mention, replyTo }) : null;
    let result;
    try {
      result = this.store.ingest(event, command ? 'slash_command' : approval ? 'approval_reply' : filterReason,
        Date.now(), {
          journal: !handler,
          // Keep the authenticated address even when a runtime omits, clips
          // or reformats its input. Never persist the quote in activity metadata.
          ...(input && event.chatId ? { address: { mention, replyToBot: replyTo?.kind === 'me' } } : {}),
          ...(verdict ? { listen: verdict.listen, listenMeta: { level: verdict.level, reasons: verdict.reasons } } : {}),
        });
    } catch (error) {
      this.logger.error('event_persist_failed', { error: safeError(error) });
      this.recordActivity('system.persist_failed', {
        summary: safeError(error),
        status: 'FAILED',
      });
      return;
    }
    if (!result.inserted) {
      this.logger.debug('event_duplicate', { messageRef: opaqueRef(event.messageId) });
      this.recordActivity('message.duplicate', {
        summary: '同一来源事件已经接收过',
        status: 'DUPLICATE',
        conversationKey: event.conversationKey,
        metadata: { reason: 'deduplicated' },
      });
      return;
    }
    if (access === 'observe_only') return;
    if (event.source === 'lark' && event.chatId) this.onInboundChat?.(event.chatId);
    if (command) {
      this.logger.info('event_slash_command', {
        messageRef: opaqueRef(event.messageId),
        chatRef: opaqueRef(event.chatId),
        command: command.name ?? 'unknown',
      });
      this.enqueueIngress(async () => {
        // A group line never changes the session — the command layer refuses
        // every command there that is not one of the read-only views, before it
        // touches the runtime — so no group command has to overtake a buffered
        // batch: it answers from local state and the batch keeps its window.
        // A control action in a direct chat still goes after the batches that
        // already arrived.
        if (event.chatType !== 'group') this.groupBurst.flushAll();
        await this.onSlashCommand(command, event, result.inbound);
      });
      return;
    }
    if (approval) {
      this.logger.info('event_approval_reply', { messageRef: opaqueRef(event.messageId), verb: approval.verb });
      // Off the ingress queue: an SMTP send may be slow.
      this.enqueueIngress(() => { approval.handle(event, result.inbound); });
      return;
    }
    if (result.filterReason) {
      this.logger.info('event_rule_ignored', {
        messageRef: opaqueRef(event.messageId),
        chatRef: opaqueRef(event.chatId),
        reason: result.filterReason,
      });
      return;
    }
    if (this.afterEvent) {
      void Promise.resolve().then(() => this.afterEvent(event)).catch(() => {
        this.logger.warn('event_followup_failed');
      });
    }
    if (handler) {
      return this.enqueueIngress(() => handler(event));
    }
    const facts = { owner, mention, replyTo };
    if (verdict?.listen) {
      this.logger.info('event_listen', {
        seq: result.inbound.seq,
        messageRef: opaqueRef(event.messageId),
        chatRef: opaqueRef(event.chatId),
        listen: verdict.listen,
        level: verdict.level,
        reasons: verdict.reasons,
      });
      if (verdict.listen !== 'held') this.listen.staged(event, verdict);
      return;
    }
    this.logger.info('event_delivered', {
      seq: result.inbound.seq,
      messageRef: opaqueRef(event.messageId),
      chatRef: opaqueRef(event.chatId),
      conversationRef: opaqueRef(event.conversationKey),
      chatType: event.chatType,
      ...(event.chatId ? { addressed: addressing(facts) } : {}),
      ...(verdict ? { listen: 'routed', reasons: verdict.reasons } : {}),
    });
    if (verdict) {
      this.listen.woke(event.scopeKey);
      this.release(event.scopeKey, { event, inbound: result.inbound, facts });
      return;
    }
    this.enqueueIngress(() => this.deliver(event, result.inbound, facts));
  }

  // Hands a scope's waiting lines to the model, oldest first, with the
  // wake-now line that released them. The bound is fixed now, not when the
  // task runs: a line that arrives in between has re-armed the gate and goes
  // with a later release, so no batch overtakes a later trigger.
  release(scope, trigger = null) {
    const upto = trigger ? trigger.inbound.seq : this.store.newestWaitingListen(scope);
    return this.enqueueIngress(() => this.releaseWaiting(scope, upto, trigger));
  }

  // Runs a release on the ingress queue. Each row is marked routed just
  // before it is delivered, so a stop leaves the rest pending for the next
  // start. Only the first line carries the context block. Judge candidates
  // wake the model only through the judge: when it is woken anyway they
  // become context, and when they are all that waits the judge is asked.
  async releaseWaiting(scope, upto, trigger = null) {
    const waiting = [];
    const denied = [];
    const rows = this.store.waitingListen(scope, upto);
    const policy = rows.some(larkGroup) || larkGroup(trigger?.event) ? this.config.governance : null;
    for (const row of rows) {
      const event = this.admittedEvent(row, row.seq, policy);
      if (event) waiting.push(event);
      else denied.push(row.seq);
    }
    if (denied.length) this.store.setListen(denied, 'held');
    if (trigger && !this.admittedEvent(trigger.event, trigger.inbound.seq, policy)) trigger = null;
    if (!trigger && !waiting.length) return;
    const candidates = waiting.filter((row) => row.listen === 'judge');
    if (!trigger && candidates.length === waiting.length) {
      this.listen.judgeBatch(scope, candidates, (rows, wake) => this.enqueueIngress(() => this.settleJudged(scope, rows, wake)));
      return;
    }
    this.store.setListen(candidates.map((row) => row.seq), 'held');
    const batch = waiting.filter((row) => row.listen === 'pending').map((row) => ({ event: row, inbound: row, facts: this.facts(row) }));
    if (trigger) batch.push(trigger);
    const inputs = batch.map((item) => item.inbound);
    let released = 0;
    for (const [index, { event, inbound, facts }] of batch.entries()) {
      if (this.isStopping()) break;
      released += this.store.setListen([inbound.seq], null);
      await this.deliver(event, inbound, facts, index === 0 ? { batch: inputs } : { context: false });
    }
    if (released) this.logger.info('event_listen', { scopeRef: opaqueRef(scope), released });
  }

  // The judge's answer for candidates that are still waiting: a line that
  // woke the model in the meantime has made them context already. On a wake
  // they wait like any line at `all` and are released as one batch, up to the
  // newest of them; otherwise they become context.
  async settleJudged(scope, rows, wake) {
    const seqs = rows.map((row) => row.seq);
    if (wake && this.store.setListen(seqs, 'pending')) return this.releaseWaiting(scope, rows.at(-1).seq);
    // Rows still waiting mean no release woke the model since: none answers.
    if (this.store.setListen(seqs, 'held')) this.listen.judgeUnanswered(scope);
  }

  facts(event) {
    return { owner: this.isOwner(event), mention: this.mentionTarget(event), replyTo: resolveReplyTarget(this.store, event) };
  }

  groupPolicy(event) {
    return larkGroup(event) ? this.config.governance : null;
  }

  // A queued row contains the original envelope, not the audience inferred
  // at ingress. Its sequence also lets newer external observations take effect.
  admittedEvent(event, seq = event.seq, policy = this.groupPolicy(event)) {
    if (!policy || !larkGroup(event)) return event;
    const current = resolveAudience(this.store.db, { ...event, seq });
    return groupAccess(policy, current) === 'observe_only' ? null : current;
  }

  // Prepares an accepted line and routes it to the runtime. Runs on the
  // ingress queue.
  async deliver(event, inbound, { owner, mention, replyTo }, { context = true, batch } = {}) {
    const idleHint = event.chatId && event.replyRoute && this.liveness?.beforeInbound(event, inbound, {
      modelBusy: this.runtime.snapshot().work.turnInProgress,
    });
    // Bounded roster warm-up so formatInboundLine can resolve from= to a
    // display name. warm() never rejects and races an internal timeout, so a
    // slow or failing lark-cli only degrades the label back to the id stub.
    // A line whose Connector named its sender does not wait for it: the
    // ingress queue is shared by every chat. A document has no members to
    // list: its Connector names the commenter.
    if (event.source === 'lark' && event.chatId && event.chatType !== 'doc_comment') {
      const warming = this.roster?.warm(event.chatId);
      if (!event.senderName) await warming;
    }
    let policy = this.groupPolicy(event);
    event = this.admittedEvent(event, inbound.seq, policy);
    if (!event) return;
    let memory = {};
    if (this.recall && groupAccess(policy, event) !== 'external_redacted') {
      memory = await this.deliveryMemory(event, inbound.seq, { owner, ...recallScope(event, mention) });
      // Refresh after the async boundary, before attaching any private context.
      policy = this.groupPolicy(event);
      event = this.admittedEvent(event, inbound.seq, policy);
      if (!event) return;
    }
    const groupFacts = groupInputFacts(policy, event);
    if (groupFacts.groupReplyOnly) memory = {};
    if (event.chatType === 'group' && event.external == null) {
      event = { ...event, external: groupExternal(this.store.db, inbound.seq) };
    }
    const options = {
      ...(idleHint ?? {}),
      // How long only bots have been talking here: the model's cue to stop.
      ...(BOT_SENDERS.has(event.senderType)
        ? { botsSinceHuman: this.store.botsSincePerson(event.scopeKey, inbound.seq) } : {}),
    };
    const line = formatInboundLine(event, null, { ...groupFacts, ...options, owner, mention, replyTo });
    const hint = event.chatId ? this.taskHint?.(event, { owner, seq: inbound.seq }) ?? '' : '';
    const block = context ? scopeContext(this.store, event, inbound.seq, {
      padding: this.contextPadding, batch,
      reliableCompactionEvents: this.runtime.capabilities?.reliableCompactionEvents,
      isOwner: (message) => this.isOwner(message), canList: this.canListMessages(event), config: this.config,
    }) : '';
    this.route(eventDeliveryItem(event, inbound.seq, {
      ...groupFacts,
      ...groupTiming(event, options),
      text: [line, hint, block].filter(Boolean).join('\n'),
      ...memory,
    }),
      inputMeta(event, { owner, mention }));
  }

  async deliveryMemory(event, seq, scope) {
    let candidates;
    const { recall, skills, preferences } = await this.recall.forEventResult(event, {
      ...scope, report: (attached) => { candidates = attached; },
    });
    const onAttached = (ownerShown, senderShown) => this.recordAttachedMemory(event, seq, {
      ...candidates,
      ownerFiles: ownerShown ? candidates.ownerFiles : 0,
      senderFiles: senderShown ? candidates.senderFiles : 0,
    });
    return {
      ...(recall ? { recall } : {}),
      ...(preferences ? { preferences } : {}),
      ...(candidates ? { onAttached } : {}),
      ...(skills ? { skills } : {}),
    };
  }

  // The receiving runtime may never have seen these inputs. Restore standing
  // preferences without repeating search, Skills, group padding or wake logic.
  async resumeItem(row) {
    const policy = this.groupPolicy(row);
    const event = this.admittedEvent(row, row.seq, policy);
    if (!event) return null;
    const { item, meta } = this.redelivery(event, { seq: row.seq, undecided: false }, policy);
    if (!this.recall || item.groupReplyOnly) return item;
    let memory;
    try {
      memory = await this.deliveryMemory(event, row.seq, {
        owner: meta.owner, sender: recallScope(event, meta.mention).sender, search: false, skills: false,
      });
    } catch {
      this.logger.warn('runtime_switch_preferences_failed', { seq: row.seq });
    }
    return this.recheckResumeItem(event, { ...item, ...memory });
  }

  // A backend can return an input with only its seq identifying the audience.
  // Reuse the persisted connector event without starting another recall.
  recheckQueuedItem(item, meta) {
    if (item.seq == null || (item.chatType && item.chatType !== 'group')) return item;
    const policy = this.config.governance;
    if (!policy && !this.wasReplyOnly(item)) return item;
    const row = this.store.inboundBySeq(item.seq);
    if (!row) return null;
    return this.recheckResumeItem(row, item, meta, policy);
  }

  recheckResumeItem(row, item, meta, policy = this.groupPolicy(row)) {
    const event = this.admittedEvent(row, row.seq, policy);
    if (!event) return null;
    if (!larkGroup(event) || (!this.wasReplyOnly(item)
        && groupAccess(policy, event) !== 'external_redacted')) return item;
    // Do not forward a previous turn's preferences, recall, skills, callbacks
    // or appended context across an audience boundary.
    const next = this.redelivery(event, { ...groupHints(item, meta), seq: row.seq }, policy);
    if (!next) return null;
    if (item.receiptId != null) next.item.receiptId = item.receiptId;
    return next.item;
  }

  wasReplyOnly(item) {
    return item.groupReplyOnly || legacyGroupHeader(item).includes(' chat_type=group group_delegation=denied ');
  }

  // What recall attached to a line, for the console's memory page. Nothing was
  // attached and nothing searched: nothing to record.
  recordAttachedMemory(event, seq, attached) {
    if (!attached.ownerFiles && !attached.senderFiles && attached.search === 'off' && !(attached.skills?.length)) return;
    const found = { hits: `搜到 ${attached.hits.length} 条`, none: '搜索没有命中', timeout: '搜索超时', failed: '搜索失败' }[attached.search];
    this.recordActivity('memory.attached', {
      conversationKey: event.conversationKey,
      inboundSeq: seq,
      summary: [
        attached.ownerFiles ? `主人偏好 ${attached.ownerFiles} 个文件` : null,
        attached.senderFiles ? `发送者偏好 ${attached.senderFiles} 个文件` : null,
        attached.skills?.length ? `Skill ${attached.skills.length} 个` : null,
        found,
      ].filter(Boolean).join('，'),
      metadata: { ...attached, from: event.senderId || event.senderName ? senderLabel(event) : null },
    });
  }

  // Every input line's way to the runtime: the inbox scheduler's inbox, or
  // the legacy group burst. A runtime that cannot read the inbox (no Core
  // tools) gets inputs the legacy way, after anything still waiting there.
  route(item, meta) {
    if (this.inbox?.usable()) {
      this.inbox.add(item, meta);
      return;
    }
    this.inbox?.drain();
    this.groupBurst.route(item);
  }

  // A line the Core composed about an accepted chat event (what an approval
  // card actually did), for the runtime in that event's chat. It reports on an
  // inbound rather than being one, so it carries no seq.
  deliverNote(event, content) {
    return this.enqueueIngress(async () => {
      const owner = this.isOwner(event);
      this.route(eventDeliveryItem(event, null, {
        text: formatInboundLine({ ...event, content }, null, { owner, replyTo: { kind: 'me' } }),
      }), inputMeta(event, { owner }));
    });
  }

  // Shows an accepted line again, tagged undecided=1, after a turn ended with
  // neither a delivery nor stay_silent for it. Same event= (still a valid
  // decision_id) and original seq: it never moves the fence or counts as a new
  // input, but lets the next turn end settle it until the reminder limit. A
  // line a loop-stopped turn left behind uses the same seq mechanics, with the
  // tag only where the policy explains it. Resolves false, showing nothing,
  // for a reminder whose input was decided while it waited behind other
  // inputs, and when the daemon is stopping.
  redeliverUndecided(row, { seq = null, undecided = true } = {}) {
    return this.enqueueIngress(async () => {
      if (undecided && this.store.decisionOutcome(row.seq)) return false;
      const policy = this.groupPolicy(row);
      const event = this.admittedEvent(row, row.seq, policy);
      if (!event) return false;
      const { item, meta } = this.redelivery(event, { seq, undecided }, policy);
      this.route(item, meta);
      return true;
    });
  }

  // An accepted line shown again, as redeliverUndecided routes it; a runtime
  // switch hands these to its target itself (AgentRuntime._resumeCut).
  redelivery(row, { seq = null, undecided = true, idleForMs, botsSinceHuman } = {}, policy = this.groupPolicy(row)) {
    const owner = this.isOwner(row);
    const mention = this.mentionTarget(row);
    const groupFacts = groupInputFacts(policy, row);
    const options = { undecided, idleForMs, botsSinceHuman };
    return {
      item: eventDeliveryItem(row, seq, {
        ...groupFacts,
        ...groupTiming(row, options),
        text: formatInboundLine(row, null, {
          ...groupFacts,
          ...options,
          owner,
          mention,
          replyTo: row.messageType === 'card_action' ? { kind: 'me' } : resolveReplyTarget(this.store, row),
        }),
      }),
      meta: { ...inputMeta(row, { owner, mention }), undecided },
    };
  }

  // A slash command and every later accepted message share one global order.
  // Slow model discovery and two-phase runtime catch-up therefore cannot let a
  // following message slip into the old runtime.
  enqueueIngress(action) {
    this.pendingIngress += 1;
    const run = this.ingressBarrier.then(async () => {
      if (!this.isStopping()) return await action();
      return false;
    }).finally(() => { this.pendingIngress -= 1; });
    this.ingressBarrier = run.catch((error) => {
      this.logger.error('ingress_barrier_action_failed', { error: safeError(error) });
    });
    return run;
  }

  // Hand every already-arrived group batch to the current runtime, e.g. before
  // a /runtime or /new control action can overtake it.
  flushBufferedIngress() {
    return this.groupBurst.flushAll();
  }

  // The runtime became idle: give buffered group bursts a chance to claim it.
  onAvailable() {
    this.groupBurst.onAvailable();
    this.inbox?.onAvailable();
  }

  stop() {
    this.listen?.stop();
    this.groupBurst.stop();
    this.inbox?.stop();
  }
}
