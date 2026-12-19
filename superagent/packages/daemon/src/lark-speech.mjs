// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { privateRegularFile } from './config.mjs';
import { probeVoiceDurationMs } from './lark-audio.mjs';
import { prunePrivateMedia } from './media-retention.mjs';
import { assertPrivateDirectory, preparePrivateDirectory } from './private-temp.mjs';
import * as volc from './volc-speech.mjs';

const TTL = 15 * 60_000;
const ROOT = '.ov-voice';
const OPUS = /^voice-[a-f0-9-]{36}\.opus$/;
const INPUT = /^asr-[a-zA-Z0-9]{6}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function loadSpeech(config, connectors, logger) {
  if (!config.dataDir) return null;
  const file = path.join(config.dataDir, 'voice.json');
  if (!fs.existsSync(file)) return null;
  try {
    const { apiKey, voiceId, resourceId = 'volc.seedasr.sauc.duration' } =
      JSON.parse(fs.readFileSync(privateRegularFile(file, 'voice.json'), 'utf8'));
    if (typeof apiKey !== 'string' || !apiKey.trim() || /\s/.test(apiKey)
      || typeof voiceId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(voiceId)
      || !['volc.seedasr.sauc.duration', 'volc.seedasr.sauc.concurrent'].includes(resourceId)) throw new Error();
    return new LarkSpeech(config, connectors, { apiKey, voiceId, resourceId }, logger);
  } catch {
    logger.warn('voice_disabled_invalid_private_config');
    return null;
  }
}

export function speechEligible(event) {
  return Boolean(event && event.source === 'lark' && event.chatId && !event.external
    && (event.chatType === 'p2p' || event.chatType === 'group')
    && event.kind === 'message.created' && event.senderType === 'user'
    && event.senderId && event.messageId);
}

export function voiceKey(event) {
  if (!speechEligible(event) || event.messageType !== 'audio') return null;
  return /^\[audio file_key=([A-Za-z0-9_-]{8,256})(?: file_name=[^\]]*)?\]$/.exec(event.content)?.[1] ?? null;
}

export class LarkSpeech {
  constructor(config, connectors, settings, logger, provider = volc) {
    Object.assign(this, { config, connectors, settings, logger, provider });
    this.root = path.join(config.workspace, ROOT);
    this.reads = new Map();
    this.writes = new Map();
    this.sweep();
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    this.reads.clear();
    this.writes.clear();
  }

  snapshotRoot(file) {
    if (!file?.startsWith(ROOT + '/out/')) return this.config.tempDir;
    preparePrivateDirectory(this.config.tempDir);
    return preparePrivateDirectory(path.join(this.config.tempDir, 'voice-upload'));
  }

  sweep(now = Date.now()) {
    for (const map of [this.reads, this.writes]) {
      for (const [key, entry] of map) if (entry.expires <= now) map.delete(key);
    }
    const roots = [
      [this.config.tempDir, 'voice-in', INPUT, true],
      [path.join(this.config.tempDir, 'voice-upload'), 'outbox', /^upload-[a-zA-Z0-9]{6}$/, true],
      [this.root, 'out', OPUS, false],
    ];
    for (const [root, child, pattern, directories] of roots) {
      try { prunePrivateMedia(root, child, pattern, { retentionMs: TTL, now, directories }); }
      catch { this.logger.warn('voice_prune_failed'); }
    }
  }

  // A short-lived promise joins the automatic download and explicit tool
  // reads. A failure is not cached. Never store the transcript in a sidecar.
  once(map, key, operation) {
    const hit = map.get(key);
    if (hit && hit.expires > Date.now()) return hit.promise;
    if (map.size >= 64) throw new Error('Voice cache full');
    const entry = { expires: Date.now() + TTL };
    entry.promise = operation().then(result => {
      entry.result = result;
      return result;
    }).catch(error => {
      map.delete(key);
      throw error;
    });
    map.set(key, entry);
    return entry.promise;
  }

  async read(event) {
    const key = voiceKey(event);
    if (!key) throw new Error('Not an eligible Lark voice message');
    const id = JSON.stringify([event.connectorInstance, event.messageId, key]);
    const result = this.once(this.reads, id, async () => {
      preparePrivateDirectory(this.config.tempDir);
      const root = preparePrivateDirectory(path.join(this.config.tempDir, 'voice-in'));
      const dir = fs.mkdtempSync(path.join(root, 'asr-'));
      let pcm;
      try {
        const result = await this.connectors.invoke(event.connectorInstance, 'message.media', {
          message_id: event.messageId, key, voice_folder: path.basename(dir),
        }, 30_000);
        const file = result.media[0].path;
        assertPrivateDirectory(dir);
        if (path.dirname(file) !== dir || !fs.lstatSync(file).isFile() || fs.statSync(file).size > 5 * 1024 * 1024
          || !(probeVoiceDurationMs(file) > 0)) throw new Error('Invalid voice file');
        pcm = await this.provider.decodeVoice(file);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      try {
        const text = await this.provider.recognize(pcm, this.settings);
        return { text, duration_ms: Math.round(pcm.length / 32) };
      } finally { pcm.fill(0); }
    });
    return result;
  }

  write(seq, text) {
    const key = seq + ':' + digest(text);
    return this.once(this.writes, key, async () => {
      const audio = await this.provider.synthesize(text, this.settings);
      preparePrivateDirectory(this.root);
      const directory = preparePrivateDirectory(path.join(this.root, 'out'));
      const name = 'voice-' + randomUUID() + '.opus';
      const file = path.join(directory, name);
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        try { fs.writeFileSync(fd, audio); } finally { fs.closeSync(fd); }
        const duration = probeVoiceDurationMs(file);
        if (!duration || duration > 65_000) throw new Error('Invalid synthesized voice');
        return { seq, hash: digest(audio), file_path: [ROOT, 'out', name].join('/'), duration_ms: duration };
      } catch (error) {
        fs.rmSync(file, { force: true });
        throw error;
      }
    });
  }

  // Only a frozen snapshot of this exact generation may answer its decision.
  // The agent chooses the authorized target chat through the normal delivery
  // path; it may differ from the decision's chat. Preserve the file on
  // uncertain delivery, and remove the source on confirmed success.
  bind(input, content, connector, fence) {
    if (content.type !== 'file' || !OPUS.test(content.payload.name)) return null;
    for (const [key, entry] of this.writes) {
      const file = entry.result;
      if (!file || file.file_path !== input.file_path) continue;
      if (entry.expires <= Date.now() || file.seq !== fence.seq || connector !== fence.connector_instance
        || file.hash !== content.canonical[2]) throw new Error('Voice scope mismatch');
      return () => {
        this.writes.delete(key);
        try {
          assertPrivateDirectory(this.root);
          assertPrivateDirectory(path.join(this.root, 'out'));
          fs.unlinkSync(path.join(this.config.workspace, file.file_path));
        } catch { this.logger.warn('voice_cleanup_failed'); }
      };
    }
    if (input.file_path.includes(ROOT + '/') || [...this.writes.values()].some(entry =>
      entry.result?.hash === content.canonical[2])) throw new Error('Voice expired or path changed');
    return null;
  }
}
