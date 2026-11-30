// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OmpAgent inherits PiAgent's supervision, accounting and reconnect logic.
// The compatibility launcher supplies Pi's CLI and stream contract; this class
// owns OMP's identity and checks the version and CLI flags it was verified with.

import { fileURLToPath } from 'node:url';
import { PiAgent } from './pi.mjs';
import { getRuntimeDefinition } from './runtime-catalog.mjs';

// The installed OMP version this integration was verified against. Updating
// OMP is a reviewed change: re-run the dialect probes (ready/negotiate_protocol
// v2/set_host_tools/open_session/prompt_result/session_settled) before bumping.
export const OMP_VERSION = '19.1.1';

// `omp --version` prints "omp/<version>"; custom launchers may print the bare
// version. Compare the version itself in both setup detection and preflight.
export function normalizeOmpVersion(value) {
  return String(value ?? '').trim().replace(/^omp\//, '');
}

// The release ships these beside the daemon source; OMP_BIN can pin another
// compatible launcher without moving the rest of the integration.
export const OMP_LAUNCHER = fileURLToPath(new URL('../scripts/omp-launch', import.meta.url));
export const OMP_BRIDGE = fileURLToPath(new URL('../scripts/omp-vika-bridge.mjs', import.meta.url));
// Pi's extension resolver discovers Pi-specific packages and paths. OMP loads
// only the explicit Core bridge; the launcher maps -ne to --no-extensions.
export const OMP_ISOLATION_ARGS = Object.freeze(['-ne']);

const OMP_RUNTIME = getRuntimeDefinition('omp');

export class OmpAgent extends PiAgent {
  constructor(config, store, logger, options = {}) {
    // PiAgent reads config.piBin; OMP keeps its own configurable launcher.
    super({ ...config, piBin: config.ompBin || OMP_LAUNCHER }, store, logger, {
      ...options,
      runtimeId: OMP_RUNTIME.id,
      modelSettingKey: `${OMP_RUNTIME.id}_model`,
      effortSettingKey: `${OMP_RUNTIME.id}_effort`,
      modelConfigKey: 'ompModel',
      effortConfigKey: 'ompEffort',
      // Pi's short -ne is not an OMP flag. The shim maps its --no-extensions
      // to OMP's own discovery switch and retains the explicit Core bridge.
      isolationArgs: async () => OMP_ISOLATION_ARGS,
      // OMP's bash tool is available on POSIX, where this launcher runs; Pi's
      // Windows powershell selection does not apply to it.
      toolArgs: () => [],
    });
    // Cognition and activity metadata use OMP's id, not the parent Pi id.
    this.runtime = OMP_RUNTIME.id;
    this.capabilities = OMP_RUNTIME.capabilities;
  }

  // Preflight compares against the tested release. Bump OMP_VERSION only after
  // re-probing RPC negotiation, tool discovery, session and settlement frames.
  async _preflight() {
    const version = await this._probe(['--version']);
    const out = normalizeOmpVersion(version.stdout);
    if (out !== OMP_VERSION) {
      throw new Error(
        `OMP ${OMP_VERSION} is required by this release; got "${out}". `
        + `Point OMP_BIN at the OMP ${OMP_VERSION} launcher (omp-pi-shim) or upgrade the integration after re-probing the RPC dialect.`,
      );
    }
    // The launcher answers -ne --help with the Pi-compatible CLI surface.
    const help = await this._probe(['-ne', '--help']);
    for (const flag of ['--mode', '--append-system-prompt', '--thinking', '--session-dir', '--model', '--extension']) {
      if (!help.stdout.includes(flag)) {
        throw new Error(`omp preflight is missing required flag ${flag}`);
      }
    }
    if (!help.stdout.includes('rpc')) {
      throw new Error('omp preflight is missing required flag --mode rpc');
    }
  }
}
