// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { timerSend, negativeReceipt } from '../connectors/operations.mjs';
import { once } from 'node:events';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { spawn } from '../platform/index.mjs';
import { sanitizeNonArkChildEnv, terminateProcessTree } from '../process-utils.mjs';
import { safeError } from '../logger.mjs';
import { applyDwsEnv } from '../dws-env.mjs';
import { preparePrivateDirectory } from '../private-temp.mjs';
import { validDirectRoute } from './direct.mjs';
import { dingTalkIdValue, DWS_DIRECT } from './ids.mjs';

export const DWS_EVENT = 'user_im_message_receive_group';
export const DWS_ALL_GROUPS = 'user_im_message_receive_group_all';
const START_TIMEOUT_MS = 60_000;
const HEALTH_CHECK_MS = 30_000;
const DOWN_LIMIT_MS = 60_000;
// The shared ConnectorProcess gives pause/stop requests five seconds.
const STOP_TIMEOUT_MS = 3_800;
const STOP_COMMAND_TIMEOUT_MS = 1_200;
const STOP_TERM_MS = 1_500;
const STOP_KILL_MS = 3_200;
const DIRECT_START_QUEUE_LIMIT = 64;
const DIRECT_START_QUEUE_BYTES = 512 * 1024;

function dwsEnv(config) {
  return applyDwsEnv(sanitizeNonArkChildEnv(process.env), {
    configDir: config.configDir, auditDir: config.auditDir,
  });
}

async function runDwsJson(registry, config, args, { timeoutMs, cwd, input, operation }) {
  const result = await registry.run(config.cliBin, ['--profile', config.profile, ...args, '--format', 'json'],
    { timeoutMs, cwd, input, env: dwsEnv(config) });
  if (result.timedOut) throw new Error(`DingTalk DWS ${operation} timed out`);
  if (result.code !== 0) {
    const detail = operation === 'query' ? '' : safeError(result.stderr?.trim() ?? '');
    throw new Error(`DingTalk DWS ${operation} failed (exit ${result.code})${detail ? `: ${detail}` : ''}`);
  }
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch {
    throw new Error(`DingTalk DWS ${operation} returned invalid JSON`);
  }
  if (timerSend.getStore()) {
    // Only an unfinished file task may still be polled, never re-sent.
    const receipt = parsed?.sendReceipt ?? parsed;
    const polling = (args.includes('--file') || args.includes('+messages-query-send-status'))
      && !receipt?.messageRef?.openMessageId;
    if (result.stdoutTruncated || negativeReceipt(parsed, polling) || negativeReceipt(parsed?.data, polling)
      || negativeReceipt(parsed?.sendReceipt, polling) || negativeReceipt(receipt?.messageRef)) {
      throw new Error('Conflicting DWS response.');
    }
  }
  return parsed;
}

export async function queryDws(registry, config, args, timeoutMs, cwd) {
  const page = await runDwsJson(registry, config, ['chat', ...args], { timeoutMs, cwd, operation: 'query' });
  if (!page || typeof page !== 'object' || Array.isArray(page)) {
    throw new Error('DingTalk DWS query returned an invalid response object');
  }
  if (page.error || page.success === false) throw new Error('DingTalk DWS query failed');
  return page;
}

function dwsMediaMessage(page, group, message) {
  const found = page.messages?.find(item => item.messageId === message);
  if (!found) throw new Error('DingTalk attachment message was not found');
  if (found.conversationId !== group) throw new Error('DingTalk attachment belongs to another group');
  return found;
}

