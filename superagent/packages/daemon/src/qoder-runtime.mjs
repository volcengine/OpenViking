// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Qoder runtime helpers: SDK discovery, CLI resolution, authentication, and the
// model catalogue translation. The runtime itself lives in qoder.mjs; this file
// keeps what can be decided before a session exists (setup probes, availability,
// configuration) away from the transport.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

import { findExecutable } from './platform/index.mjs';

const execFile = promisify(execFileCallback);

export const QODER_RUNTIME_ID = 'qoder';

// The CN SDK starts qoderclicn; the Global SDK starts qodercli. Both speak the
// same API, so the site only chooses a package name and an environment name.
export const QODER_SDK_PACKAGES = Object.freeze({
  cn: '@qodercn-ai/qodercn-agent-sdk',
  global: '@qoder-ai/qoder-agent-sdk',
});

// 1.1.103 is the version this integration was verified against. The SDK's own
// handshake still decides compatibility; this floor only turns an obviously
// ancient binary into a clear setup error instead of a protocol mismatch.
export const QODER_MINIMUM_CLI = Object.freeze({ major: 1, minor: 0, patch: 0 });

export function qoderSite(config = {}) {
  return config.qoderSite === 'global' ? 'global' : 'cn';
}

export function qoderSdkSpecifier(config = {}) {
  return QODER_SDK_PACKAGES[qoderSite(config)];
}

export function qoderConfigDirEnv(config = {}) {
  return qoderSite(config) === 'global' ? 'QODER_CONFIG_DIR' : 'QODERCN_CONFIG_DIR';
}

export function qoderTokenEnvVars(config = {}) {
  return qoderSite(config) === 'global'
    ? ['QODER_PERSONAL_ACCESS_TOKEN', 'QODERCN_PERSONAL_ACCESS_TOKEN']
    : ['QODERCN_PERSONAL_ACCESS_TOKEN', 'QODER_PERSONAL_ACCESS_TOKEN'];
}

export function qoderDefaultConfigDir(config = {}, env = process.env) {
  const home = env.HOME || os.homedir();
  return path.join(home, qoderSite(config) === 'global' ? '.qoder' : '.qoder-cn');
}

// The CLI's config home: the instance's, the environment's, or the site's
// default. Workers read their session files from its projects/ folder.
export function qoderConfigHome(config = {}, env = process.env) {
  return String(config.qoderConfigDir ?? '').trim()
    || env[qoderConfigDirEnv(config)]
    || qoderDefaultConfigDir(config, env);
}

export function parseQoderVersion(output) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(output ?? ''));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: match[0],
  };
}

export function assertSupportedQoderVersion(output) {
  const version = parseQoderVersion(output);
  if (!version) throw new Error('qodercli --version returned an unrecognised version');
  const minimum = `${QODER_MINIMUM_CLI.major}.${QODER_MINIMUM_CLI.minor}.${QODER_MINIMUM_CLI.patch}`;
  const numeric = version.major * 1_000_000 + version.minor * 1_000 + version.patch;
  const floor = QODER_MINIMUM_CLI.major * 1_000_000
    + QODER_MINIMUM_CLI.minor * 1_000 + QODER_MINIMUM_CLI.patch;
  if (numeric < floor) {
    throw new Error(`qodercli ${version.raw} is too old; update to ${minimum} or newer`);
  }
  return version;
}

export async function probeQoderVersion(bin, env = process.env) {
  try {
    const { stdout, stderr } = await execFile(bin, ['--version'], {
      env,
      timeout: 15_000,
      windowsHide: true,
    });
    const raw = String(stdout || stderr || '').trim();
    return { ok: true, raw, version: parseQoderVersion(raw) };
  } catch (error) {
    return { ok: false, raw: '', version: null, error };
  }
}

// A directory that is itself the SDK package (QODER_SDK_PATH points into an
// npm install) or a node_modules root both work: the package manifest's entry
// is preferred, then Node's own resolver.
function packageEntry(directory, specifier) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (specifier && manifest.name && manifest.name !== specifier) return null;
    const exported = manifest.exports?.['.'];
    const target = typeof exported === 'string'
      ? exported
      : exported?.default ?? exported?.require ?? exported?.import;
    const relative = target || manifest.module || manifest.main || 'dist/index.js';
    const file = path.resolve(directory, relative);
    return fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

