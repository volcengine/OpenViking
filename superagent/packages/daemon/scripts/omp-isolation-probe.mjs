// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Run under Bun against the exact OMP package the daemon launches. This module
// deliberately imports only path/settings discovery APIs: never discoverExtensions,
// discoverAndLoadExtensions or createAgentSession, which evaluate extension code.
const [packageRoot, cwd] = process.argv.slice(2);
if (!packageRoot || !cwd) throw new Error('usage: omp-isolation-probe.mjs <omp-package-root> <cwd>');

const load = (relative) => import(pathToFileURL(path.join(packageRoot, relative)).href);
const { Settings } = await load('src/config/settings.ts');
const { cfgExtensions, cfgDisabledExtensions } = await load('src/extensibility/settings.ts');
const { initializeWithSettings } = await load('src/capability/index.ts');
const { discoverExtensionPaths } = await load('src/extensibility/extensions/loader.ts');
const { listOmpExtensionRoots } = await load('src/discovery/omp-extension-roots.ts');
const utilsEntry = Bun.resolveSync('@oh-my-pi/pi-utils/dirs', path.join(packageRoot, 'src', 'sdk.ts'));
const { getAgentDir } = await import(pathToFileURL(utilsEntry).href);

const settings = await Settings.loadReadOnly({ cwd, agentDir: getAgentDir() });
const configured = cfgExtensions.get(settings);
const disabled = cfgDisabledExtensions.get(settings);
const release = initializeWithSettings(settings);
try {
  const extensions = await discoverExtensionPaths(configured, cwd, disabled, {
    ambient: true,
    includeAmbientHooks: true,
  });
  const roots = await listOmpExtensionRoots({
    cwd,
    home: process.env.HOME,
    extensionRoots: {
      explicit: [],
      configured,
      configuredLevel: settings.extensionsSourceLevel(),
      mode: 'merge',
    },
  });
  process.stdout.write(`${JSON.stringify({
    configured,
    disabled,
    extensions,
    roots,
    agentDir: settings.getAgentDir(),
  })}\n`);
} finally {
  release();
}
process.exit(0);
