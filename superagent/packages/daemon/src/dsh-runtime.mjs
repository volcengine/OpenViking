// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshInvocation } from '../../../managed-dsh.cjs';

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isSeq, parseDocument } from 'yaml';
import { sanitizeAgentChildEnv } from './process-utils.mjs';
import { preparePrivateDirectory } from './private-temp.mjs';
import { getRuntimeDefinition } from './runtime-catalog.mjs';
import { DSH_HOME_SHARED, dshAgentsHomePath, dshHomePath, dshHostHome } from './dsh-config.mjs';

const RUNTIME = getRuntimeDefinition('dsh');
// What SuperAgent adds to DSH: the host plugin, by the patch that loads it.
const DSH_HOST_PATCH = fileURLToPath(new URL('../../dsh-plugin/cordis.patch.yml', import.meta.url));
// The oldest DSH the host plugin was tested on (its package.json `engines.dsh`
// says the same, which DSH itself enforces); older releases are refused. There
// is no upper bound: a newer DSH that breaks the plugin is reported at start
// with DSH's own reason (see dsh-host/manager.mjs), so the version number does
// not have to predict it.
const DSH_MINIMUM = '0.3.0-rc.4';
// Releases the live DSH suites (OV_SUPERAGENT_REQUIRE_DSH=1) passed on. Any
// other release at or above the minimum starts with a warning.
export const DSH_TESTED = Object.freeze(['0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-rc.2', '0.4.1-alpha.1']);
// What setup and the docs tell people to run: npm's current release, not a pin.
export const DSH_INSTALL_COMMAND = 'npm i -g @deepseek-ai/dsh';
// The full set DSH understands for a route (`llm-pi-ai/src/catalog.ts`); which
// of them a model offers is answered per model by `superagent/llm/model/info`.
export const DSH_EFFORTS = RUNTIME?.efforts
  ?? Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
// The built-in route the adapter falls back on when a requested one is unknown.
// Operator routes live in DSH's own settings document, not in this process.
export const DSH_DEFAULT_MODEL = 'deepseek-official/deepseek-flash';

// The DSH profile the host runs on: agent tools live in presets there, so a
// session gets those of its own role and none by default.
export const DSH_PROFILE = 'sdk-preset';
// The profile earlier releases ran on. Its settings are carried over once.
const DSH_FORMER_PROFILE = 'sdk';
const profilePatch = (home, profile) => path.join(home, 'profiles', profile, 'cordis.patch.yml');

/**
 * The `llm-pi-ai` settings document of one instance. DSH's settings service
 * writes it, and it is the single source of truth for model configuration, so
 * the daemon and the CLI only read it.
 * @param {object} options
 * @param {string} options.dataDir - the instance data directory.
 * @returns {string} the absolute path, whether or not it exists yet.
 */
export function dshProfilePatchPath({ dataDir, dshHomeMode = 'isolated', homeDir } = {}) {
  return profilePatch(dshHomePath({ dataDir, mode: dshHomeMode, homeDir }), DSH_PROFILE);
}

const documentRows = (document) => (isSeq(document.contents) ? document.contents.items : []);
const rowId = (row) => (isMap(row) ? row.get('id') : undefined);

/**
 * Carry the settings document of the former profile over to the one the host
 * runs on. Once per instance: a route removed afterwards does not come back.
 * The former document stays where it is, as the backup.
 *
 * A home of the instance's own takes the document as it is. A home shared with
 * the owner's DSH takes only the model routes, the one thing SuperAgent ever
 * wrote there, and so does a profile that has settings already; what that
 * profile says itself is never replaced.
 * @returns {boolean} whether the profile's document was written.
 */
