// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// Exercise real HTTP downloads and irm | iex in both Windows shell versions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const shell = process.env.POWERSHELL_EXE || 'pwsh';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-online-test-'));
const quote = value => `'${value.replaceAll("'", "''")}'`;
// Match the published HTTP entry: UTF-8 without BOM (offline .ps1 keeps BOM).
const installer = fs.readFileSync(fileURLToPath(new URL('install-preview.ps1', import.meta.url)), 'utf8').replace(/^\uFEFF/, '');
const bootstrap = fs.readFileSync(fileURLToPath(new URL('bootstrap.ps1', import.meta.url)), 'utf8');
const version = '0.4.0-windows-preview-online';
const name = `superagent-${version}-win32-x64.zip`;
const root = path.join(work, 'fixture');
fs.mkdirSync(root);
fs.writeFileSync(path.join(root, 'windows-preview.json'), JSON.stringify({ version, platform: 'win32-x64', channel: 'windows-preview' }));
fs.writeFileSync(path.join(root, 'superagent-preview.ps1'), 'param($Action)\n');
fs.mkdirSync(path.join(root, 'runtime'));
fs.writeFileSync(path.join(root, 'runtime/node.exe'), '');
function run(code, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ['-NoProfile', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
      env: { ...process.env, OV_SUPERAGENT_LANG: 'en', NO_COLOR: '1', OV_SUPERAGENT_VERSION: '', ...env },
    });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, output }));
  });
}
let server;
try {
  const zipped = await run(`Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory(${quote(root)}, ${quote(path.join(work, name))})`);
  assert.equal(zipped.code, 0, zipped.output);
  const zip = fs.readFileSync(path.join(work, name));
  const hash = createHash('sha256').update(zip).digest('hex');
  let mode = 'ok';
  const requests = [];
  const probes = [];
  const agents = [];
  // Dual-source scenarios: what the TOS bucket (/) and GitHub Releases (/gh/) do.
  const DUAL = {
    'github-wins': { tosLatestDelay: 3000, tosProbeDelay: 500 },
    'tos-down': { tosDown: true },
    'github-corrupt': { tosLatestDelay: 1000, tosProbeDelay: 500, githubCorrupt: true },
    'github-missing': { tosLatestDelay: 1000, githubMissing: true },
    preferred: { source: 'github', githubProbeDelay: 500 },
    'both-down': { tosDown: true, githubDown: true },
    bootstrap: { tosDown: true },
  };
  server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url);
    if (req.headers.range) probes.push({ url, range: req.headers.range });
    else requests.push(url);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const dual = DUAL[mode];
    const sendZip = (probeDelay = 0) => {
      if (!req.headers.range) return res.end(zip);
      res.writeHead(206, { 'Content-Length': zip.length, 'Content-Range': `bytes 0-${zip.length - 1}/${zip.length}` });
      // Measurement excludes the first byte, so delay the remaining body to
      // make source selection deterministic even with this tiny fixture ZIP.
      res.write(zip.subarray(0, 1));
      const timer = setTimeout(() => res.end(zip.subarray(1)), probeDelay);
      res.on('close', () => clearTimeout(timer));
    };
    if (url === '/bootstrap.ps1') return res.end(bootstrap);
    if (url.startsWith('/gh/')) {
      // GitHub serves its assets as application/octet-stream.
      res.setHeader('Content-Type', 'application/octet-stream');
      if (!dual || dual.githubDown) { res.statusCode = 502; return res.end('down'); }
      if (url === '/gh/openviking-superagent-latest/install.ps1') return res.end(installer);
      if (url === '/gh/openviking-superagent-latest/windows-preview-version') return res.end(`${version}\n`);
      if (dual.githubMissing) { res.statusCode = 404; return res.end('missing'); }
      if (url === `/gh/openviking-superagent-windows@${version}/${name}.sha256`) return res.end(`${dual.githubCorrupt ? '0'.repeat(64) : hash}  ${name}\n`);
      if (url === `/gh/openviking-superagent-windows@${version}/${name}`) return sendZip(dual.githubProbeDelay);
      res.statusCode = 404; return res.end('not found');
    }
    // The scenarios fetch install.ps1 from / directly; only the bootstrap races for it.
    if (dual?.tosDown && url !== '/resolve' && (url !== '/install.ps1' || mode === 'bootstrap')) { res.statusCode = 502; return res.end('down'); }
    if (url === '/install.ps1') return res.end(installer);
    if (dual?.tosLatestDelay && url === '/windows-preview/latest/version') {
      const timer = setTimeout(() => res.end(version), dual.tosLatestDelay);
      return res.on('close', () => clearTimeout(timer));
    }
    // The version query: an older answer while latest/version is readable,
    // the real one when it is not, and nothing usable when both fail.
    if (url === '/resolve') {
      agents.push(req.headers['user-agent']);
      if (['unresolved', 'both-down'].includes(mode)) { res.statusCode = 500; return res.end('down'); }
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ harness: 'superagent', schema: 1, version: '0.4.0', windows_version: mode === 'resolved' ? version : '0.3.0-windows-preview-older' }) + '\n');
    }
    const servedVersion = mode === 'mismatch' ? '0.4.0-windows-preview-other' : version;
    const servedName = `superagent-${servedVersion}-win32-x64.zip`;
    if (url === '/windows-preview/latest/version') {
      if (['resolved', 'unresolved'].includes(mode)) { res.statusCode = 404; return res.end('missing'); }
      return res.end(mode === 'unsafe' ? '../escape' : servedVersion);
    }
    if (url === `/windows-preview/${servedVersion}/${servedName}.sha256`) {
      if (mode === 'missing') { res.statusCode = 404; return res.end('missing'); }
      return res.end(`${mode === 'corrupt' ? '0'.repeat(64) : hash}  ${servedName}\n`);
    }
    if (url === `/windows-preview/${servedVersion}/${servedName}`) return sendZip(dual?.tosProbeDelay);
    res.statusCode = 404; res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const scenario of ['ok', 'pinned', 'resolved', 'untracked', 'missing', 'corrupt', 'unsafe', 'mismatch', 'unresolved', ...Object.keys(DUAL)]) {
    mode = scenario;
    requests.length = 0;
    probes.length = 0;
    agents.length = 0;
    const home = path.join(work, scenario);
    fs.mkdirSync(home);
    const dual = DUAL[scenario];
    const command = scenario === 'pinned'
      ? `& ([scriptblock]::Create((irm ${quote(`${base}/install.ps1`)}))) -Version ${quote(version)} -NoSetup`
      // The bootstrap names its source to the installer and then restores the variable.
      : scenario === 'bootstrap' ? `irm ${quote(`${base}/bootstrap.ps1`)} | iex; if ($env:OV_SUPERAGENT_SOURCE) { throw 'OV_SUPERAGENT_SOURCE leaked' }`
        : `irm ${quote(`${base}/install.ps1`)} | iex`;
    const result = await run(`$ErrorActionPreference = 'Stop'; try { ${command}; 'INSTALL-RETURNED' } catch { Write-Output $_; exit 1 }`, {
      OV_SUPERAGENT_DOWNLOAD_BASE: base, OV_SUPERAGENT_HOME: home, TMPDIR: home, TMP: home, TEMP: home,
      OV_SUPERAGENT_VERSION: '', OV_SUPERAGENT_RESOLVE_URL: `${base}/resolve`, DO_NOT_TRACK: scenario === 'untracked' ? '1' : '',
      ...(dual ? { OV_SUPERAGENT_GITHUB_BASE: `${base}/gh/`, OV_SUPERAGENT_SOURCE: dual.source || '' } : {}),
    });
    if (scenario === 'untracked') assert.deepEqual(agents, []);
    else assert.match(agents.join('\n'), new RegExp(`^superagent-installer/${scenario === 'pinned' ? version : 'latest'} \\(windows; (x86_64|aarch64)\\)$`));
    assert.deepEqual(probes.map(({ url }) => url).sort(), dual && scenario !== 'both-down'
      ? [`/gh/openviking-superagent-windows@${version}/${name}`, `/windows-preview/${version}/${name}`]
      : [], `${scenario}: probe requests`);
    for (const probe of probes) assert.equal(probe.range, 'bytes=0-8388607');
    if (['ok', 'pinned', 'resolved', 'untracked'].includes(scenario) || (dual && scenario !== 'both-down')) {
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /INSTALL-RETURNED/);
      assert.ok(fs.existsSync(path.join(home, 'releases', version, 'windows-preview.json')));
      assert.ok(fs.existsSync(path.join(home, 'bin/ov-superagent.cmd')));
      if (scenario === 'pinned') assert.ok(!requests.includes('/windows-preview/latest/version'));
      // Exclude Range probes: checksum and full ZIP come from the faster
      // available source, or its fallback when verification fails.
      const zips = requests.filter(url => url.endsWith('.zip') || url.endsWith('.zip.sha256'));
      const fromGitHub = ['github-wins', 'tos-down', 'bootstrap'].includes(scenario);
      const served = zips.filter(url => url.startsWith('/gh/') === fromGitHub);
      assert.equal(served.length, 2, `${scenario}: ${zips.join(', ')}`);
      if (scenario === 'github-corrupt') assert.ok(zips.some(url => url.startsWith('/gh/')), 'the faster GitHub source was tried first');
      if (scenario === 'github-missing') assert.ok(!zips.some(url => url.startsWith('/gh/')), 'a failed probe puts GitHub last');
      if (scenario === 'preferred') assert.ok(!requests.includes('/windows-preview/latest/version'), 'the named source is asked alone');
      if (scenario === 'github-corrupt') assert.match(result.output, /SHA-256 mismatch\); trying the other download source/);
    } else {
      assert.notEqual(result.code, 0, result.output);
      assert.ok(!fs.existsSync(path.join(home, 'current')));
      assert.match(result.output, scenario === 'unsafe' ? /Invalid release version/ : scenario === 'corrupt' ? /SHA-256 mismatch/ : scenario === 'mismatch' ? /does not match requested version/ : scenario === 'both-down' ? /cannot read the latest version: .*502.*502/s : /missing|404/);
      if (scenario === 'missing' || scenario === 'unsafe') assert.ok(!requests.some(url => url.endsWith('.zip')));
    }
    assert.ok(!fs.existsSync(path.join(home, 'deploy.lock')));
    assert.ok(!fs.readdirSync(home).some(name => name.startsWith('superagent-download-')));
    console.log(`Online installer: ${scenario} passed (${shell})`);
  }
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  fs.rmSync(work, { recursive: true, force: true });
}