export function resolveQoderSdkEntry(config = {}) {
  const specifier = qoderSdkSpecifier(config);
  const configured = String(config.qoderSdkPath ?? '').trim();
  const require = createRequire(import.meta.url);
  if (configured) {
    const resolved = path.resolve(configured);
    try {
      if (fs.statSync(resolved).isDirectory()) {
        const direct = packageEntry(resolved, specifier);
        if (direct) return direct;
        try {
          return require.resolve(specifier, { paths: [resolved, path.dirname(resolved)] });
        } catch {
          return null;
        }
      }
      return fs.existsSync(resolved) ? resolved : null;
    } catch {
      return null;
    }
  }
  try {
    return require.resolve(specifier);
  } catch {
    return null;
  }
}

export function qoderSdkResolvable(config = {}) {
  return Boolean(resolveQoderSdkEntry(config));
}

export async function loadQoderSdk(config = {}) {
  const entry = resolveQoderSdkEntry(config);
  if (entry) return import(pathToFileURL(entry).href);
  const specifier = qoderSdkSpecifier(config);
  try {
    return await import(specifier);
  } catch (error) {
    throw new Error(
      `Qoder Agent SDK is not available (${specifier}). Install it where the daemon runs, or set QODER_SDK_PATH. ${error?.message ?? ''}`.trim(),
    );
  }
}

// The command the daemon hands the SDK. A bare name is looked up on PATH the
// same way every other runtime's *_BIN is. Empty means "let the SDK resolve
// its bundled or locally installed CLI", which is also what the SDK documents.
export function qoderCliBin(config = {}, env = process.env, lookups = {}) {
  const find = lookups.findExecutable ?? findExecutable;
  const exists = lookups.exists ?? ((file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  });
  const candidates = [config.qoderBin, env.QODERCLI_PATH]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) || candidate.includes('/') || candidate.includes('\\')) {
      if (exists(candidate)) return candidate;
      continue;
    }
    const found = find(candidate, env);
    if (found) return found;
  }
  for (const name of ['qoderclicn', 'qodercli']) {
    const found = find(name, env);
    if (found) return found;
  }
  return '';
}

export function qoderToken(config = {}, env = process.env) {
  for (const name of qoderTokenEnvVars(config)) {
    const value = String(env[name] ?? '').trim();
    if (value) return value;
  }
  return String(config.qoderAccessToken ?? '').trim();
}

// A PAT (or a Service Account injected by the host) is the unattended default;
// qodercliAuth() reuses the signed-in user's CLI session and is what a
// workstation install already has.
export function qoderAuthOptions(sdk, config = {}, env = process.env) {
  const token = qoderToken(config, env);
  if (token) return { mode: 'token', auth: sdk.accessToken(token) };
  return { mode: 'local', auth: sdk.qodercliAuth() };
}

export function qoderAuthConfigured(config = {}, env = process.env) {
  if (qoderToken(config, env)) return true;
  try {
    return fs.existsSync(path.join(qoderConfigHome(config, env), '.auth'));
  } catch {
    return false;
  }
}

// Only an explicit, non-empty configuration dir is forwarded. Otherwise the
// SDK and CLI see the inherited environment and the user's normal config home.
export function qoderLaunchEnv(config = {}, env = process.env) {
  const overrides = {};
  const configured = String(config.qoderConfigDir ?? '').trim();
  if (configured) overrides[qoderConfigDirEnv(config)] = configured;
  const home = String(config.qoderHome ?? '').trim();
  if (home) overrides.HOME = home;
  return overrides;
}

// ModelInfo -> the catalogue shape the coordinator reads. Qoder reports the
// value the CLI accepts, a display name, and per-model thinking levels.
export function qoderModelEntries(models, currentModel = '') {
  return (Array.isArray(models) ? models : []).map((model) => {
    const id = String(model?.value ?? model?.id ?? model?.key ?? '');
    if (!id) return null;
    const thinking = model?.thinking_config?.enabled?.efforts
      ?? model?.thinkingConfig?.enabled?.efforts
      ?? {};
    return {
      id,
      name: model?.displayName ?? model?.display_name ?? undefined,
      resolvedModel: model?.serverModel?.key ?? undefined,
      efforts: Object.keys(thinking ?? {}),
      isDefault: Boolean(model?.isDefault ?? model?.is_default ?? (currentModel && id === currentModel)),
    };
  }).filter(Boolean);
}
