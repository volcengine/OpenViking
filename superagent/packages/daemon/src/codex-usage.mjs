// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

const MAX_RECORD_BYTES = 64 * 1024;
const MARKER = Buffer.from('"token_usage_record"');
const SCOPES = ['primary', 'worker'];
const COUNTERS = {
  input: 'input_tokens',
  cachedInput: 'cached_input_tokens',
  output: 'output_tokens',
};
const counters = () => ({ requests: 0, input: 0, cachedInput: 0, output: 0 });

function usageFromLine(line, id, startedAt) {
  if (!line.includes(MARKER)) return null;
  let row;
  try { row = JSON.parse(line.toString('utf8')); } catch { return null; }
  const timestamp = Date.parse(row?.timestamp);
  if (row?.type !== 'token_usage_record' || !Number.isFinite(timestamp) || timestamp < startedAt) return null;
  const record = row.payload;
  // Forked transcripts can contain entries copied from a parent thread.
  if (record?.thread_id !== id || !record.response_id) return null;
  const usage = record.usage;
  if (!Object.values(COUNTERS).every((key) => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)) return null;
  return { responseId: record.response_id, usage, model: record.model, timestamp };
}

// A daemon's in-memory view of provider-reported Codex responses. Only known
// SA-owned threads are opened and only numeric counters leave this module.
export class CodexUsage {
  constructor({ startedAt, findRollout, now = Date.now }) {
    Object.assign(this, { startedAt, findRollout, now });
    this.threads = new Map();
    this.responseIds = new Set();
    this.latestPrimaryModel = null;
    this.refreshAfter = 0;
    this.refreshing = null;
  }

  track(scope, id) {
    if (!SCOPES.includes(scope) || typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id) || this.threads.has(id)) return;
    this.threads.set(id, { scope, totals: counters(), path: null, offset: 0, inode: null, readable: false });
  }

  async scan(id, thread) {
    const file = thread.path ?? this.findRollout(id);
    if (!file) return;
    try {
      const info = await stat(file);
      if (thread.inode !== info.ino || thread.offset > info.size) thread.offset = 0;
      thread.inode = info.ino;
      thread.path = file;
      thread.readable = true;
      if (thread.offset === info.size) return;

      let position = thread.offset;
      let fragment = Buffer.alloc(0);
      for await (const chunk of createReadStream(file, { start: position, end: info.size - 1 })) {
        let start = 0;
        for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
          const tail = chunk.subarray(start, newline);
          if (fragment && fragment.length + tail.length <= MAX_RECORD_BYTES) {
            const record = usageFromLine(Buffer.concat([fragment, tail]), id, this.startedAt);
            if (record && !this.responseIds.has(record.responseId)) {
              this.responseIds.add(record.responseId);
              if (thread.scope === 'primary' && typeof record.model === 'string' && record.model
                && (!this.latestPrimaryModel || record.timestamp >= this.latestPrimaryModel.at)) {
                this.latestPrimaryModel = { name: record.model, at: record.timestamp };
              }
              thread.totals.requests++;
              for (const [name, key] of Object.entries(COUNTERS)) thread.totals[name] += record.usage[key];
            }
          }
          thread.offset = position + newline + 1;
          fragment = Buffer.alloc(0);
          start = newline + 1;
        }
        const tail = chunk.subarray(start);
        fragment = fragment && fragment.length + tail.length <= MAX_RECORD_BYTES
          ? Buffer.concat([fragment, tail]) : null;
        position += chunk.length;
      }
    } catch {
      thread.path = null;
      thread.readable = false;
    }
  }

  async snapshot() {
    if (!this.refreshing && this.now() >= this.refreshAfter) {
      this.refreshing = (async () => {
        for (const [id, thread] of this.threads) await this.scan(id, thread);
      })().finally(() => {
        this.refreshAfter = this.now() + 3000;
        this.refreshing = null;
      });
    }
    await this.refreshing;

    const groups = Object.fromEntries(SCOPES.map((scope) => [scope, counters()]));
    for (const thread of this.threads.values()) {
      for (const [key, value] of Object.entries(thread.totals)) groups[thread.scope][key] += value;
    }
    const { primary, worker } = groups;
    const requests = primary.requests + worker.requests;
    return {
      startedAt: this.startedAt,
      status: requests === 0 ? 'unavailable' : [...this.threads.values()].every((thread) => thread.readable) ? 'available' : 'partial',
      ...(this.latestPrimaryModel && { latestPrimaryModel: this.latestPrimaryModel.name }),
      primary,
      worker,
    };
  }
}
