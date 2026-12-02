// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSha256, download } from '../../packages/updater/src/artifacts.mjs';
import { DWS_CLI_VERSION } from '../../packages/daemon/src/dws-cli-bin.mjs';

// Digests from the upstream v1.0.70 release and its checksums.txt.
const assets = {
  'linux-x64': ['linux-amd64.tar.gz', 'b3273c91b23d7f300c5b1dae0a6737919fffc2badd3a9834de3289d3e89cdb81'],
  'linux-arm64': ['linux-arm64.tar.gz', 'b5631700e7c86f88fdfcb9278aa28ca83577832991089a23cf77968e414d02b8'],
  'darwin-x64': ['darwin-amd64.tar.gz', '72f85c67bfe0f491cf602495a9db275186b7bf353fd6fd3ae9b1fa5d6834fd93'],
  'darwin-arm64': ['darwin-arm64.tar.gz', 'b3d09787741abd64c5a5372d6985ee0f451eaf87f6c6be0a6bfbc2bc9b37943e'],
  'win32-x64': ['windows-amd64.zip', '490625ef330d80b68423618c2406309f3a5ee13461224d18fc00ce84c028ae87'],
  'win32-arm64': ['windows-arm64.zip', '60ce5ac2d7b6993b21db7dae3e026149a3054ad64407f0f00d1c3d5e08c499b1'],
};

export async function installDwsCliBinary({ root, platformId, fetchImpl = globalThis.fetch }) {
  const asset = assets[platformId];
  if (!asset) throw new Error(`Unsupported DWS CLI platform: ${platformId}`);
  const [target, checksum] = asset;
  const name = `dws-${target}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dws-'));
  try {
    const archive = path.join(work, name);
    const windows = target.endsWith('.zip');
    await download(`https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/v${DWS_CLI_VERSION}/${name}`, archive, { fetchImpl });
    assertSha256(archive, checksum);
    const executable = windows ? 'dws.exe' : 'dws';
    const entries = [executable, 'LICENSE', 'NOTICE'];
    const source = windows ? entries : entries.map(entry => `./${entry}`);
    execFileSync('tar', ['-xf', archive, '-C', work, ...source]);
    // Keep DWS off the shared bin PATH of non-DingTalk instances.
    const directory = path.join(root, 'bin', 'dws-cli');
    fs.mkdirSync(directory, { recursive: true });
    const bin = path.join(directory, executable);
    // Replace by rename, as ripgrep does: an existing consumer may be running.
    fs.copyFileSync(path.join(work, executable), `${bin}.tmp`);
    fs.chmodSync(`${bin}.tmp`, 0o755);
    fs.renameSync(`${bin}.tmp`, bin);
    for (const file of ['LICENSE', 'NOTICE']) fs.copyFileSync(path.join(work, file), path.join(directory, `dws.${file}`));
    return { bin, version: DWS_CLI_VERSION };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
