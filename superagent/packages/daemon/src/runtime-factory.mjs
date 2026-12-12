// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createDshDriver, DshLeaseTransport } from './runtime/drivers/dsh.mjs';
import { RUNTIME_IDS, getRuntimeDefinition } from './runtime-catalog.mjs';
import { SessionRuntime } from './runtime/engine.mjs';
import { createAgyDriver } from './runtime/drivers/agy.mjs';
import { createClaudeDriver } from './runtime/drivers/claude.mjs';
import { createCodexDriver } from './runtime/drivers/codex.mjs';
import { createCopilotDriver } from './runtime/drivers/copilot.mjs';
import { createDeerflowDriver } from './runtime/drivers/deerflow.mjs';
import { createDroidDriver } from './runtime/drivers/droid.mjs';
import { createOpencodeDriver } from './runtime/drivers/opencode.mjs';
import { createPiDriver } from './runtime/drivers/pi.mjs';
import { createQoderDriver } from './runtime/drivers/qoder.mjs';
import { createTraexDriver } from './runtime/drivers/traex.mjs';

// The engine's DSH sessions are leases on the instance's shared client (SPEC
// §5.3). An instance that booted on another runtime has a client that is built
// but not started, so the first lease starts it (and migrates the instance's
// routes into the sdk-preset profile) before the bind; the wrapper is where
// that ordering is kept. A client the daemon already started is returned as is.
export class LazyDshLeaseTransport {
  constructor(client, ready = null) {
    if (!client || typeof client.lease !== 'function') throw new TypeError('dsh lease transport requires a DshSessionClient');
    this.client = client;
    this.ready = ready ?? (() => Promise.resolve(client));
    this.inner = null;
    // A start that is still starting the client counts as starting, and one
    // stopped in that window never opens a lease.
    this.pending = false;
    this.stopped = false;
    this.onStdout = () => {};
    this.onExit = () => {};
  }

  get starting() { return this.pending || (this.inner?.starting ?? false); }

  get running() { return this.inner?.running ?? false; }

  get sessionId() { return this.inner?.sessionId ?? null; }

  async start(launch, handshake) {
    this.pending = true;
    try {
      const client = await this.ready();
      if (this.stopped) throw new Error('dsh lease transport stopped before it started');
      const inner = new DshLeaseTransport(client ?? this.client);
      inner.onStdout = (text) => this.onStdout(text);
      inner.onExit = (exit) => this.onExit(exit);
      this.inner = inner;
      return await inner.start(launch, handshake);
    } finally {
      this.pending = false;
    }
  }

  write(text, timeoutMs) { return this.inner.write(text, timeoutMs); }

  async stop() {
    this.stopped = true;
    await this.inner?.stop();
  }

  kill(error) {
    this.stopped = true;
    this.inner?.kill(error);
  }
}

// Composition root for transport implementations. The coordinator depends on
// factories and the runtime contract (runtime/contract.mjs), never on provider classes.
export function createRuntimeFactories(config, store, logger, overrides = {}) {
  const definitions = RUNTIME_IDS.map(getRuntimeDefinition);
  // The runtimes on the shared engine (runtime/engine.mjs): one driver each.
  const drivers = {
    dsh: createDshDriver,
    opencode: createOpencodeDriver,
    agy: createAgyDriver,
    claude: createClaudeDriver,
    codex: createCodexDriver,
    traex: createTraexDriver,
    pi: createPiDriver,
    copilot: createCopilotDriver,
    droid: createDroidDriver,
    qoder: createQoderDriver,
    deerflow: createDeerflowDriver,
  };
  return Object.fromEntries(definitions.map((definition) => {
    const override = overrides[`${definition.id}Factory`];
    if (override) return [definition.id, override];
    return [definition.id, (backendOptions, runtimeConfig = config) => {
      const runtimeLogger = logger.child({ component: definition.id });
      const createDriver = drivers[definition.id];
      return new SessionRuntime(runtimeConfig, store, runtimeLogger, {
        ...backendOptions,
        onAgentSession: overrides.onAgentSession,
        onAgentUsage: overrides.onAgentUsage,
        ...(definition.id === 'dsh' && !backendOptions.startTimeoutMs && runtimeConfig.dshStartTimeoutMs
          ? { startTimeoutMs: runtimeConfig.dshStartTimeoutMs } : {}),
        // DSH runs each session as a lease on the instance's shared native
        // client; every other runtime keeps the default per-session process.
        ...(definition.id === 'dsh' && overrides.dshClient
          ? { createTransport: () => new LazyDshLeaseTransport(overrides.dshClient, overrides.dshClientReady) }
          : {}),
      }, createDriver);
    }];
  }));
}
