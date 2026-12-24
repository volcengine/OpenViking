// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A stand-in for the shared DSH session client in review-regression tests: it
// starts stopped like the daemon's client at a worker-only boot, records every
// lease, and answers each prompt with a completed turn. No DSH process exists.

import { randomUUID } from 'node:crypto';
import { DshEventStream, DSH_OVSA_NOTIFICATIONS } from '../../src/dsh-event-stream.mjs';
import { ovsaPayload } from '../dsh-ovsa-fixture.mjs';

export function createReviewDshClient({ running = false, reply = null } = {}) {
  let sessionSeq = 0;
  let messageSeq = 0;
  const lost = new Set();
  const client = {
    running,
    stateName: running ? 'running' : 'stopped',
    starts: 0,
    stops: 0,
    handshake: { provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 5_000, controlTimeoutMs: 5_000, releaseTimeoutMs: 5_000 },
    leases: [],
    async start() {
      client.starts += 1;
      client.running = true;
      client.stateName = 'running';
      return client;
    },
    async stop() {
      client.stops += 1;
      client.running = false;
      client.stateName = 'stopped';
    },
    request() { return Promise.resolve({}); },
    onServerRequest() { return () => {}; },
    onConnectionLost(fn) { lost.add(fn); return () => lost.delete(fn); },
    lease(spec) {
      sessionSeq += 1;
      const lease = {
        spec,
        sessionId: `review-session-${sessionSeq}`,
        attempt: `review-attempt-${sessionSeq}`,
        state: 'new',
        authority: spec.authority,
        notifications: new Set(),
        releases: 0,
        eventStream: null,
        ovsaSeq: 0,
        opens: 0,
        resumes: [],
        async open() {
          lease.opens += 1;
          lease.state = 'open';
          return { sessionId: lease.sessionId, cwd: spec.cwd };
        },
        async resume(sessionId) {
          lease.resumes.push(sessionId);
          lease.sessionId = sessionId;
          lease.state = 'open';
          return { sessionId };
        },
        async setAuthority(authority) {
          lease.authority = authority;
          return { authority };
        },
        request(method, params = {}) {
          if (method === 'session/prompt') {
            const messageId = `review-msg-${++messageSeq}`;
            const text = (params.contentBlocks ?? [])
              .filter((block) => block?.type === 'text').map((block) => block.text).join('');
            const answer = reply ? reply(text, { lease }) : `echo: ${text.split('\n')[0]}`;
            queueMicrotask(() => {
              lease.emit({ type: 'user/message', data: { id: messageId } });
              lease.emit({ type: 'assistant/message', data: {
                message: { content: [{ type: 'text', text: answer }] },
                usage: { inputTokens: 3, cacheReadTokens: 0, outputTokens: 4, reasoningTokens: 0 },
              } });
              lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
            });
            return Promise.resolve({ messageId });
          }
          if (method === 'session/wait') return Promise.resolve({});
          return Promise.resolve({});
        },
        onNotification(fn) {
          lease.notifications.add(fn);
          return () => lease.notifications.delete(fn);
        },
        async release() {
          lease.state = 'sealed';
          lease.releases += 1;
        },
        emit(event) {
          // S1: the wire layer allocates the OVSA seq before translating; the
          // stand-in does the same, so the daemon's continuity tracker sees a
          // dense 1,2,3… stream and the lease only receives OVSA notifications.
          const type = event.type;
          const seq = ++lease.ovsaSeq;
          const params = {
            sessionId: lease.sessionId, seq, sourceSeq: seq,
            turnId: type === 'user/message' ? null : 1,
            type, payload: ovsaPayload(type, event.data ?? event.payload ?? {}),
          };
          if (!lease.eventStream.observeEvent(params)) return;
          for (const fn of [...lease.notifications]) fn({ method: DSH_OVSA_NOTIFICATIONS.event, params });
        },
      };
      lease.eventStream = new DshEventStream({ sessionId: lease.sessionId });
      client.leases.push(lease);
      return lease;
    },
    lose(message = 'dsh exited (code 1, signal null)') {
      const error = Object.assign(new Error(message), { code: 'DSH_CONNECTION_LOST', name: 'DshConnectionLostError' });
      client.running = false;
      client.stateName = 'stopped';
      for (const fn of [...lost]) fn(error);
      return error;
    },
    randomId: randomUUID,
  };
  return client;
}
