// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// SuperAgent's host inside DSH: one process that serves the router's and every
// worker's session of an instance. `cordis.patch.yml` beside this directory puts
// it into the `sdk-preset` profile; SuperAgent starts it (dsh-host/manager.mjs)
// and talks to it as protocol.ts describes.

import { ModelControl } from './control.ts';
import { loadDshModules } from './dsh-modules.ts';
import { pipeMethods, servePipe } from './pipe.ts';
import { rolePreset } from './presets.ts';
import { invalid } from './protocol.ts';
import { SessionServer } from './server.ts';
import { SessionHost } from './sessions.ts';
import type { ListenOptions } from './types.ts';

// Loaded with the module: DSH reports a package that is not where it was as
// this plugin's import failure, which the daemon passes on.
const dsh = await loadDshModules();

export const name = 'ovsa-host';
export const inject = ['agents', 'agentPresets', 'llm', 'loader', 'skills', 'sessionQuery'];

const EXIT_GRACE_MS = 3_000;

export function apply(ctx: any): void {
  const models = new ModelControl(ctx);
  let server: SessionServer | null = null;
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    setTimeout(() => process.exit(1), EXIT_GRACE_MS).unref();
    Promise.resolve(server?.close()).finally(() => process.exit(0));
  };
  servePipe({
    input: process.stdin, output: process.stdout, onEnd: end,
    methods: pipeMethods({ models, host: {
      async listen(options: ListenOptions) {
        if (server) throw invalid('the host is listening already');
        server = new SessionServer({ models, sessions: new SessionHost({ ctx, dsh, bindingDir: options.bindingDir }) });
        // The registry audits what a preset activates, which needs the loader
        // to have settled first.
        await new Promise((resolve) => setImmediate(resolve));
        for (const role of ['router', 'worker'] as const) await ctx.agentPresets.register(rolePreset(role, options));
        await server.listen(options.socketPath);
      },
      register(token, spec, ttlMs) {
        if (!server) throw invalid('the host is not listening');
        server.register(token, spec, ttlMs);
      },
      shutdown: () => { setImmediate(end); },
    } }),
  });
  process.once('SIGTERM', end);
  ctx.effect(() => () => server?.close(), 'ovsa-host.server');
}
