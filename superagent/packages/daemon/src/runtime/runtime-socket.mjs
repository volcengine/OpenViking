// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { StringDecoder } from 'node:string_decoder';
import { RuntimeTransport } from './runtime-transport.mjs';

const CLOSE_GRACE_MS = 3_000;

// One session's connection to a host process that serves others too. The
// driver's `launch()` resolves with the connected socket; the host is its
// owner's (dsh-host/manager.mjs), so ending this ends the session's connection
// and nothing else.
export class RuntimeSocket extends RuntimeTransport {
  constructor({ onData, ...options }) {
    super(options);
    this.onData = onData;
    this.socket = null;
  }

  async _open(launch) {
    const socket = await launch();
    // The start failed, or was stopped, while the host was coming up.
    if (!this.starting) {
      socket.destroy();
      throw new Error(`${this.runtime} start abandoned`);
    }
    this.socket = socket;
    const decoder = new StringDecoder('utf8');
    let failure = null;
    socket.on('data', (chunk) => { if (this.state !== 'ended') this.onData(decoder.write(chunk)); });
    socket.on('error', (error) => { failure = error; });
    socket.once('close', () => {
      if (this.starting) this.failStart(failure ?? this.fault ?? new Error(`${this.runtime} disconnected during startup`));
      else this._gone({ code: null, signal: null, error: failure });
    });
  }

  _abort() { this.socket?.destroy(); }

  async _close() {
    const { socket } = this;
    if (socket.destroyed) return;
    await new Promise((resolve) => {
      const grace = setTimeout(resolve, CLOSE_GRACE_MS);
      socket.once('close', () => { clearTimeout(grace); resolve(); });
      socket.end();
    });
    socket.destroy();
  }

  write(text) {
    if (this.state === 'ended' || !this.socket?.writable) throw new Error(`${this.runtime} is disconnected`);
    this.socket.write(text);
  }
}
