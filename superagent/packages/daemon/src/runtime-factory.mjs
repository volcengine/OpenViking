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
        // client, which starts (and migrates its routes) before the first bind;
        // every other runtime keeps the default per-session process.
        ...(definition.id === 'dsh' && overrides.dshClient
          ? { createTransport: () => new DshLeaseTransport(overrides.dshClient, overrides.dshClientReady, overrides.dshSessions) }
          : {}),
      }, createDriver);
    }];
  }));
}
