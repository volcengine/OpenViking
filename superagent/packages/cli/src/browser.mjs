// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import * as defaultPlatform from '../../daemon/src/platform/index.mjs';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Opens a page in the browser of the person at this terminal, and says when it
// could not, so that the caller can print the link instead.

export const onPath = (program, env) => (env.PATH ?? '').split(path.delimiter)
  .some((directory) => directory && fs.existsSync(path.join(directory, program)));

// { program, args } that opens a link where the owner sees it, or null.
// $BROWSER comes first: the remote terminals of VS Code and the editors built
// on it set it to a helper that opens the link on the owner's own computer.
// Without it, a session over ssh has no browser to offer: the desktop of the
// machine at the far end, if it has one, is not the one the owner looks at.
export function browserCommand(env = process.env, { platform = defaultPlatform, has = onPath } = {}) {
  const [own] = (env.BROWSER ?? '').split(platform.pathDelimiter ?? ':').map((entry) => entry.trim()).filter(Boolean);
  if (own) {
    const [program, ...args] = own.includes('%s') || !fs.existsSync(own) ? own.split(/\s+/) : [own];
    return { program, args };
  }
  if (env.SSH_CONNECTION || env.SSH_TTY) return null;
  // Under WSL the browser is the one in Windows.
  if (env.WSL_DISTRO_NAME) {
    const program = ['wslview', 'explorer.exe'].find((name) => has(name, env));
    if (program) return { program, args: [] };
  }
  const program = platform.urlOpenCommand(env);
  return program ? { program, args: [] } : null;
}

// Resolves with whether the page opened. An opener that fails says so with its
// exit code, mostly at once; one still running after `settleMs` is taken for the
// browser itself, and `onFailed` runs if it fails after all. explorer.exe exits
// with 1 whatever it did.
export function openInBrowser(url, { env = process.env, platform = defaultPlatform, spawnImpl = spawn, settleMs = 2_000, onFailed = () => {} } = {}) {
  const command = browserCommand(env, { platform });
  if (!command) return Promise.resolve(false);
  const { program } = command;
  const args = command.args.some((argument) => argument.includes('%s'))
    ? command.args.map((argument) => argument.replaceAll('%s', url)) : [...command.args, url];
  return new Promise((resolve) => {
    let timer = null;
    let taken = false;
    const settle = (opened) => {
      clearTimeout(timer);
      if (taken && !opened) onFailed();
      resolve(opened);
    };
    try {
      const child = spawnImpl(program, args, { detached: true, stdio: 'ignore', env });
      child.on('error', () => settle(false));
      child.on('exit', (code) => settle(code === 0 || program === 'explorer.exe'));
      child.unref();
      timer = setTimeout(() => { taken = true; settle(true); }, settleMs);
    } catch {
      settle(false);
    }
  });
}