export async function downloadDwsMedia(registry, config, { group, message, tempDir, timeoutMs }) {
  const args = ['+messages-mget', '--msg-ids', message, '--no-reactions', '--no-threads'];
  const deadline = Date.now() + timeoutMs;
  // The lookup has no group selector. Check the message before downloading.
  const lookup = dwsMediaMessage(await queryDws(registry, config, args, timeoutMs), group, message);
  const ids = new Set((lookup.resourceRefs ?? []).filter(ref => ref.resourceIdType === 'fileId')
    .map(ref => ref.resourceId));
  if (!ids.size) throw new Error('DingTalk message has no downloadable file');
  const root = preparePrivateDirectory(tempDir);
  const directory = await mkdtemp(path.join(preparePrivateDirectory(path.join(root, 'dingtalk-media')), 'download-'));
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('DingTalk DWS download timed out before download started');
    const page = await queryDws(registry, config, [...args, '--download-resources', '--output-dir', './files'],
      remaining, directory);
    // Assert that the second lookup still identifies the requested group/message.
    // Ledger entries may omit messageId for fileId, so the checks are independent.
    dwsMediaMessage(page, group, message);
    const ledger = page.resourceDownloads;
    if (!ledger?.ok || ledger.failedCount || ledger.partial) throw new Error('DingTalk DWS attachment download failed');
    const media = [];
    const output = await realpath(path.join(directory, 'files'));
    for (const entry of ledger.downloads) {
      // DWS may omit the ledger message ID for a fileId. The resource still
      // has to match the refs from the verified message lookup.
      if (entry.messageId && entry.messageId !== message) {
        throw new Error('DingTalk download returned a resource from another message');
      }
      if (!ids.delete(entry.resourceId)) continue;
      const saved = path.resolve(directory, entry.localPath);
      const stat = await lstat(saved);
      if (!stat.isFile() || path.dirname(await realpath(saved)) !== output || stat.size !== entry.sizeBytes) {
        throw new Error('DingTalk download did not return a complete local file');
      }
      const name = path.basename(saved);
      media.push({ path: saved, name, kind: 'file',
        mime_type: path.extname(name).toLowerCase() === '.pdf' ? 'application/pdf' : 'application/octet-stream',
        size: stat.size });
    }
    if (ids.size) throw new Error('DingTalk DWS attachment download was incomplete');
    return { media };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function checkDws(registry, config) {
  const status = await runDwsJson(registry, config, ['auth', 'status'],
    { timeoutMs: 15_000, operation: 'authorization check' });
  if (status?.authenticated !== true) throw new Error('DingTalk DWS profile is unauthorized');
}

export class DwsSubscription {
  constructor(registry, config, logger, onEvent, onFailure, onHealthy = () => {}) {
    Object.assign(this, { registry, config, logger, onEvent, onFailure, onHealthy });
    this.children = new Map();
    this.ended = false;
  }

  start(groups) {
    this.startTargets(this.config.allGroups ? [null] : groups);
  }

  startDirect(peer) {
    if (this.config.sendAs !== 'user' || !dingTalkIdValue(peer) || peer === this.config.selfOpenId ||
        peer !== this.config.directPeerOpenId) throw new Error('Invalid DingTalk direct peer');
    this.startTargets([null], peer);
  }

  get ready() {
    return !this.ended && !this.downSince && this.children.size > 0 &&
      [...this.children.values()].every(entry => entry.subscription);
  }

  startTargets(targets, peer) {
    if (this.healthTimer || this.ended) throw new Error('DingTalk already subscribed');
    this.directPeer = peer;
    for (const target of targets) this.subscribe(target);
    this.healthTimer = setInterval(() => {
      if (this.checking || this.ended) return;
      this.checking = true;
      void this.checkTransport().finally(() => { this.checking = false; });
    }, HEALTH_CHECK_MS);
    this.healthTimer.unref();
  }

  async checkTransport() {
    const ready = [...this.children.values()].flatMap(({ subscription }) => subscription ? [subscription] : []);
    if (!ready.length) return;
    const { allGroups } = this.config;
    const event = this.directPeer ? DWS_DIRECT : allGroups ? DWS_ALL_GROUPS : DWS_EVENT;
    let healthy = false;
    try {
      const status = await runDwsJson(this.registry, this.config,
        ['event', 'status', '--event', event], { timeoutMs: 12_000, operation: 'event status' });
      const live = status?.bus?.live;
      // Connected and idle both indicate a live source with no traffic requirement.
      if (live && (!live.bus || !Array.isArray(live.consumers) || typeof live.source_state?.state !== 'string')) {
        throw new Error('DWS status returned an invalid live transport shape');
      }
      healthy = ['connected', 'idle'].includes(live?.source_state?.state) && ready.every(({ busPID, id }) =>
        live.bus.pid === busPID && live.consumers.some((consumer) => consumer.subscribe_id === id));
    } catch (error) {
      this.logger.warn('dingtalk_dws_status_unavailable', { error: safeError(error) });
    }
    if (this.ended) return;
    if (healthy) {
      this.downSince = null;
      if (ready.length === this.children.size) this.onHealthy();
      return;
    }
    this.downSince ??= Date.now();
    if (Date.now() - this.downSince >= DOWN_LIMIT_MS) this.fail('DingTalk DWS transport stayed unavailable');
  }

  subscribe(group) {
    const { cliBin, profile } = this.config;
    const event = this.directPeer ? DWS_DIRECT : group === null ? DWS_ALL_GROUPS : DWS_EVENT;
    const target = this.directPeer ? ['--open-dingtalk-id', this.directPeer] : group === null ? [] : ['--group', group];
    const child = this.registry.register(spawn(cliBin, [
      '--profile', profile, 'event', 'consume', event,
      ...target, '--flatten', '-f', 'ndjson', '--ttl', '0',
    ], { env: dwsEnv(this.config), detached: this.registry.detached, stdio: ['pipe', 'pipe', 'pipe'] }));
    const entry = { timer: setTimeout(() => this.fail('DingTalk DWS subscription did not become ready'), START_TIMEOUT_MS) };
    entry.timer.unref();
    this.children.set(child, entry);
    let startupLines = [], startupBytes = 0;
    const emitLine = (line) => {
      let raw;
      try {
        raw = JSON.parse(line);
      } catch {
        this.logger.warn('dingtalk_dws_event_rejected');
        return;
      }
      this.onEvent(raw, group ?? raw?.conversation_id, entry.subscription?.id);
    };
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (this.ended || !line.startsWith(`[event] ready event_key=${event} `)) return;
      const match = / bus_pid=(\d+) subscribe_id=(\S+)/.exec(line);
      if (!match) return;
      entry.subscription = { busPID: Number(match[1]), id: match[2] };
      clearTimeout(entry.timer);
      this.logger.info(this.directPeer ? 'dingtalk_direct_subscription_ready' : 'dingtalk_dws_subscription_ready');
      // stdout and stderr can be observed in either order. Queued events
      // pass through the same route and identity checks as subsequent events.
      const pending = startupLines;
      startupLines = [];
      startupBytes = 0;
      for (const queued of pending) {
        if (this.ended) break;
        emitLine(queued);
      }
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.ended || !line.trim()) return;
      if (this.directPeer && !entry.subscription) {
        const bytes = Buffer.byteLength(line);
        if (startupLines.length >= DIRECT_START_QUEUE_LIMIT ||
            startupBytes + bytes > DIRECT_START_QUEUE_BYTES) {
          this.fail('DingTalk direct subscription startup buffer overflowed');
          return;
        }
        startupLines.push(line);
        startupBytes += bytes;
        return;
      }
      emitLine(line);
    });
    child.stdin.on('error', () => {});
    child.once('error', (error) => this.fail(`DingTalk DWS process could not start: ${safeError(error)}`));
    child.once('close', () => {
      clearTimeout(entry.timer);
      this.children.delete(child);
      this.fail('DingTalk DWS subscription process exited');
    });
  }

  fail(reason) {
    if (this.ended) return;
    this.logger.warn('dingtalk_dws_subscription_failed', { reason });
    const exit = { code: 1, signal: null, stderr: reason };
    void this.stop().then(
      () => this.onFailure(exit),
      (error) => this.onFailure({ ...exit, stderr: `${reason}; ${safeError(error)}` }, true),
    );
  }

  stop() {
    return this.stopping ??= this.close();
  }

  async close() {
    this.ended = true;
    clearInterval(this.healthTimer);
    const results = await Promise.allSettled([...this.children].map(async ([child, entry]) => {
      clearTimeout(entry.timer);
      const deadline = AbortSignal.timeout(STOP_TIMEOUT_MS);
      const terminate = setTimeout(() => terminateProcessTree(child, 'SIGTERM'), STOP_TERM_MS);
      // Last-resort only for a stuck local process, after targeted stop/EOF/TERM.
      const kill = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), STOP_KILL_MS);
      try {
        const closed = once(child, 'close', { signal: deadline });
        const graceful = (async () => {
          if (entry.subscription?.id && child.exitCode === null) {
            try {
              const { cliBin, profile } = this.config;
              const stopping = this.registry.run(cliBin, ['--profile', profile, 'event', 'stop', entry.subscription.id, '--yes'],
                { timeoutMs: STOP_COMMAND_TIMEOUT_MS, env: dwsEnv(this.config) });
              // Registry timeout signals the subprocess; do not let a stuck
              // stop command itself keep the subscription close pending.
              await Promise.race([stopping, delay(STOP_COMMAND_TIMEOUT_MS)]);
            } catch (error) {
              this.logger.warn('dingtalk_dws_stop_command_failed', { error: safeError(error) });
            }
          }
          child.stdin.end();
        })();
        await Promise.all([closed, graceful]);
      } catch (error) {
        if (!deadline.aborted) throw error;
        // A descendant can hold the pipes open after the consumer exits.
        // Release our handles but report that teardown could not be confirmed.
        child.stdout.destroy();
        child.stderr.destroy();
        throw new Error('DingTalk DWS consumer did not close before the stop deadline');
      } finally {
        clearTimeout(terminate);
        clearTimeout(kill);
      }
    }));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

