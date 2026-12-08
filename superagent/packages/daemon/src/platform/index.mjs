// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// Keep this graph synchronous so CJS configuration can require the same facade.
import * as posix from './posix.mjs';
import * as win32 from './win32.mjs';
import * as termux from './termux.mjs';

// Complete OS adapter interface. All implementations must export exactly this
// set; platform-interface.test.mjs also checks that the facade exposes each key.
export const interfaceKeys = Object.freeze([
  'codingShell',
  'spawn',
  'execFile',
  'spawnDetached',
  'processOptions',
  'normalizeEnvironment',
  'findExecutable',
  'executableInvocation',
  'isNamedPipe',
  'localSocketPath',
  'homeDir',
  'legacyRuntimeHomeDir',
  'binName',
  'expandHome',
  'linkConfig',
  'onShutdown',
  'terminateProcessTree',
  'assertPrivateDirectory',
  'preparePrivateDirectory',
  'urlOpenCommand',
  'maxCommandLineLength',
  'supportsPosixSignals',
  'supportsFileModes',
  'supportsShellScripts',
  'pathDelimiter',
  'loginService',
  'systemEnvironmentKeys',
  'hostPlatformId',
  'environmentCaseSensitive',
  'directoryLinkType',
]);
const implementation = process.platform === 'win32' ? win32 : process.platform === 'android' ? termux : posix;
export const {
  codingShell,
  spawn,
  execFile,
  spawnDetached,
  processOptions,
  normalizeEnvironment,
  findExecutable,
  executableInvocation,
  isNamedPipe,
  localSocketPath,
  homeDir,
  legacyRuntimeHomeDir,
  binName,
  expandHome,
  linkConfig,
  onShutdown,
  terminateProcessTree,
  assertPrivateDirectory,
  preparePrivateDirectory,
  urlOpenCommand,
  maxCommandLineLength,
  supportsPosixSignals,
  supportsFileModes,
  supportsShellScripts,
  pathDelimiter,
  loginService,
  systemEnvironmentKeys,
  hostPlatformId,
  environmentCaseSensitive,
  directoryLinkType,
} = implementation;
