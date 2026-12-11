// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// An Engine/WorkerExecutor-owned transport, NOT a DSH runtime. Terminating this
// process closes only its channel; the daemon owns the shared DSH process.
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { JsonRpcPeer } from '../runtime/jsonrpc-peer.mjs';
import { DshBridgeFramer } from '../dsh-bridge/framer.mjs';
import { parseDshModel, DSH_DEFAULT_MODEL } from '../dsh-runtime.mjs';
import { resumedSteer } from './resume.mjs';

const file = process.argv[2];
const { port, ticket, worker, startupMs } = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.unlinkSync(file);
const socket = net.connect({ host: '127.0.0.1', port });
const output = value => process.stdout.write(`${JSON.stringify(value)}\n`);
let bound = false, finished = false, opened = false;
let tail = '', reason = null;
let sessionId = worker?.sessionId || randomUUID();
const peer = worker ? new JsonRpcPeer({ label: 'dsh-host-worker', maxFrameBytes: 16_000_000,
  write: text => socket.write(text), onMessage: frame => {
    if (frame.method !== 'session.event' || frame.params?.sessionId !== sessionId) return;
    const { type, data = {} } = frame.params.event;
    if (type === 'assistant/message') {
      const text = (data.message?.content ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n');
      if (text) tail = text;
      if (data.usage) output({ type: 'status', phase: 'step_end', usage: data.usage });
    }
    if (type === 'turn/end') reason = data.reason;
  } }) : null;
const deadline = Date.now() + (startupMs || 30_000);
const remainingStartup = () => Math.max(1, deadline - Date.now());
const startup = setTimeout(() => fail(new Error('DSH shared host startup timed out')), startupMs || 30_000);
function fail(error) {
  if (finished) return;
  finished = true; clearTimeout(startup);
  if (worker) output({ type: 'final', text: tail, ...(opened ? { sessionId } : {}),
    reason: reason?.kind && reason.kind !== 'completed' ? reason : { kind: 'error', error: {
      message: error.message, code: error.data?.code, status: error.data?.status,
    } } });
  else process.stderr.write(`${error.message}\n`);
  peer?.close(error); socket.destroy(); process.exitCode = 1;
  process.stdin.pause();
}
async function run() {
  try {
    const selection = parseDshModel(worker.model || DSH_DEFAULT_MODEL);
    await peer.request('initialize', { ...selection, ...(worker.effort ? { reasoningEffort: worker.effort } : {}) }, remainingStartup());
    const resumed = await peer.request(worker.sessionId ? 'session/resume' : 'session/working-directory/get', { sessionId }, remainingStartup());
    opened = true; clearTimeout(startup);
    output({ type: 'session', sessionId });
    // Loading the session closed a turn it found open. When the log ends inside
    // that turn with exactly this prompt, the model has the instruction and the
    // run that gave it is gone: it finishes that work instead of being handed
    // the same text twice. A prompt the log does not hold is input that turn
    // never read, and goes out as itself.
    const text = resumed?.interrupted === true
      ? resumedSteer({ prompt: worker.prompt, interruptedPrompts: resumed.prompts ?? [] })
      : worker.prompt;
    await peer.request('session/steer', { sessionId, contentBlocks: [{ type: 'text', text }] });
    await peer.request('session/wait', { sessionId }, Infinity);
    await peer.request('channel/close', {});
    output({ type: 'final', text: tail, reason: reason || { kind: 'error', error: { message: 'Missing terminal event' } }, sessionId });
    finished = true;
    socket.end();
    process.exitCode = reason?.kind === 'completed' ? 0 : 1;
  } catch (error) { fail(error); }
}
const framer = new DshBridgeFramer({ onFrame: ({ text }) => {
  let frame; try { frame = JSON.parse(text); } catch { return fail(new Error('Malformed shared host frame')); }
  if (!bound) {
    if (frame.method !== 'host/bound') return fail(new Error(frame.error?.message || 'Invalid host handshake'));
    if (!worker) clearTimeout(startup); bound = true;
    if (worker) void run(); else process.stdin.pipe(socket, { end: false });
    return;
  }
  if (worker) peer.read(`${text}\n`); else process.stdout.write(`${text}\n`);
}, onOversized: () => fail(new Error('Shared host frame exceeds limit')) });
socket.on('connect', () => socket.write(`${JSON.stringify({ ticket })}\n`));
socket.on('data', chunk => framer.push(chunk));
socket.on('error', fail);
socket.on('close', () => { if (!finished) fail(new Error('DSH shared host disconnected')); });
function stop() { finished = true; clearTimeout(startup); peer?.close(new Error('stopped')); socket.destroy(); process.stdin.pause(); }
process.once('SIGTERM', stop); process.once('SIGINT', stop);
if (!worker) process.stdin.once('end', stop);
