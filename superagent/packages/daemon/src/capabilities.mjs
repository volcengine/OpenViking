// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import { createRequire } from 'node:module';
import * as platform from './platform/index.mjs';
const artifactPlatforms = createRequire(import.meta.url)('../../console/artifact-platforms.json');

// Console availability is independent of published artifacts and upgrades.
const CONSOLE_PLATFORMS = Object.freeze([
  'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64',
]);

// Product support policy lives here, rather than in the OS implementations.
export function capabilitiesFor(implementation) {
  const artifact = artifactPlatforms[implementation.hostPlatformId];
  // `release` publishes tar.gz archives the console installs itself, so it needs
  // the POSIX release layout; `installer` publishes Windows ZIP previews through
  // the PowerShell installer the release ships (see console/src/windows-installer.mjs).
  const upgrade = artifact?.upgrade === 'installer'
    || (artifact?.upgrade === 'release' && implementation.supportsShellScripts === true);
  return Object.freeze({
    console: CONSOLE_PLATFORMS.includes(implementation.hostPlatformId),
    upgrade,
    autostart: implementation.loginService !== null,
    connectors: Object.freeze({ email: true }),
  });
}
export const capabilities = capabilitiesFor(platform);