// The CLI uploads local images a proactive Markdown body refers to. A path the
// model wrote but no file backs would fail the whole send, so local references
// travel as their alt text; remote links need no upload and stay as written.
const INLINE_IMAGE = /!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t]+"[^"]*")?\s*\)/g;
const REMOTE_IMAGE = /^(?:https?:\/\/|mediaid:.)|^[@$][^/\\]+$/i;

export function markdownForDws(text) {
  return text.replace(INLINE_IMAGE, (whole, alt, angleTarget, target) =>
    REMOTE_IMAGE.test(angleTarget ?? target) ? whole : alt);
}

// Reuse the Core action's idempotency key and the CLI's delivery receipt.
// A failed or uncertain send is handed back to the existing Core Outbox.
export async function sendDws(registry, config, { group, message, text, file, key, cwd, timeoutMs }) {
  const command = message ? '+messages-reply' : '+messages-send';
  const bodyArgs = message ? ['--message-id', message, '--content', '-', '--body-stdin']
    : file ? ['--file', path.basename(file)] : ['--markdown', '-', '--body-stdin'];
  const body = file ? undefined : message ? text : markdownForDws(text);
  const args = ['chat', command, '--as', 'user', '--group', group,
    ...bodyArgs, ...(file ? [] : ['--idempotency-key', key, '--wait-delivery']), '--yes'];
  const deadline = Date.now() + timeoutMs;
  const output = await runDwsJson(registry, config, args, {
    cwd: file ? path.dirname(file) : cwd, timeoutMs, input: body, operation: 'send (delivery unconfirmed)',
  });
  if (file) {
    return confirmFileDelivery(registry, config, group, output, deadline);
  }
  const response = output?.data ?? output;
  const id = response?.openMessageId ?? response?.messageId;
  if (timerSend.getStore() && [response?.openConversationId, response?.conversationId]
    .some(address => address != null && address !== group)) throw new Error('DingTalk receipt names another group.');
  if (response?.deliveryStatus !== 'delivered' || !id) throw new Error('DingTalk DWS did not confirm delivery');
  return id;
}

