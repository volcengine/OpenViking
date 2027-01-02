// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawn, spawnDetached } from '../../daemon/src/platform/index.mjs';
import { sanitizeAgentChildEnv, terminateProcessTree } from '../../daemon/src/process-utils.mjs';
import { captureStartupStderr } from '../../daemon/src/runtime-diagnostics.mjs';
import { safeError } from '../../daemon/src/logger.mjs';
import { agyHandshakeProblem } from '../../daemon/src/agy-runtime.mjs';
import { COPILOT_HEADLESS_ARGS, copilotEnv, copilotServerProblem } from '../../daemon/src/copilot-runtime.mjs';
import { DROID_API_VERSION, DROID_PROTOCOL_VERSION, droidArgs, droidHandshakeProblem } from '../../daemon/src/droid-runtime.mjs';
import { prepareCopilotHome, prepareDroidHome } from '../../daemon/src/ov-isolation.mjs';
import { JsonRpcPeer } from '../../daemon/src/runtime/jsonrpc-peer.mjs';
import { DshControlClient } from '../../daemon/src/dsh-control.mjs';
import { DSH_DEFAULT_MODEL, assertDshNodeVersion } from '../../daemon/src/dsh-runtime.mjs';

// Spawn `bin args`, send `method` (initialize, id 1, unless the protocol names
// its first call otherwise), then either stop immediately or complete a short
// protocol-specific handshake. No model turn.
function probeInitialize(bin, {
  args, label, request, method = 'initialize', requestId = 1, maxBytes = 65536,
  onAccepted = () => {}, validate = () => '', env, spawnImpl, timeoutMs,
}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(bin, args, {
        env: sanitizeAgentChildEnv(env), shell: false,
        detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ compatible: false, reason: safeError(error).slice(0, 2000) });
      return;
    }
    const stderr = captureStartupStderr(child.stderr);
    let settled = false;
    let buffer = '';
    let received = 0;
    const timer = setTimeout(() => finish(false, `${label} ${method} timed out`), timeoutMs);
    function finish(compatible, reason = '') {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = stderr.text();
      stderr.stop();
      // This is our disposable probe process group, never an installed service.
      terminateProcessTree(child, 'SIGKILL');
      child.stdin?.end();
      resolve({ compatible, reason: compatible ? '' : [safeError(reason), detail].filter(Boolean).join(': ').slice(0, 2400) });
    }
    child.once('error', (error) => finish(false, error.message));
    child.once('close', (code, signal) => finish(false, `${label} exited before ${method} (code ${code}, signal ${signal})`));
    child.stdin?.on('error', (error) => finish(false, error.message));
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      received += chunk.length;
      if (received > maxBytes) { finish(false, `${label} ${method} response exceeded ${maxBytes / 1024} KiB`); return; }
      buffer += chunk;
      let index;
      while (!settled && (index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        // A request the CLI could not even parse is answered with id null.
        if (message?.id !== requestId && !(message?.id === null && message.error)) continue;
        const problem = message.error || !message.result || typeof message.result !== 'object' || Array.isArray(message.result)
          ? [`${label} rejected ${method}`, message.error?.message].filter(Boolean).join(': ')
          : validate(message.result);
        if (problem) {
          finish(false, problem);
        } else {
          onAccepted(child);
          finish(true);
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ id: requestId, method, ...request })}\n`);
  });
}

// Codex/TraeX app-server. An older TraeX can answer to the same command names
// but speaks ACP, not this protocol.
export function probeAppServer(bin, { env = process.env, spawnImpl = spawn, timeoutMs = 5000 } = {}) {
  return probeInitialize(bin, {
    args: ['app-server', '--listen', 'stdio://'],
    label: 'app-server',
    request: { params: { clientInfo: { name: 'superagent-setup', version: '1' }, capabilities: { experimentalApi: true } } },
    onAccepted: (child) => child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`),
    env, spawnImpl, timeoutMs,
  });
}

// One provider entry of `superagent/llm/models`, reduced to what a probe reports.
function catalogueRoute(route) {
  if (!route || typeof route !== 'object' || typeof route.provider !== 'string' || !route.provider) return null;
  return {
    provider: route.provider,
    models: Array.isArray(route.models)
      ? route.models.map(model => (typeof model?.id === 'string' ? model.id : '')).filter(Boolean)
      : [],
    credential: route.credential?.present === true,
    error: route.error && typeof route.error === 'object' ? String(route.error.message ?? route.error.code ?? '') : '',
  };
}

