// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The socket sessions are served on. One connection owns one session: it binds
// with a one-use token the private pipe registered, and what it may do is what
// that registration says. A connection that misbehaves ends alone.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { modelSelection } from './control.ts';
import type { ModelControl } from './control.ts';
import { LineFramer, MAX_FRAME_BYTES } from './framer.ts';
import { errorFrame, invalid, PROTOCOL_ID, PROTOCOL_VERSION, ProtocolError, requestParams } from './protocol.ts';
import { HostedSession } from './sessions.ts';
import type { SessionHost } from './sessions.ts';
import type { SessionSpec } from './types.ts';

const BIND_TIMEOUT_MS = 5_000;
export const TOKEN_TTL_MS = 60_000;
// Frames a peer has not read yet. One that stopped reading is let go before it
// grows the host all sessions share.
const MAX_UNREAD_BYTES = 4 * MAX_FRAME_BYTES;

type Params = Record<string, any>;
type Method = (session: HostedSession, params: Params) => unknown;

function methods(models: ModelControl): Record<string, Method> {
  return {
    'session/open': (session, params) => session.open(params.sessionId, modelSelection(params)),
    'session/resume': (session, params) => session.resume(params.sessionId, modelSelection(params)),
    'session/fork': (session, params) => session.fork(params.sessionId, params.sourceSessionId, modelSelection(params), params.maxBytes),
    'session/steer': (session, params) => session.steer(params.contentBlocks, params.sessionId),
    'session/cancel': (session, params) => session.cancel(params.keepInbox, params.sessionId),
    'session/wait': (session, params) => session.wait(params.sessionId),
    'session/check-inputs': async (session) => ({ delivered: await session.checkInputs() }),
    'session/compact': (session) => session.compact(),
    'session/transcript': (session, params) => session.transcript(params.maxBytes),
    'superagent/session/model/select': (session, params) => models.selectModel(session.agent(params.sessionId), params),
    'superagent/llm/models': (_session, params) => models.models(params),
    'superagent/llm/model/info': (_session, params) => models.modelInfo(params),
  };
}

export class SessionServer {
  private readonly sessions: SessionHost;
  private readonly methods: Record<string, Method>;
  private readonly tokens = new Map<string, { spec: SessionSpec; timer: NodeJS.Timeout }>();
  private readonly bound = new Set<HostedSession>();
  private readonly sockets = new Set<net.Socket>();
  private readonly server = net.createServer((socket) => this.accept(socket));

  constructor({ sessions, models }: { sessions: SessionHost; models: ModelControl }) {
    this.sessions = sessions;
    this.methods = methods(models);
  }

  async listen(socketPath: string): Promise<void> {
    const pipe = socketPath.startsWith('\\\\.\\pipe\\');
    if (!pipe) {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      // Left by a host that was killed. The path is this host's alone.
      fs.rmSync(socketPath, { force: true });
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(socketPath, () => { this.server.off('error', reject); resolve(); });
    });
    if (!pipe) fs.chmodSync(socketPath, 0o600);
  }

  register(token: unknown, spec: SessionSpec, ttlMs = TOKEN_TTL_MS): void {
    if (typeof token !== 'string' || token.length < 16 || this.tokens.has(token)) throw invalid('token must be new and unguessable');
    if (!['router', 'worker'].includes(spec?.role) || !['router', 'worker'].includes(spec.preset)) throw invalid('unknown session role');
    const timer = setTimeout(() => this.tokens.delete(token), ttlMs);
    timer.unref();
    this.tokens.set(token, { spec, timer });
  }

  private redeem(token: string): SessionSpec {
    const offer = this.tokens.get(token);
    if (!offer) throw invalid('unknown or used session token');
    clearTimeout(offer.timer);
    this.tokens.delete(token);
    return offer.spec;
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    let session: HostedSession | null = null;
    const unbound = setTimeout(() => socket.destroy(), BIND_TIMEOUT_MS);
    const send = (frame: object) => {
      if (socket.destroyed || !socket.writable) return;
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
      if (socket.writableLength > MAX_UNREAD_BYTES) socket.destroy();
    };
    const bind = ({ token }: Params) => {
      if (session) throw invalid('this connection is bound already');
      session = new HostedSession({
        host: this.sessions, spec: this.redeem(token),
        emit: (sessionId, event) => send({ method: 'session/event', params: { sessionId, ...event } }),
      });
      this.bound.add(session);
      clearTimeout(unbound);
      return { protocol: PROTOCOL_ID, version: PROTOCOL_VERSION, pid: process.pid, methods: Object.keys(this.methods) };
    };
    const answer = async (frame: any) => {
      try {
        const params = requestParams(frame.params);
        let result;
        if (frame.method === 'session/bind') result = bind(params);
        else if (!session) throw invalid('session/bind comes first');
        else if (!Object.hasOwn(this.methods, frame.method)) throw new ProtocolError(-32601, `Unsupported host method: ${frame.method}`);
        else result = await this.methods[frame.method](session, params);
        send({ id: frame.id, result: result ?? {} });
      } catch (error) {
        send({ id: frame.id, error: errorFrame(error, frame.method) });
        // No second guess at a token on one connection.
        if (!session) socket.end();
      }
    };
    const framer = new LineFramer({
      onFrame: (text) => {
        let frame;
        try { frame = JSON.parse(text); } catch { socket.destroy(); return; }
        if (frame?.id !== undefined && typeof frame.method === 'string') void answer(frame);
      },
      onOversized: () => socket.destroy(),
    });
    socket.on('data', (chunk) => framer.push(chunk));
    socket.on('error', () => {});
    const release = () => {
      clearTimeout(unbound);
      const ended = session;
      if (!ended) return;
      ended.release().catch((error) => console.error('OVSA session release failed:', error.message))
        .finally(() => this.bound.delete(ended));
    };
    // The peer's end comes before this side closes, so a client that waited
    // for the close finds the release begun when it resumes the session.
    socket.once('end', release);
    socket.once('close', () => { this.sockets.delete(socket); release(); });
  }

  async close(): Promise<void> {
    for (const { timer } of this.tokens.values()) clearTimeout(timer);
    this.tokens.clear();
    this.server.close();
    const released = [...this.bound].map((session) => session.release());
    for (const socket of this.sockets) socket.destroy();
    await Promise.allSettled(released);
  }
}
