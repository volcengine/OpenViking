// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DSH_MAX_FRAME_BYTES, dshHost } from './dsh-host/manager.mjs';
import { DSH_DEFAULT_MODEL, DSH_SESSION_METHODS, dshHostSupports, parseDshModel } from './dsh-runtime.mjs';
import { safeError } from './logger.mjs';
import { JsonRpcPeer } from './runtime/jsonrpc-peer.mjs';
import { addInputUsage } from './runtime/usage.mjs';
import { turnFailure } from './runtime-input.mjs';

// How long a stopped turn may take to say what it had done.
const STOP_GRACE_MS = 2_000;
const TRANSCRIPT_TIMEOUT_MS = 5_000;
// As much of another task's session as a new one starts from (worker-executor.mjs).
const FORK_MAX_BYTES = 4 * 1024 * 1024;

// What was said in a DSH worker's session, as the host gave it: DSH's own files
// are DSH's. Written after every turn, so a handover off DSH can read it when
// DSH is what stopped working.
export function dshTranscriptFile(dataDir, taskId, sessionId) {
  return path.join(dataDir, 'workers', taskId, `dsh-${sessionId}.jsonl`);
}

// One worker turn on the instance's DSH host: a connection of its own, and the
// task's session on it. Resolves { state, failure, sessionLost }, never rejects.
export function runDshWorker({ config, logger = null, task, prompt, authority, model, effort, policy, fork = null, onSession = () => {} }) {
  const state = { text: '', error: null, nativeSession: null, usage: { outputTokens: 0, reasoningTokens: 0 } };
  const startMs = config.dshStartTimeoutMs || 30_000;
  const selection = { ...parseDshModel(model || DSH_DEFAULT_MODEL), ...(effort ? { reasoningEffort: effort } : {}) };
  let socket = null;
  let peer = null;
  let stopped = false;
  let ending = null;

  function onMessage({ method, params }) {
    if (method !== 'session/event') return;
    if (params.type === 'text') state.text = params.text;
    else if (params.type === 'end') ending = params.reason;
    else if (params.type === 'usage') {
      addInputUsage(state.usage, params.usage.inputTokens, params.usage.cacheReadTokens);
      state.usage.outputTokens += params.usage.outputTokens || 0;
      state.usage.reasoningTokens += params.usage.reasoningTokens || 0;
    }
  }

  async function connect() {
    const { socket: connected, token } = await dshHost(config, { logger }).connect({
      role: 'worker', preset: 'worker', owner: `task:${task.id}`, policy, cwd: task.workdir, authority, enforceRouterBudget: false,
    }, { timeoutMs: startMs });
    socket = connected;
    if (stopped) throw new Error('stopped');
    const decoder = new StringDecoder('utf8');
    let lost = null;
    peer = new JsonRpcPeer({
      label: 'dsh worker', logger, maxFrameBytes: DSH_MAX_FRAME_BYTES, defaultTimeoutMs: startMs,
      write: (text) => {
        if (!socket.writable) throw new Error('DSH shared host disconnected');
        socket.write(text);
      },
      onMessage, onOverflow: (error) => socket.destroy(error),
    });
    socket.on('data', (chunk) => peer.read(decoder.write(chunk)));
    socket.on('error', (error) => { lost = error; });
    socket.once('close', () => peer.close(lost ?? new Error('DSH shared host disconnected')));
    if (!dshHostSupports(await peer.request('session/bind', { token }), DSH_SESSION_METHODS)) throw new Error('incompatible DSH host plugin');
  }

  async function openSession() {
    if (task.native_session) {
      await peer.request('session/resume', { sessionId: task.native_session, ...selection });
      return task.native_session;
    }
    const open = async (sessionId) => {
      await peer.request('session/open', { sessionId, ...selection });
      return sessionId;
    };
    // The first turn of a task that follows a DSH task starts from a copy of
    // that task's session; the brief carries its summary either way.
    if (fork?.runtime === 'dsh') {
      const sessionId = task.session_id || randomUUID();
      try {
        await peer.request('session/fork', { sessionId, sourceSessionId: fork.sessionId, maxBytes: FORK_MAX_BYTES, ...selection });
        return sessionId;
      } catch (error) {
        if (peer.closed) throw error;
        logger?.info?.('dsh_worker_fork_unavailable', { task: task.id, error: safeError(error) });
        // A copy that failed halfway may have left something under the id.
        return open(randomUUID());
      }
    }
    if (!task.session_id) return open(randomUUID());
    return open(task.session_id).catch((error) => {
      // A first turn that was cut off (a restart) left its session behind.
      if (error.data?.code !== 'SESSION_EXISTS') throw error;
      return open(randomUUID());
    });
  }

  async function keepTranscript() {
    if (!state.nativeSession || !peer || peer.closed) return;
    try {
      const { entries } = await peer.request('session/transcript', {}, TRANSCRIPT_TIMEOUT_MS);
      const file = dshTranscriptFile(config.dataDir, task.id, state.nativeSession);
      const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        await fs.promises.writeFile(temporary, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), { mode: 0o600 });
        await fs.promises.rename(temporary, file);
      } catch (writeError) {
        await fs.promises.unlink(temporary).catch(() => {});
        throw writeError;
      }
    } catch (error) {
      logger?.warn?.('dsh_worker_transcript_failed', { task: task.id, error: safeError(error) });
    }
  }

  // The turn is over when the host no longer counts its session: a change of
  // settings takes effect once none is left.
  async function disconnect() {
    if (!socket || socket.destroyed) return;
    await new Promise((resolve) => {
      const grace = setTimeout(() => socket.destroy(), STOP_GRACE_MS);
      socket.once('close', () => { clearTimeout(grace); resolve(); });
      socket.end();
    });
  }

  const done = (async () => {
    let failure = null;
    let sessionLost = false;
    try {
      await connect();
      state.nativeSession = await openSession();
      onSession(state.nativeSession);
      if (stopped) throw new Error('stopped');
      await peer.request('session/steer', { contentBlocks: [{ type: 'text', text: prompt }] });
      await peer.request('session/wait', {}, Infinity);
      if (ending?.kind !== 'completed') {
        state.error = ending?.message || `dsh turn ended: ${ending?.kind || 'missing terminal event'}`;
        failure = turnFailure({ status: ending?.status, code: ending?.code });
      }
    } catch (error) {
      // What the model request died on says more than the connection's end.
      state.error = ending?.message || safeError(error);
      failure = turnFailure({ status: ending?.status, code: ending?.code ?? error.data?.code });
      sessionLost = Boolean(task.native_session) && error.data?.code === 'SESSION_LOST';
    }
    await keepTranscript();
    await disconnect();
    return { state, failure, sessionLost };
  })();

  return {
    done,
    // The task has new inputs: the host claims them for the running turn.
    checkInputs() {
      if (peer && !peer.closed && state.nativeSession) peer.request('session/check-inputs', {}).catch(() => {});
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (!state.nativeSession || peer.closed) { socket?.destroy(); return; }
      peer.request('session/cancel', {}).catch(() => {});
      const grace = setTimeout(() => socket.destroy(), STOP_GRACE_MS);
      done.finally(() => clearTimeout(grace));
    },
  };
}
