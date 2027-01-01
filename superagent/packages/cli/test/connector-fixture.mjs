// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// A repository with one working connector, `demo`, in a directory of that name.

// DEMO_MODE=login passes its check only once login.mjs has run.
const PROGRAM = `
import fs from 'node:fs';
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, operation } = JSON.parse(line);
  const say = (value) => console.log(JSON.stringify({ protocol_version: '0.2', type: 'RESULT', request_id: id, ...value }));
  if (operation === 'spec') say({ ok: true, result: { manifest: { name: 'demo', version: '1', capabilities: ['events'] } } });
  if (operation === 'check') {
    if (process.env.DEMO_MODE === 'silent') { say({ request_id: 'other', ok: true, result: {} }); process.exit(0); }
    if (process.env.DEMO_MODE === 'broken') { say({ ok: false, error: 'bad value ' + process.env.DEMO_TOKEN }); continue; }
    if (process.env.DEMO_MODE === 'login' && !fs.existsSync(process.argv[2] + '/login')) { say({ ok: false, error: 'not signed in' }); continue; }
    const { DEMO_TOKEN, DEMO_MODE, OTHER_CHANNEL_KEY, HTTPS_PROXY, PERSONAL_AGENT_CONNECTOR_CONFIG } = process.env;
    fs.writeFileSync(process.argv[2] + '/seen.json', JSON.stringify({ DEMO_TOKEN, DEMO_MODE, OTHER_CHANNEL_KEY, HTTPS_PROXY, config: JSON.parse(PERSONAL_AGENT_CONNECTOR_CONFIG) }));
    say({ ok: true, result: {} });
  }
  if (operation === 'stop') { say({ ok: true }); process.exit(0); }
}
`;
const LOGIN = `
import fs from 'node:fs';
console.log(JSON.stringify({ scan: 'https://example.com/scan', where: 'Demo' }));
console.log('scanned with ' + process.env.DEMO_TOKEN);
const inner = JSON.stringify({ value: process.env.DEMO_TOKEN }).replaceAll('/', '\\\\/').replace('o', '\\\\u006f');
console.error('INFO ' + inner);
console.log(process.env.DEMO_TOKEN.slice(0, -1) + String.fromCharCode(92).repeat(2000));
console.error(JSON.stringify({ body: inner }));
fs.writeFileSync(process.argv[2] + '/login', process.env.DEMO_TOKEN);
`;

export const git = (repo, env, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { env, encoding: 'utf8' }).trim();

// Resolves the commit made.
export function commitConnector({ repo, env, manifest, files = {} }) {
  const all = { 'demo/ovsa.connector.json': JSON.stringify(manifest), 'demo/main.mjs': PROGRAM, 'demo/login.mjs': LOGIN, ...files };
  fs.mkdirSync(path.join(repo, 'demo'), { recursive: true });
  for (const [name, text] of Object.entries(all)) fs.writeFileSync(path.join(repo, name), text);
  git(repo, env, 'init', '-q');
  git(repo, env, 'add', '-A');
  git(repo, env, 'commit', '-q', '--allow-empty', '-m', 'x');
  return git(repo, env, 'rev-parse', 'HEAD');
}
