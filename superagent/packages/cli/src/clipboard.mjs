// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import * as defaultPlatform from '../../daemon/src/platform/index.mjs';

import { spawn } from 'node:child_process';
import { onPath } from './browser.mjs';

// The program that takes text for the clipboard, by the one that opens links
// on the same desktop.
const BESIDE = {
  open: [['pbcopy']],
  'explorer.exe': [['clip.exe']],
  'xdg-open': [['wl-copy'], ['xclip', '-selection', 'clipboard']],
  'termux-open-url': [['termux-clipboard-set']],
};

// [program, ...args] for the clipboard the person at this terminal pastes from,
// or null: over ssh this machine's own is not theirs.
export function clipboardCommand(env = process.env, { platform = defaultPlatform, has = onPath } = {}) {
  if (env.SSH_CONNECTION || env.SSH_TTY) return null;
  const opener = env.WSL_DISTRO_NAME ? 'explorer.exe' : platform.urlOpenCommand(env);
  return (BESIDE[opener] ?? []).find(([program]) => has(program, env)) ?? null;
}

function feed([program, ...args], text, { env, spawnImpl }) {
  return new Promise((resolve) => {
    try {
      const child = spawnImpl(program, args, { stdio: ['pipe', 'ignore', 'ignore'], env });
      child.on('error', () => resolve(false));
      child.on('exit', (code) => resolve(code === 0));
      child.stdin.on('error', () => {});
      child.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
}

// Copies text for the person at this terminal. Resolves with whether that is
// certain: a program of this desktop says so. Without one the terminal is asked
// to, which reaches their own computer from a server too (OSC 52, or through
// tmux, which keeps the sequence to itself): some leave that off, and none
// answers.
export async function copyText(text, { env = process.env, output = process.stdout, command = clipboardCommand(env), spawnImpl = spawn } = {}) {
  if (command && await feed(command, text, { env, spawnImpl })) return true;
  if (!env.TMUX || !await feed(['tmux', 'load-buffer', '-w', '-'], text, { env, spawnImpl })) {
    output.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`);
  }
  return false;
}