/**
 * Every route a `superagent/llm/models` reply reported, reduced to what a caller can
 * check without the raw reply: the provider, its model ids, whether a
 * credential resolved, and how the catalogue lookup failed.
 * @param {object|null} reply - the `superagent/llm/models` result.
 * @returns {Array<{provider: string, models: string[], credential: boolean, error: string}>}
 */
export function dshCatalogueRoutes(reply) {
  if (!reply || typeof reply !== 'object' || !Array.isArray(reply.providers)) return [];
  return reply.providers.map(catalogueRoute).filter(Boolean);
}

/**
 * The model route a DSH process reports for itself.
 * The catalogue is the only source: `models.json` is gone, and a route that
 * serves no model cannot run a turn. A route whose credential is present wins
 * over one that only answers because DSH discovered a key elsewhere.
 * @param {object|null} reply - the `superagent/llm/models` result.
 * @returns {{provider: string, model: string, id: string}|null}
 */
export function dshCatalogueRoute(reply) {
  const routes = dshCatalogueRoutes(reply).filter(route => route.models.length > 0);
  if (routes.length === 0) return null;
  const route = routes.find(entry => entry.credential) ?? routes[0];
  const model = route.models[0];
  return { provider: route.provider, model, id: `${route.provider}/${model}` };
}

// Why the catalogue named no route. An unreachable endpoint, a missing
// credential and an unconfigured home read the same from the outside, so the
// providers DSH did report are named instead of guessed at.
function catalogueNote(reply) {
  if (!reply || typeof reply !== 'object' || !Array.isArray(reply.providers)) {
    return 'DSH reported no model catalogue';
  }
  const routes = dshCatalogueRoutes(reply);
  if (routes.length === 0) return 'DSH reported no model route';
  return routes
    .map((route) => {
      const count = `${route.models.length} model${route.models.length === 1 ? '' : 's'}`;
      return route.error ? `${route.provider}: ${count} (${route.error})` : `${route.provider}: ${count}`;
    })
    .join('; ');
}

// Whether this DSH loads the host plugin, and which model routes it serves. It
// is the control process `ovsa dsh model` runs (dsh-control.mjs): no session is
// opened and no model called. Nothing here needs a real credential, and a key
// the caller does have is passed through, so a built-in route that really
// resolves models is reported as such; no placeholder is invented, because that
// would make the built-in route look servable on an unconfigured machine.
//
// A catalogue that cannot be read is reported, never a failed probe: the routes
// are DSH's own configuration.
//
// `dataDir` probes one existing home instead of a throwaway one: setup uses it
// on an instance that already exists, because that instance's routes live there.
// The directory belongs to the caller then: nothing is removed.
export async function probeDsh(bin, {
  env = process.env, spawnImpl = spawn, timeoutMs = 30_000, dataDir = '', dshHomeMode = 'isolated', homeDir,
} = {}) {
  const ownHome = !dataDir;
  let directory = dataDir;
  try {
    assertDshNodeVersion();
    if (ownHome) {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-probe-'));
      fs.chmodSync(directory, 0o700);
    }
    let catalogue = null;
    const client = await DshControlClient.open({
      dataDir: directory, bin, env, spawnImpl, dshHomeMode, homeDir, helloTimeoutMs: timeoutMs, modelsTimeoutMs: timeoutMs, shutdownTimeoutMs: 1_000,
    });
    try {
      catalogue = await client.listModels();
    } catch { /* noted below */ } finally {
      await client.close();
    }
    const route = dshCatalogueRoute(catalogue);
    return {
      compatible: true,
      reason: '',
      route: route?.id ?? '',
      // The built-in route is the one every DSH has, so the caller still has
      // something to report.
      fallbackRoute: route ? '' : DSH_DEFAULT_MODEL,
      note: route ? '' : catalogueNote(catalogue),
      // Every route the catalogue reported, for a caller that has to check one
      // specific route (setup validating a draft) rather than "some route".
      routes: dshCatalogueRoutes(catalogue),
    };
  } catch (error) {
    const reason = [safeError(error), error.stderr ? safeError(error.stderr.trim()) : ''].filter(Boolean).join(': ').slice(0, 2400);
    return { compatible: false, reason, route: '', fallbackRoute: '', note: '', routes: [] };
  } finally {
    // Only a home this call made is removed; an instance's own home is the
    // caller's and must survive the probe.
    if (ownHome && directory) fs.rmSync(directory, { recursive: true, force: true });
  }
}

const ACP_INITIALIZE = Object.freeze({ jsonrpc: '2.0', params: {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'superagent-setup', version: '1' },
} });

