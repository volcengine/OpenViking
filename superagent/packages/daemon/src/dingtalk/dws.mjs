// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { once } from 'node:events';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { spawn } from '../platform/index.mjs';
import { sanitizeNonArkChildEnv, terminateProcessTree } from '../process-utils.mjs';
import { safeError } from '../logger.mjs';
import { preparePrivateDirectory } from '../private-temp.mjs';

export const DWS_EVENT = 'user_im_message_receive_group';
export const DWS_ALL_GROUPS = 'user_im_message_receive_group_all';
const START_TIMEOUT_MS = 60_000;
const HEALTH_CHECK_MS = 30_000;
const DOWN_LIMIT_MS = 60_000;
// The shared ConnectorProcess gives pause/stop requests five seconds.
const STOP_TIMEOUT_MS = 3_800;
const STOP_COMMAND_TIMEOUT_MS = 1_200;

function dwsEnv({ configDir }) {
  const env = sanitizeNonArkChildEnv(process.env);
  // Do not inherit a different instance's DWS credential directories.
  for (const key of Object.keys(env)) {
    if (/^DWS_(CONFIG|KEYCHAIN)_DIR$/i.test(key)) delete env[key];
  }
  if (configDir) {
    env.DWS_CONFIG_DIR = configDir;
    env.DWS_KEYCHAIN_DIR = path.join(configDir, 'keychain');
  }
  env.DWS_NO_UPDATE_CHECK = '1';
  return env;
}

export async function queryDws(registry, { cliBin, profile, configDir }, args, timeoutMs, cwd) {
  const { code, stdout, timedOut } = await registry.run(cliBin,
    ['--profile', profile, 'chat', ...args, '--format', 'json'],
    { timeoutMs, cwd, env: dwsEnv({ configDir }) });
  if (timedOut) throw new Error('DingTalk DWS query timed out');
  if (code !== 0) throw new Error(`DingTalk DWS query failed (exit ${code})`);
  let page;
  try {
    page = JSON.parse(stdout);
  } catch {
    throw new Error('DingTalk DWS query returned invalid JSON');
  }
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

export async function checkDws(registry, { cliBin, profile, configDir }) {
  const { code, stdout, stderr, timedOut } = await registry.run(cliBin,
    ['--profile', profile, 'auth', 'status', '--format', 'json'], { timeoutMs: 15_000, env: dwsEnv({ configDir }) });
  if (timedOut) throw new Error('DingTalk DWS authorization check timed out');
  if (code !== 0) throw new Error(`DingTalk DWS authorization check failed (exit ${code}): ${safeError(stderr.trim())}`);
  let status;
  try {
    status = JSON.parse(stdout);
  } catch {
    throw new Error('DingTalk DWS authorization check returned invalid JSON');
  }
  if (status?.authenticated !== true) throw new Error('DingTalk DWS profile is unauthorized');
}

export class DwsSubscription {
  constructor(registry, config, logger, onEvent, onFailure, onHealthy = () => {}) {
    Object.assign(this, { registry, config, logger, onEvent, onFailure, onHealthy });
    this.children = new Map();
    this.ended = false;
  }

  start(groups) {
    if (this.config.allGroups) this.subscribe(null);
    else for (const group of groups) this.subscribe(group);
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
    const { cliBin, profile, allGroups } = this.config;
    const event = allGroups ? DWS_ALL_GROUPS : DWS_EVENT;
    let healthy = false;
    try {
      const result = await this.registry.run(cliBin, [
        '--profile', profile, 'event', 'status', '--event', event, '--format', 'json',
      ], { timeoutMs: 12_000, env: dwsEnv(this.config) });
      if (result.code !== 0 || result.timedOut) {
        throw new Error(result.timedOut ? 'DWS status timed out' : `DWS status exited ${result.code}`);
      }
      const live = JSON.parse(result.stdout)?.bus?.live;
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
    const event = group === null ? DWS_ALL_GROUPS : DWS_EVENT;
    const child = this.registry.register(spawn(cliBin, [
      '--profile', profile, 'event', 'consume', event,
      ...(group === null ? [] : ['--group', group]), '--flatten', '-f', 'ndjson', '--ttl', '0',
    ], { env: dwsEnv(this.config), detached: this.registry.detached, stdio: ['pipe', 'pipe', 'pipe'] }));
    const entry = { timer: setTimeout(() => this.fail('DingTalk DWS subscription did not become ready'), START_TIMEOUT_MS) };
    entry.timer.unref();
    this.children.set(child, entry);
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (this.ended || !line.startsWith(`[event] ready event_key=${event} `)) return;
      const match = / bus_pid=(\d+) subscribe_id=(\S+)/.exec(line);
      if (!match) return;
      entry.subscription = { busPID: Number(match[1]), id: match[2] };
      clearTimeout(entry.timer);
      this.logger.info('dingtalk_dws_subscription_ready');
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.ended || !line.trim()) return;
      let raw;
      try {
        raw = JSON.parse(line);
      } catch {
        this.logger.warn('dingtalk_dws_event_rejected');
        return;
      }
      this.onEvent(raw, group ?? raw?.conversation_id);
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
      const terminate = setTimeout(() => terminateProcessTree(child, 'SIGTERM'), 1_500);
      // Last-resort only for a stuck local process, after targeted stop/EOF/TERM.
      const kill = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), 3_200);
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
export async function sendDws(registry, { cliBin, profile, configDir }, { group, message, text, file, key, cwd, timeoutMs }) {
  const command = message ? '+messages-reply' : '+messages-send';
  const bodyArgs = message ? ['--message-id', message, '--content', '-', '--body-stdin']
    : file ? ['--file', path.basename(file)] : ['--markdown', '-', '--body-stdin'];
  const body = file ? undefined : message ? text : markdownForDws(text);
  const args = ['--profile', profile, 'chat', command, '--as', 'user', '--group', group,
    ...bodyArgs, ...(file ? [] : ['--idempotency-key', key, '--wait-delivery']), '--yes', '--format', 'json'];
  const deadline = Date.now() + timeoutMs;
  const result = await registry.run(cliBin, args, {
    cwd: file ? path.dirname(file) : cwd, timeoutMs, input: body, env: dwsEnv({ configDir }),
  });
  if (result.timedOut) throw new Error('DingTalk DWS send timed out before confirming delivery');
  if (result.code !== 0) {
    const detail = safeError(result.stderr.trim());
    throw new Error(`DingTalk DWS did not confirm delivery (exit ${result.code})${detail ? `: ${detail}` : ''}`);
  }
  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    throw new Error('DingTalk DWS send returned invalid receipt JSON');
  }
  if (file) {
    return confirmFileDelivery(registry, { cliBin, profile, configDir }, group, output.sendReceipt, deadline);
  }
  const response = output?.data ?? output;
  const id = response?.openMessageId ?? response?.messageId;
  if (response?.deliveryStatus !== 'delivered' || !id) throw new Error('DingTalk DWS did not confirm delivery');
  return id;
}

// DWS wait-delivery supports text only. Poll the existing file send task
// without repeating the upload or sending a second message.
async function confirmFileDelivery(registry, config, group, receipt, deadline) {
  const taskId = receipt?.openTaskId;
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
    // The shortcut exposes sendStatus in the underlying result, not a stable
    // status === PENDING contract. Poll the same task until we have its ID.
    if (!receipt?.messageRef?.openConversationId || !receipt.messageRef.openMessageId) {
      await delay(Math.min(1_000, Math.max(0, deadline - Date.now())));
    }
  }
  throw new Error('DingTalk DWS did not confirm file delivery; outcome is uncertain, do not resend');
}