export function migrateDshProfile({ dataDir, dshHomeMode = 'isolated', homeDir } = {}) {
  const marker = path.join(dataDir, 'dsh', 'profile-migrated');
  if (fs.existsSync(marker)) return false;
  const home = dshHomePath({ dataDir, mode: dshHomeMode, homeDir });
  let former;
  try { former = fs.readFileSync(profilePatch(home, DSH_FORMER_PROFILE), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  const target = profilePatch(home, DSH_PROFILE);
  let current = '';
  try { current = fs.readFileSync(target, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const document = parseDocument(current);
  const rows = documentRows(document);
  let content = null;
  if (dshHomeMode !== DSH_HOME_SHARED && document.errors.length === 0 && rows.length === 0) {
    content = former;
  } else if (document.errors.length === 0 && !rows.some((row) => rowId(row) === 'llm-pi-ai')) {
    const routes = documentRows(parseDocument(former)).find((row) => rowId(row) === 'llm-pi-ai');
    if (routes) {
      if (rows.length === 0) document.contents = document.createNode([]);
      document.add(routes);
      content = document.toString();
    }
  }
  if (content !== null) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, target);
  }
  fs.writeFileSync(marker, '', { mode: 0o600 });
  return content !== null;
}

/**
 * Content hash of the settings document, never its mtime: DSH rewrites the
 * document through its settings service, and a touched-but-identical file must
 * not restart the process (design §4.4).
 * @param {object} options
 * @param {string} options.dataDir - the instance data directory.
 * @returns {string|null} lowercase sha256 hex, or null when there is no document.
 */
export function dshProfilePatchHash({ dataDir, dshHomeMode = 'isolated', homeDir } = {}) {
  try {
    return createHash('sha256').update(fs.readFileSync(dshProfilePatchPath({ dataDir, dshHomeMode, homeDir }))).digest('hex');
  } catch {
    return null;
  }
}

// The protocol of the host plugin (packages/dsh-plugin/src/protocol.ts) and the
// methods each caller depends on. A session connection has no method that
// changes settings or credentials: those are the private pipe's.
export const DSH_HOST_PROTOCOL = 'superagent-dsh-host';
export const DSH_HOST_PROTOCOL_VERSION = 3;
export const DSH_SESSION_METHODS = Object.freeze([
  'session/open', 'session/resume', 'session/fork', 'session/steer', 'session/cancel', 'session/wait',
  'session/check-inputs', 'session/transcript',
  'superagent/llm/models', 'superagent/llm/model/info', 'superagent/session/model/select',
]);
export const DSH_CONTROL_METHODS = Object.freeze([
  'superagent/llm/models', 'superagent/settings/describe', 'superagent/settings/mutate',
  'superagent/credentials/set', 'superagent/credentials/unset',
]);

/**
 * Whether a `superagent/hello` or `session/bind` reply is the host this release drives.
 * @param hello - the reply result.
 * @param methods - methods the caller will use.
 * @returns true when the protocol, its version, and every method match.
 */
export function dshHostSupports(hello, methods) {
  return hello?.protocol === DSH_HOST_PROTOCOL
    && Number.isSafeInteger(hello?.version) && hello.version >= DSH_HOST_PROTOCOL_VERSION
    && Array.isArray(hello?.methods)
    && methods.every(method => hello.methods.includes(method));
}

// JSON-RPC code the host answers while a DSH service has not activated yet.
// `credentials` is the one that lags: it appeared ~1s after the host began
// answering, so every caller retries this code and nothing else.
export const DSH_NOT_READY_CODE = -32002;
// 100/200/400 then a 400ms floor, bounded by a 3s ceiling: the observed
// activation window is ~1s, and an unbounded retry would outlive the caller's
// own timeout.
const NOT_READY_BACKOFF_MS = Object.freeze([100, 200, 400]);
const NOT_READY_CEILING_MS = 3_000;

/**
 * Whether an error is the host's "service not mounted yet" answer.
 * @param error - the rejection from an SDK request.
 * @returns true for the retryable NOT_READY code only.
 */
export function isDshNotReady(error) {
  return error?.code === DSH_NOT_READY_CODE || error?.rpcCode === DSH_NOT_READY_CODE;
}

/**
 * Retry a request while the host reports NOT_READY. Every other error is
 * rethrown on the first attempt, so a real failure never costs 3 seconds.
 * @param run - issues one request attempt.
 * @param options.backoff - backoff schedule in milliseconds.
 * @param options.ceilingMs - total retry budget.
 * @param options.sleep - injectable timer for tests.
 * @param options.now - injectable clock for tests.
 * @returns the first successful result.
 */
export async function retryDshNotReady(run, {
  backoff = NOT_READY_BACKOFF_MS, ceilingMs = NOT_READY_CEILING_MS,
  sleep = defaultSleep, now = Date.now,
} = {}) {
  const deadline = now() + ceilingMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!isDshNotReady(error)) throw error;
      const wait = backoff[attempt] ?? backoff[backoff.length - 1];
      if (now() + wait > deadline) throw error;
      await sleep(wait);
    }
  }
}

