// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { homeDir as platformHomeDir, localSocketPath } from '../../daemon/src/platform/index.mjs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  CONTROL_ENV_MAX_BYTES,
  loadDeploymentManifest,
  consoleTargetsFor,
} = require('../../../deployment-config.cjs');

function parseConsoleTargets(raw) {
  if (Buffer.byteLength(raw) > CONTROL_ENV_MAX_BYTES) {
    throw new Error(`OV_SUPERAGENT_CONSOLE_TARGETS_JSON exceeds ${CONTROL_ENV_MAX_BYTES} bytes`);
  }
  let value;
  try { value = JSON.parse(raw); } catch {
    throw new Error('OV_SUPERAGENT_CONSOLE_TARGETS_JSON must be valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) {
    throw new Error('OV_SUPERAGENT_CONSOLE_TARGETS_JSON must be a non-empty object');
  }
  return Object.fromEntries(Object.entries(value).map(([id, spec]) => {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id) || ['all', 'console', 'web', 'updater'].includes(id)) {
      throw new Error(`invalid console target id: ${id}`);
    }
    const expectedApp = `superagent-${id}`;
    if (spec?.app !== expectedApp) throw new Error(`${id}.app must be ${expectedApp}`);
    if (spec?.readyUrl !== `http://127.0.0.1:${new URL(spec?.readyUrl).port}/ready`
      || !/^http:\/\/127\.0\.0\.1:\d+\/ready$/.test(spec.readyUrl)) {
      throw new Error(`${id}.readyUrl must be a loopback ready endpoint`);
    }
    return [id, Object.freeze({
      app: expectedApp,
      config: 'ecosystem.config.cjs',
      readyUrl: spec.readyUrl,
    })];
  }));
}

// Read on every call: the manifest can gain an instance while the console
// runs. OV_SUPERAGENT_CONSOLE_TARGETS_JSON replaces the manifest, for tests.
export function loadTargets(env = process.env) {
  const raw = env.OV_SUPERAGENT_CONSOLE_TARGETS_JSON
    || JSON.stringify(consoleTargetsFor(loadDeploymentManifest(env)));
  return Object.freeze(parseConsoleTargets(raw));
}

export function upgradeTargetNames(targets = loadTargets()) {
  return [...Object.keys(targets), 'all'];
}

export function getTarget(target, targets = loadTargets()) {
  if (typeof target !== 'string' || !Object.hasOwn(targets, target)) {
    throw new Error(`target must be one of: ${upgradeTargetNames(targets).join(', ')}`);
  }
  return targets[target];
}

export function getUpgradeTargets(target, targets = loadTargets()) {
  if (target === 'all') return Object.entries(targets);
  return [[target, getTarget(target, targets)]];
}

export function assertUpgradeTarget(target, targets = loadTargets()) {
  if (typeof target !== 'string' || !upgradeTargetNames(targets).includes(target)) {
    throw new Error(`target must be one of: ${upgradeTargetNames(targets).join(', ')}`);
  }
  return target;
}

// Where the console listens. A POSIX install uses a socket file; Windows has no
// socket files, so the same directory maps to one stable named pipe that the CLI
// and the console both derive without being told.
export function defaultConsoleEndpoint(homeDir = platformHomeDir() || os.homedir()) {
  return localSocketPath(path.join(homeDir, '.ov-superagent'), 'updater', { shared: true });
}

// A named pipe's name says nothing about who answers on it, so the console writes
// a per-install token and an upgrade request has to carry it: a process that
// squats the pipe name without being able to read this file is refused, and the
// CLI cannot be told "published" by anyone but this installation's console.
export function consoleTokenPath(homeDir = platformHomeDir() || os.homedir()) {
  return path.join(homeDir, '.ov-superagent', 'updater.token');
}

export async function readConsoleToken(homeDir = platformHomeDir() || os.homedir()) {
  const token = await readFile(consoleTokenPath(homeDir), 'utf8').catch(() => '');
  const trimmed = String(token).trim();
  return /^[0-9a-f]{32,}$/i.test(trimmed) ? trimmed : '';
}

export function defaultReleaseLink(homeDir = platformHomeDir() || os.homedir()) {
  return path.join(homeDir, '.ov-superagent', 'current');
}
