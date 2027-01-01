// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { clipboardCommand, copyText } from '../src/clipboard.mjs';

const on = (opener) => ({ urlOpenCommand: () => opener });
const only = (...names) => (name) => names.includes(name);

test('the clipboard is the one the owner pastes from: this desktop\'s, and never a server\'s', () => {
  const command = (opener, has, env = {}) => clipboardCommand(env, { platform: on(opener), has });
  assert.deepEqual(command('open', only('pbcopy')), ['pbcopy']);
  assert.deepEqual(command('explorer.exe', only('clip.exe')), ['clip.exe']);
  assert.deepEqual(command('xdg-open', only('wl-copy', 'xclip')), ['wl-copy']);
  assert.deepEqual(command('xdg-open', only('xclip')), ['xclip', '-selection', 'clipboard']);
  assert.equal(command('xdg-open', only()), null);
  assert.equal(command(null, only('xclip')), null);
  assert.deepEqual(command(null, only('clip.exe'), { WSL_DISTRO_NAME: 'Ubuntu' }), ['clip.exe']);
  assert.equal(command('open', only('pbcopy'), { SSH_CONNECTION: '10.0.0.2 1 10.0.0.1 22' }), null);
});

test('a copy is certain when a program of this machine took it; else the terminal is asked, through tmux inside it', async () => {
  const copy = async ({ command = null, env = {}, codes = {} }) => {
    const calls = [];
    let asked = '';
    const spawnImpl = (program, args) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough() });
      let fed = '';
      child.stdin.on('data', (chunk) => { fed += chunk; });
      child.stdin.on('end', () => {
        calls.push([program, ...args, fed]);
        if (program in codes) child.emit('exit', codes[program]); else child.emit('error', new Error('not there'));
      });
      return child;
    };
    const certain = await copyText('https://x.example/?a=1', { env, output: { write: (text) => { asked += text; } }, command, spawnImpl });
    return { certain, calls, asked };
  };
  const sequence = `\x1b]52;c;${Buffer.from('https://x.example/?a=1').toString('base64')}\x07`;
  const tmux = ['tmux', 'load-buffer', '-w', '-', 'https://x.example/?a=1'];
  assert.deepEqual(await copy({ command: ['pbcopy'], codes: { pbcopy: 0 } }), { certain: true, calls: [['pbcopy', 'https://x.example/?a=1']], asked: '' });
  assert.deepEqual(await copy({}), { certain: false, calls: [], asked: sequence });
  assert.deepEqual(await copy({ command: ['xclip'], codes: { xclip: 1 } }), { certain: false, calls: [['xclip', 'https://x.example/?a=1']], asked: sequence });
  assert.deepEqual(await copy({ env: { TMUX: '/tmp/tmux-0/default' }, codes: { tmux: 0 } }), { certain: false, calls: [tmux], asked: '' });
  // An old tmux does not know -w.
  assert.deepEqual(await copy({ env: { TMUX: '/tmp/tmux-0/default' }, codes: { tmux: 1 } }), { certain: false, calls: [tmux], asked: sequence });
});