function directReceiptMessages(page) {
  // DWS 1.0.70 list-by-ids preserves the projected collection location.
  // The unified success output wraps the same projection in data.
  const payload = page?.ok === true && page.outcome === 'success' ? page.data : page;
  if (!payload || page?.ok === false) return [];
  const lists = [payload.messages, payload.result?.messages, payload.result].filter(Array.isArray);
  // Never choose between ambiguous collections when confirming private delivery.
  return lists.length === 1 ? lists[0] : [];
}

export async function sendDwsDirect(registry, config, { route, text, key, cwd, timeoutMs }) {
  if (!validDirectRoute(route) || config.sendAs !== 'user' || route.peerOpenId !== config.directPeerOpenId ||
      route.selfOpenId !== config.selfOpenId || route.tenantId !== config.tenantId ||
      route.conversationId !== config.directConversationId ||
      typeof key !== 'string' || !key.trim() || typeof text !== 'string' || !text.trim()) {
    throw new Error('DingTalk private route is not authorized');
  }
  const deadline = Date.now() + timeoutMs;
  const result = await runDwsJson(registry, config, ['chat', '+messages-send', '--as', 'user',
    '--open-dingtalk-id', route.peerOpenId, '--markdown', '-', '--body-stdin', '--idempotency-key', key,
    '--wait-delivery', '--yes'], { cwd, timeoutMs, input: markdownForDws(text), operation: 'direct send (delivery unconfirmed)' });
  const response = result?.data ?? result;
  const id = response?.openMessageId ?? response?.messageId;
  // v1.0.70 wait-delivery uses conversationId. Retain the existing
  // openConversationId compatibility path, but never ignore a contradiction.
  const addresses = [response?.conversationId, response?.openConversationId]
    .filter(value => value != null && value !== '');
  if (response?.deliveryStatus !== 'delivered' || !dingTalkIdValue(id) ||
      addresses.some(address => address !== route.conversationId)) {
    throw new Error('DingTalk DWS did not confirm private delivery');
  }
  if (!addresses.length) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('DingTalk private delivery could not be verified before the deadline; do not resend');
    const page = await queryDws(registry, config, ['message', 'list-by-ids', '--msg-ids', id], Math.min(remaining, 3500));
    const matches = directReceiptMessages(page).filter(row => row?.openMessageId === id &&
      row.openConversationId === route.conversationId && row.senderOpenDingTalkId === route.selfOpenId);
    if (matches.length !== 1) throw new Error('DingTalk DWS did not confirm the private conversation');
  }
  return id;
}

