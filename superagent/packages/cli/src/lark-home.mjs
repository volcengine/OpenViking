// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homeDir } from '../../daemon/src/platform/index.mjs';

// SuperAgent keeps its own lark-cli config home: profiles made by setup must not
// land in, or read from, the operator's everyday lark-cli config.
export function superagentLarkCliConfigDir(env = process.env) {
  return path.join(homeDir(env) || os.homedir(), '.ov-superagent', 'lark-cli');
}

// Where setup put the profile before the dedicated home existed: the operator's
// configured home first, then the platform defaults.
export function legacyLarkCliConfigDirs(env = process.env) {
  const owned = path.resolve(superagentLarkCliConfigDir(env));
  const home = homeDir(env) || os.homedir();
  const candidates = [
    env.LARKSUITE_CLI_CONFIG_DIR,
    env.XDG_CONFIG_HOME && path.join(env.XDG_CONFIG_HOME, 'lark-cli'),
    path.join(home, '.config', 'lark-cli'),
    env.APPDATA && path.join(env.APPDATA, 'lark-cli'),
  ].filter(Boolean).map(candidate => path.resolve(candidate));
  return [...new Set(candidates)].filter(candidate => candidate !== owned);
}

function readConfig(directory, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(path.join(directory, 'config.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.apps) ? parsed : null;
  } catch {
    return null;
  }
}

// Copies only the named profiles out of a legacy config. Other profiles, such
// as the operator's own apps, stay where they are.
export function migrateLarkCliProfiles(profiles, { env = process.env, fsImpl = fs } = {}) {
  const wanted = [...new Set((profiles ?? []).filter(name => typeof name === 'string' && name))];
  if (wanted.length === 0) return { migrated: [], missing: [] };

  const owned = superagentLarkCliConfigDir(env);
  const ownedConfig = readConfig(owned, fsImpl) ?? { apps: [] };
  const present = new Set(ownedConfig.apps.map(app => app?.name).filter(Boolean));
  const missing = new Set(wanted.filter(name => !present.has(name)));
  const migrated = [];
  for (const directory of legacyLarkCliConfigDirs(env)) {
    if (missing.size === 0) break;
    const config = readConfig(directory, fsImpl);
    if (!config) continue;
    for (const app of config.apps) {
      if (!missing.has(app?.name)) continue;
      ownedConfig.apps.push(structuredClone(app));
      present.add(app.name);
      missing.delete(app.name);
      migrated.push(app.name);
    }
  }

  if (migrated.length > 0) {
    fsImpl.mkdirSync(owned, { recursive: true, mode: 0o700 });
    const configFile = path.join(owned, 'config.json');
    fsImpl.writeFileSync(configFile, `${JSON.stringify(ownedConfig, null, 2)}\n`, { mode: 0o600 });
    try { fsImpl.chmodSync(configFile, 0o600); } catch {}
  }
  return { migrated, missing: [...missing] };
}