// OpenCode ACP. OpenCode 1 and 2 both answer, so version gating happens
// separately.
export function probeAcp(bin, { env = process.env, spawnImpl = spawn, timeoutMs = 8000 } = {}) {
  return probeInitialize(bin, { args: ['acp'], label: 'ACP', request: ACP_INITIALIZE, env, spawnImpl, timeoutMs });
}

// Antigravity ACP. The handshake needs no login; `agy models` proves that.
export function probeAgyAcp(bin, { env = process.env, spawnImpl = spawn, timeoutMs = 8000 } = {}) {
  return probeInitialize(bin, {
    args: ['acp'], label: 'ACP', request: ACP_INITIALIZE,
    validate: agyHandshakeProblem,
    env, spawnImpl, timeoutMs,
  });
}

// GitHub Copilot CLI's headless server, launched as the daemon launches it, in
// a throwaway COPILOT_HOME made the daemon's way. `ping` proves the server and
// its protocol number, `auth.getStatus` the login: no session, no model turn.
export async function probeCopilotHeadless(bin, { env = process.env, spawnImpl = spawn, timeoutMs = 15000 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-copilot-probe-'));
  try {
    prepareCopilotHome(home, env);
    return await probeCopilotServer(bin, { env: { ...env, ...copilotEnv(home) }, spawnImpl, timeoutMs });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// The headless server frames its JSON-RPC with Content-Length headers, so it
// is read by the daemon's JSON-RPC peer, not probeInitialize's line reader.
function probeCopilotServer(bin, { env, spawnImpl, timeoutMs }) {
  const label = 'Copilot headless';
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(bin, [...COPILOT_HEADLESS_ARGS], {
        env: sanitizeAgentChildEnv(env), shell: false,
        detached: spawnDetached, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ compatible: false, reason: safeError(error).slice(0, 2000) });
      return;
    }
    const stderr = captureStartupStderr(child.stderr);
    let settled = false;
    const peer = new JsonRpcPeer({
      write: (text) => child.stdin.write(text),
      label, framing: 'content-length', idPrefix: 'probe', maxFrameBytes: 262_144, defaultTimeoutMs: timeoutMs,
      onOverflow: () => finish(false, `${label} reply exceeded 256 KiB`),
    });
    const timer = setTimeout(() => finish(false, `${label} handshake timed out`), timeoutMs);
    function finish(compatible, reason = '', loggedIn = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = stderr.text();
      stderr.stop();
      peer.close(new Error(`${label} probe finished`));
      // This is our disposable probe process group, never an installed service.
      terminateProcessTree(child, 'SIGKILL');
      child.stdin?.end();
      resolve(compatible
        ? { compatible, reason: '', loggedIn }
        : { compatible, reason: [safeError(reason), detail].filter(Boolean).join(': ').slice(0, 2400) });
    }
    child.once('error', (error) => finish(false, error.message));
    child.once('close', (code, signal) => finish(false, `${label} exited before handshake (code ${code}, signal ${signal})`));
    child.stdin?.on('error', (error) => finish(false, error.message));
    child.stdout?.on('data', (chunk) => peer.read(chunk));
    (async () => {
      const problem = copilotServerProblem(await peer.request('ping', { message: 'superagent-setup' }));
      if (problem) return finish(false, problem);
      const auth = await peer.request('auth.getStatus', {});
      return finish(true, '', auth?.isAuthenticated === true);
    })().catch((error) => finish(false, `${label} rejected the handshake: ${error.message}`));
  });
}

// Factory Droid's stream-jsonrpc has no handshake before its session call, so
// the probe opens a session, in a throwaway FACTORY_HOME_OVERRIDE made the
// daemon's way; no model turn. The login is checked by the caller.
export async function probeDroidJsonRpc(bin, { env = process.env, spawnImpl = spawn, timeoutMs = 15000 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-droid-probe-'));
  try {
    prepareDroidHome(home, env);
    return await probeInitialize(bin, {
      args: droidArgs(home),
      label: 'Droid',
      method: 'droid.initialize_session',
      requestId: '1',
      request: {
        jsonrpc: '2.0',
        type: 'request',
        factoryApiVersion: DROID_API_VERSION,
        factoryProtocolVersion: DROID_PROTOCOL_VERSION,
        params: { machineId: 'superagent-setup', cwd: home, autoRejectPermissionRequests: true, disableBuiltinSkills: true },
      },
      // The reply lists every model the account can use.
      maxBytes: 262_144,
      validate: droidHandshakeProblem,
      env: { ...env, FACTORY_HOME_OVERRIDE: home },
      spawnImpl, timeoutMs,
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
