// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What the engine runs a session over, from its opening to its end: a CLI child
// (runtime-process.mjs) or a socket to a host several sessions share
// (runtime-socket.mjs). Both start, settle, end and are let go of the same way,
// and that is here; how one is opened and ended is the subclass's.
//
// It knows the transport, not the protocol: its owner gets the chunks, writes
// frames, and is told once when a transport that had started is gone.
//
// States: `new`, then `starting` (open, the owner's handshake running),
// `running`, `ended`. An ended transport reports nothing more, so its owner
// never has to tell a late event of this one from one of the next.
//
// A subclass has:
//   _open(launch)  opens it; a promise when that takes a while, and the
//                  handshake then waits for it
//   _abort()       ends it at once
//   _close()       -> Promise. Ends it with a grace period
//   _release()     drops what it held (its directory)
export class RuntimeTransport {
  constructor({ runtime, logger, onExit, startTimeoutMs, startStabilityMs }) {
    this.runtime = runtime;
    this.logger = logger;
    this.onExit = onExit;
    this.startTimeoutMs = startTimeoutMs;
    this.startStabilityMs = startStabilityMs;
    this.state = 'new';
    this.failStart = null;
    this.fault = null;
  }

  get starting() { return this.state === 'starting'; }

  get running() { return this.state === 'running'; }

  _release() {}

  // `launch(dir)` is the driver's: it says what to run or connect to.
  // `handshake()` is the owner's protocol start.
  //
  // Resolves when the handshake is done and the transport then stayed up for
  // the stability window: a bad config or model fails the start, before
  // authority is handed to this runtime, instead of killing the first real
  // turn. Until then an exit, an error in opening it, a handshake error or the
  // start timeout rejects, with the transport ended and what it held removed.
  start(launch, handshake) {
    return new Promise((resolve, reject) => {
      let opening;
      try {
        opening = this._open(launch);
      } catch (error) {
        this.state = 'ended';
        this._release();
        reject(error);
        return;
      }
      this.state = 'starting';
      let stabilityTimer = null;
      const startTimer = setTimeout(
        () => this.failStart(new Error(`${this.runtime} start timed out`)),
        this.startTimeoutMs,
      );
      startTimer.unref();
      this.failStart = (error) => {
        if (this.state !== 'starting') return;
        this.state = 'ended';
        clearTimeout(startTimer);
        clearTimeout(stabilityTimer);
        this._abort();
        this._release();
        reject(error);
      };
      // With nothing to wait for the handshake is called here, not a tick
      // later: the first frame is written before start() returns.
      (opening ? opening.then(handshake) : (async () => handshake())()).then(() => {
        stabilityTimer = setTimeout(() => {
          if (this.state !== 'starting') return;
          this.state = 'running';
          clearTimeout(startTimer);
          resolve();
        }, this.startStabilityMs);
      }, this.failStart);
    });
  }

  // It ended by itself: the owner of a running one is told, once.
  _gone(exit) {
    if (this.state !== 'running') return;
    this.state = 'ended';
    this._abort();
    this._release();
    this.onExit({ ...exit, error: exit.error ?? this.fault });
  }

  // The owner cannot use what the other side sends (a frame over the bound): no
  // grace, and the exit report, or the failed start, carries the reason.
  kill(error) {
    if (this.state === 'starting') {
      this.failStart(error);
      return;
    }
    this.fault = error;
    this._abort();
  }

  // The owner lets it go, so no exit report follows.
  async terminate() {
    if (this.state === 'starting') {
      this.failStart(new Error(`${this.runtime} stopped during startup`));
      return;
    }
    if (this.state !== 'running') return;
    this.state = 'ended';
    await this._close();
    this._release();
  }
}