function defaultSleep(ms) {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function numeric(value, version) {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new Error(`invalid DSH version: ${version}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`invalid DSH version: ${version}`);
  return number;
}

// DSH Desktop's Electron launcher sometimes prints nothing on stdout and logs
// the version to stderr; setup and the daemon read version text the same way.
export function dshVersionText(stdout, stderr = '') {
  const direct = String(stdout ?? '').trim();
  if (direct) return direct;
  // Any 0.x release, but never the tail of a longer dotted number such as a
  // Chromium version, which the launcher may log beside it.
  return String(stderr ?? '').match(/(?<![\w.])0\.\d+\.\d+(?:-[\w.]+)?\b/)?.[0] ?? '';
}

export function parseDshVersion(value) {
  const raw = String(value ?? '').trim();
  const match = SEMVER.exec(raw);
  if (!match) throw new Error(`invalid DSH version: ${raw || '(empty)'}; expected semver such as 0.2.2-rc.1`);
  return Object.freeze({
    raw,
    major: numeric(match[1], raw),
    minor: numeric(match[2], raw),
    patch: numeric(match[3], raw),
    prerelease: Object.freeze((match[4] ?? '').split('.').filter(Boolean).map(part => /^\d+$/.test(part) ? numeric(part, raw) : part)),
  });
}

function compareIdentifiers(left, right) {
  if (left === right) return 0;
  if (typeof left === 'number' && typeof right === 'string') return -1;
  if (typeof left === 'string' && typeof right === 'number') return 1;
  return left < right ? -1 : 1;
}

export function compareDshVersions(left, right) {
  const a = typeof left === 'string' ? parseDshVersion(left) : left;
  const b = typeof right === 'string' ? parseDshVersion(right) : right;
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const comparison = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (comparison) return comparison;
  }
  return 0;
}

export function assertSupportedDshVersion(value) {
  const version = parseDshVersion(value);
  if (compareDshVersions(version, DSH_MINIMUM) < 0) {
    throw new Error(`unsupported DSH version ${version.raw}; requires ${DSH_MINIMUM} or newer (${DSH_INSTALL_COMMAND})`);
  }
  return version.raw;
}

export function isTestedDshVersion(value) {
  return DSH_TESTED.includes(String(value ?? '').trim());
}

export function assertDshNodeVersion(value = process.versions.node) {
  const version = parseDshVersion(value);
  if (version.major < 24 || (version.major === 24 && version.minor < 9)) {
    throw new Error(`dsh requires Node >= 24.9 (daemon runs ${version.raw})`);
  }
  return version.raw;
}

export function parseDshModel(value) {
  const raw = String(value ?? '').trim() || DSH_DEFAULT_MODEL;
  const slash = raw.indexOf('/');
  const provider = slash < 0 ? 'deepseek-official' : raw.slice(0, slash);
  const model = slash < 0 ? raw : raw.slice(slash + 1);
  if (!provider || !model) throw new Error(`invalid DSH model: ${raw}; expected provider/model`);
  return { provider, model };
}

export function prepareDshEnvironment(dataDir, { dshHomeMode = 'isolated', homeDir } = {}) {
  const root = preparePrivateDirectory(path.join(dataDir, 'dsh'));
  const home = dshHomePath({ dataDir, mode: dshHomeMode, homeDir });
  const agents = dshAgentsHomePath({ dataDir, mode: dshHomeMode, homeDir });
  // Everything that starts DSH comes through here, so nothing reads the
  // profile's settings before they were carried over.
  migrateDshProfile({ dataDir, dshHomeMode, homeDir });
  return {
    root,
    // Never chmod or create the host's shared configuration roots. They belong
    // to DSH and the other agent CLIs, not to this instance. The one thing
    // written there is above: the model routes SuperAgent keeps in the profile
    // it runs on, once, when that profile has none (migrateDshProfile).
    home: dshHomeMode === DSH_HOME_SHARED ? home : preparePrivateDirectory(home),
    agents: dshHomeMode === DSH_HOME_SHARED ? agents : preparePrivateDirectory(agents),
  };
}

export function sanitizeDshEnv(environment, {
  profile = '', actions = null, cliBins = [], dataDir, execPath = process.execPath,
  dshHomeMode = 'isolated', homeDir = dshHostHome(environment),
} = {}) {
  const safeEnv = sanitizeAgentChildEnv(environment, { profile, actions, cliBins });
  for (const key of Object.keys(safeEnv)) if (/^DSH_/i.test(key)) delete safeEnv[key];
  if (!dataDir) throw new Error('dsh dataDir is required');
  const directories = prepareDshEnvironment(dataDir, { dshHomeMode, homeDir });
  Object.assign(safeEnv, {
    DSH_HOME: directories.home,
    DSH_AGENTS_HOME: directories.agents,
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_TELEMETRY_DISABLED: '1',
  });
  const inherited = (safeEnv.PATH || '/usr/bin:/bin').split(path.delimiter).filter(Boolean);
  const nodeDirectory = path.dirname(execPath);
  safeEnv.PATH = [nodeDirectory, ...inherited.filter(entry => entry !== nodeDirectory)].join(path.delimiter);
  return safeEnv;
}

// The patch deliberately carries no `llm-pi-ai` entry: model routes live in the
// profile's own document (dshProfilePatchPath). A provider section here would
// make `superagent/settings/mutate` answer "overridden by a home patch or
// command-line overlay", so the CLI would be editing a document nothing reads.
export function dshCommand({ bin = 'dsh' } = {}) {
  return dshInvocation(bin, ['--profile', DSH_PROFILE, '--patch', DSH_HOST_PATCH]);
}
