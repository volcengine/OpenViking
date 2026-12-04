// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { EventEmitter } from 'node:events';

// A CLI child that never runs: what the engine's `spawn` seam returns. `exit`
// is how a test lets it die, and what the `terminateProcessTree` seam calls.
export class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 987_654_400;
    this.exitCode = null;
    this.stdin = Object.assign(new EventEmitter(), { writable: true, write: () => true });
    this.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    this.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  }

  exit(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
}

// A driver (src/runtime/engine.mjs, the driver contract) with no protocol
// behind it. Every call the engine makes is recorded, and every answer is the
// test's: an asynchronous call (connect, open, resume, applySettings,
// listModels, cancel) stays pending until the test settles it with
// `call.resolve(value)` or `call.reject(error)`, and a prompt or a steer
// records the handle the engine gave, for the test to call.
//
//   const script = scriptDriver();
//   const runtime = new SessionRuntime(config, store, logger, options, script.createDriver);
//   (await script.next('connect')).resolve({ version: '1.0', steer: true });
//   (await script.next('prompt')).turn.ended({});
//
// `id` is a catalog id, whose declared capabilities the engine reads. The
// default, agy, declares `activeInput: 'steer'` and no effort control.
// `preflight: true` gives the driver the optional preflight, scripted like
// the other asynchronous calls.
export function scriptDriver({ id = 'agy', policyVersion = 'scripted-v1', preflight = false, startHint } = {}) {
  const untaken = new Map();
  const waiting = new Map();
  const unsettled = new Set();
  const listOf = (map, method) => map.get(method) ?? map.set(method, []).get(method);

  const script = {
    // Every call so far, in order: { method, args }.
    calls: [],
    // The engine's side of the contract: host.text(), host.toolCalled(), ...
    host: null,
    // The engine's one-shot run of the CLI, as it gives it to a driver.
    probe: null,
    // What canSteer() answers.
    steerable: true,
    createDriver({ host, probe }) {
      script.host = host;
      script.probe = probe;
      return driver;
    },
    // The next call of `method` no test has taken yet; waits for the engine
    // to make it.
    next(method) {
      const call = listOf(untaken, method).shift();
      return call ? Promise.resolve(call) : new Promise((resolve) => listOf(waiting, method).push(resolve));
    },
    // How many times `method` was called.
    count: (method) => script.calls.filter((call) => call.method === method).length,
  };

  function record(method, args, fields = {}) {
    const call = { method, args, ...fields };
    script.calls.push(call);
    const waiter = listOf(waiting, method).shift();
    if (waiter) waiter(call);
    else listOf(untaken, method).push(call);
  }

  const pending = (method) => (...args) => new Promise((resolve, reject) => {
    const settle = (finish) => (value) => {
      unsettled.delete(reject);
      finish(value);
    };
    unsettled.add(reject);
    record(method, args, { resolve: settle(resolve), reject: settle(reject) });
  });

  const driver = {
    id,
    policyVersion,
    launch(launch) {
      record('launch', [launch]);
      return { command: 'scripted-cli', args: ['serve'], env: { SCRIPTED: '1' } };
    },
    attach(io) { record('attach', [io]); },
    receive(chunk) { record('receive', [chunk]); },
    // As a real driver does: whatever still waits for the process fails.
    detach(error) {
      record('detach', [error]);
      for (const reject of [...unsettled]) reject(error);
      unsettled.clear();
    },
    connect: pending('connect'),
    open: pending('open'),
    resume: pending('resume'),
    applySettings: pending('applySettings'),
    listModels: pending('listModels'),
    cancel: pending('cancel'),
    prompt(body, turn) { record('prompt', [body], { body, turn }); },
    steer(body, steer) { record('steer', [body], { body, steer }); },
    canSteer: () => script.steerable,
  };
  if (preflight) driver.preflight = pending('preflight');
  if (startHint) driver.startHint = startHint;
  return script;
}
