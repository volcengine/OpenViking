// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import { createRequire } from 'node:module';
import * as platform from './platform/index.mjs';
const artifactPlatforms = createRequire(import.meta.url)('../../console/artifact-platforms.json');

export const TERMUX_ARM64 = 'termux-arm64';

// Termux adapts the existing archive during installation and upgrade.
export function upgradeArtifactId(hostId) {
  return hostId === TERMUX_ARM64 ? 'linux-arm64' : hostId;
}

// Product support policy lives here, rather than in the OS implementations.
export function capabilitiesFor(implementation) {
  const hostId = implementation.hostPlatformId;
  const artifact = artifactPlatforms[upgradeArtifactId(hostId)];
  // `release` publishes tar.gz archives the console installs itself, so it needs
  // the POSIX release layout; `installer` publishes Windows ZIP previews through
  // the PowerShell installer the release ships (see console/src/windows-installer.mjs).
  const upgrade = artifact?.upgrade === 'installer'
    || (artifact?.upgrade === 'release' && implementation.supportsShellScripts === true);
  return Object.freeze({
    // Allow incidental Termux compatibility without declaring platform support.
    console: Boolean(artifactPlatforms[hostId]) || hostId === TERMUX_ARM64,
    upgrade,
    autostart: implementation.loginService !== null,
    connectors: Object.freeze({ email: true }),
  });
}
export const capabilities = capabilitiesFor(platform);