// Older shortcuts omit the task or status in the query response. When
// present, both the shortcut and its underlying result must agree.
function checkFileReceipt(output, ref, taskId, group) {
  const polling = !ref?.openMessageId;
  const parts = [output, output?.data, output?.result, output?.sendReceipt, output?.sendReceipt?.result].filter(Boolean);
  for (const part of [...parts, ...parts.map(p => p.messageRef).filter(Boolean)]) {
    if (negativeReceipt(part, polling)
      || [part.openTaskId, part.taskId].some(id => id != null && id !== taskId)
      || [part.openConversationId, part.conversationId].some(id => id != null && id !== group)
      || (part.openMessageId != null && part.openMessageId !== ref?.openMessageId)
      || (!polling && part.readyForMessageActions === false)) {
      throw new Error('Conflicting DWS file receipt.');
    }
    for (const value of [part.sendStatus, part.deliveryStatus]) {
      if (value == null) continue;
      const state = String(value).trim().toLowerCase();
      if (polling && ['pending', 'queued', 'sending', 'processing'].includes(state)) continue;
      if (!['success', 'succeeded', 'sent', 'delivered', 'completed'].includes(state)) {
        throw new Error('Conflicting DWS file delivery status.');
      }
    }
  }
}

// DWS wait-delivery supports text only. Poll the existing file send task
// without repeating the upload or sending a second message.
async function confirmFileDelivery(registry, config, group, output, deadline) {
  let receipt = output?.sendReceipt;
  const taskId = receipt?.openTaskId;
  if (timerSend.getStore()) checkFileReceipt(output, receipt?.messageRef, taskId, group);
  for (;;) {
    const reference = receipt?.messageRef;
    if (reference?.openConversationId && reference.openConversationId !== group) {
      throw new Error('DingTalk DWS file receipt belongs to another group; delivery is uncertain');
    }
    if (reference?.openConversationId === group && reference.openMessageId) return reference.openMessageId;
    const remaining = deadline - Date.now();
    if (!taskId || remaining <= 0) break;
    receipt = await queryDws(registry, config,
      ['+messages-query-send-status', '--open-task-id', taskId], remaining);
    if (timerSend.getStore()) checkFileReceipt(receipt, receipt?.messageRef, taskId, group);
    // The shortcut exposes sendStatus in the underlying result, not a stable
    // status === PENDING contract. Poll the same task until we have its ID.
    if (!receipt?.messageRef?.openConversationId || !receipt.messageRef.openMessageId) {
      await delay(Math.min(1_000, Math.max(0, deadline - Date.now())));
    }
  }
  throw new Error('DingTalk DWS did not confirm file delivery; outcome is uncertain, do not resend');
}
