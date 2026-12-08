// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import path from 'node:path';
import { chooseInstance, loadInstances } from './instances.mjs';
import { pluginCatalog, readSelection, readPluginStatus, revision, saveSelection,
  selectionFor, settingsFile, validateSelection } from '../../daemon/src/dsh-host/plugin-settings.mjs';

export async function dshPluginCommand(argv, { env = process.env, out = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`) } = {}) {
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { args.push(argv[i]); continue; }
    const key = argv[i].slice(2);
    if (!['instance', 'data-dir', 'revision'].includes(key) || key in flags || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Expected --instance, --data-dir or --revision followed by a value');
    flags[key] = argv[++i];
  }
  const [action, target, ...ids] = args;
  if (!['list', 'show', 'set'].includes(action) || !/^(router|worker|t[0-9]{1,6})$/.test(target ?? '') || (action !== 'set' && ids.length)) {
    throw new Error('Usage: ovsa dsh plugin <list|show|set> <router|worker|t123> [plugin ids...] [--instance ID | --data-dir PATH] [--revision HASH]. set replaces the whole selection; no ids disables all.');
  }
  if (flags.instance && flags['data-dir']) throw new Error('Choose --instance or --data-dir, not both');
  const dataDir = flags['data-dir'] ? path.resolve(flags['data-dir'])
    : (await chooseInstance({ deployment: loadInstances(env), requested: flags.instance })).dataDir;
  const scope = target === 'worker' ? 'defaults' : target;
  const file = settingsFile(dataDir), catalog = pluginCatalog(dataDir, target === 'router' ? 'router' : 'worker');
  if (action === 'list') { out(catalog); return 0; }
  if (action === 'set') {
    if (!flags.revision) throw new Error('Read show first and pass its --revision to set');
    saveSelection(file, scope, validateSelection(catalog, ids), flags.revision);
  }
  const state = readSelection(file), values = selectionFor(state, scope);
  out({ target, revision: revision(state), selected: catalog.filter(row => values[row.id] ?? row.enabled).map(row => row.id),
    lastLoad: readPluginStatus(dataDir, scope),
    ...(action === 'set' ? { saved: true, activation: 'pending: next turn/session load; running work is unchanged' } : {}) });
  return 0;
}
