// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and OpenViking contributors.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const posixTest = (name, fn) => test(name, { skip: SKIP_POSIX }, fn);
const INSTALLER = fileURLToPath(new URL('../../../scripts/install.sh', import.meta.url));
const WINDOWS_INSTALLER = fileURLToPath(new URL('../../../scripts/windows/install-preview.ps1', import.meta.url));
const PLATFORM = `${process.platform === 'android' ? 'linux' : process.platform}-${process.arch}`;
// install.sh and the scripts it exercises are POSIX programs. Windows uses
// scripts/windows/install-preview.ps1 and windows-home.test.mjs instead, so the
// POSIX cases are skipped there rather than run without a shell.
const POSIX = process.platform !== 'win32';
const SKIP_POSIX = POSIX ? false : 'install.sh is a POSIX installer; Windows installs through install-preview.ps1';
const SH = POSIX ? execFileSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).trim() : '';
const GREP = POSIX ? execFileSync('sh', ['-c', 'command -v grep'], { encoding: 'utf8' }).trim() : '';

test('installer headers use the OpenViking SuperAgent brand', () => {
  for (const installer of [INSTALLER, WINDOWS_INSTALLER]) {
    const source = fs.readFileSync(installer, 'utf8');
    assert.match(source, /Open\$\{?VIOLET\}?Viking .*Super\$\{?SKY\}?Agent/);
    assert.doesNotMatch(source, /\$\{?PINK\}?V\$\{?VIOLET\}?I\$\{?LILAC\}?K\$\{?SKY\}?A/);
  }
});

// A home directory, a fake pm2 that records any call, and a release archive
// laid out like build-release.mjs makes them.
function machine(t, { userspace = 'glibc', arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64', nodeVersion = '22.19.0', nodePlatform = 'android', nodeArch = 'arm64', sqliteWorks = true, larkVersion = 'lark-cli version v1.0.96-2-g1da5768f', larkStatus = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin);
  const script = (name, body) => fs.writeFileSync(path.join(bin, name), `#!${SH}\n${body}\n`, { mode: 0o755 });
  // Use real grep against synthetic shell maps: exercise libc precedence without
  // requiring Android hardware or treating inherited TERMUX_* as ABI evidence.
  const maps = path.join(root, 'maps');
  fs.writeFileSync(maps, userspace === 'bionic' ? '/apex/lib64/bionic/libc.so\n'
    : userspace === 'musl' ? '/lib/ld-musl-aarch64.so.1\n/apex/lib64/bionic/libc.so\n'
      : '/lib/libc.so.6\n/apex/lib64/bionic/libc.so\n');
  script('grep', `case "$*" in */proc/*/maps) exec '${GREP}' "$1" "$2" '${maps}' ;; esac\nexec '${GREP}' "$@"`);
  script('uname', `case "$1" in -s) echo '${process.platform === 'darwin' && userspace === 'glibc' ? 'Darwin' : 'Linux'}' ;; -m) echo '${arch}' ;; esac`);
  script('ldd', `echo '${userspace === 'musl' ? 'musl libc' : 'glibc'}'`);
  if (userspace === 'bionic') {
    fs.symlinkSync(SH, path.join(bin, 'sh'));
    const prelude = `const realProcess=globalThis.process; const process={platform:${JSON.stringify(nodePlatform)},arch:${JSON.stringify(nodeArch)},versions:{node:${JSON.stringify(nodeVersion)}},exit:(n)=>realProcess.exit(n)}; const realRequire=require; require=(id)=>{if(id!=="node:sqlite")return realRequire(id); if(!${sqliteWorks})throw Error("SQLite unavailable"); return {DatabaseSync:class {close(){}}}};`;
    script('node', `echo "$*" >> '${root}/native-node-calls'\nprintf '%s' "\${LARK_CLI_BIN:-}" > '${root}/native-lark-env'\nif [ "$1" = -e ]; then exec '${process.execPath}' -e '${prelude}'"$2"; fi\ncase "$1" in */check-ov.mjs) exit "\${TEST_OV_STATUS:-0}" ;; packages/daemon/scripts/check-*.mjs) exec '${process.execPath}' "$@" ;; esac\nexit "\${TEST_NODE_STATUS:-0}"`);
    script('lark-cli', `printf '%s\\n' '${larkVersion}'\nexit ${larkStatus}`);
  }
  fs.writeFileSync(path.join(bin, 'pm2'), `#!/bin/sh\necho "$@" >> "${root}/pm2-calls"\n`, { mode: 0o755 });
  const archive = (version, { platform = PLATFORM, nodeWorks = true, ovWorks = true, omitCheck = '' } = {}) => {
    const work = fs.mkdtempSync(path.join(root, 'build-'));
    const directory = path.join(work, `superagent-${version}-${platform}`);
    fs.mkdirSync(path.join(directory, 'node', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(directory, 'packages', 'cli', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(directory, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'bin', 'pm2'), '#!/bin/sh\nROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexec "$ROOT/node/bin/node" "$ROOT/node_modules/pm2/bin/pm2" "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(directory, 'node', 'bin', 'node'), `#!/bin/sh
echo bundled >> '${root}/bundled-node-calls'
case "$1" in */check-ov.mjs) ${ovWorks ? 'exit 0' : "echo '实例 primary 的 OpenViking 不可用：offline' >&2; exit 1"} ;; esac
exit ${nodeWorks ? 0 : 1}
`, { mode: 0o755 });
    fs.writeFileSync(path.join(directory, 'packages', 'cli', 'bin', 'ov-superagent.mjs'), '');
    const checks = path.join(directory, 'packages/daemon/scripts');
    fs.mkdirSync(checks, { recursive: true });
    for (const kind of ['pi']) {
      if (kind === omitCheck) continue;
      // Real JS fixtures ensure the native wrapper must actually run the script,
      // from the pending release, rather than merely return a successful status.
      fs.writeFileSync(path.join(checks, `check-${kind}.mjs`), `// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and OpenViking contributors.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.match(process.cwd(), /\\.pending-[0-9]+[/]superagent-/);
assert.ok(process.env.LARK_CLI_BIN);
fs.appendFileSync(${JSON.stringify(path.join(root, 'runtime-checks'))}, '${kind} ' + process.env.LARK_CLI_BIN + '\\n');
process.exit(Number(process.env.TEST_${kind.toUpperCase()}_STATUS || 0));
`);
    }
    const file = path.join(root, `superagent-${version}-${platform}.tar.gz`);
    execFileSync('tar', ['-czf', file, '-C', work, path.basename(directory)]);
    fs.writeFileSync(`${file}.sha256`, `${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}  ${path.basename(file)}\n`);
    return file;
  };
  const install = (...args) => {
    const env = typeof args.at(-1) === 'object' ? args.pop() : {};
    return spawnSync('sh', [INSTALLER, '--no-setup', ...args], {
      encoding: 'utf8',
      // No test queries the real install resolver.
      env: { HOME: home, SHELL: '/bin/bash', PATH: `${bin}:${process.env.PATH}`, TERMUX_VERSION: 'test', PREFIX: root, OV_SUPERAGENT_RESOLVE_URL: '', ...env },
    });
  };
  const superagent = path.join(home, '.ov-superagent');
  return { root, home, bin, superagent, archive, install, pm2Calls: () => fs.existsSync(path.join(root, 'pm2-calls')) };
}

posixTest('native Termux arm64 reuses linux-arm64 with PATH Node, native launchers and no desktop Node execution', (t) => {
  const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
  const result = m.install('--lang', 'en', '--file', m.archive('0.5.0', { platform: 'linux-arm64', nodeWorks: false }));
  assert.equal(result.status, 0, result.stderr);
  const release = path.join(m.superagent, 'current');
  assert.equal(fs.readlinkSync(path.join(release, 'node/bin/node')), path.join(m.bin, 'node'));
  assert.equal(fs.existsSync(path.join(m.root, 'bundled-node-calls')), false);
  for (const launcher of [path.join(m.superagent, 'bin/ov-superagent'), path.join(release, 'bin/pm2')]) {
    assert.equal(fs.readFileSync(launcher, 'utf8').split('\n')[0], `#!${m.bin}/sh`);
    const run = spawnSync(launcher, ['--version'], { encoding: 'utf8', env: { HOME: m.home, PATH: `${m.bin}:${process.env.PATH}` } });
    assert.equal(run.status, 0, run.stderr);
  }
  const calls = fs.readFileSync(path.join(m.root, 'native-node-calls'), 'utf8');
  assert.match(calls, /check-ov\.mjs/);
  assert.equal(fs.readFileSync(path.join(m.root, 'runtime-checks'), 'utf8'), `pi ${m.bin}/lark-cli\n`);
  assert.match(calls, /node_modules\/pm2\/bin\/pm2 --version/);
  assert.equal(fs.existsSync(path.join(m.superagent, 'deploy.lock')), false);
});

posixTest('native Termux online latest fetch uses only linux-arm64 release assets and leaves native tools untouched', (t) => {
  const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
  const archive = m.archive('0.7.0', { platform: 'linux-arm64', nodeWorks: false });
  const name = path.basename(archive);
  const requests = path.join(m.root, 'requests');
  // A curl fixture exercises the production fetch/latest/checksum/download path
  // synchronously, with a strict allowlist: any tool/package fetch fails closed.
  fs.writeFileSync(path.join(m.bin, 'curl'), `#!${SH}
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and OpenViking contributors.
# SPDX-License-Identifier: AGPL-3.0
[ "$1" = -fsSL ] && [ "$2" = --retry ] && [ "$3" = 3 ] && [ "$4" = -o ] || exit 91
printf '%s\\n' "$6" >> '${requests}'
case "$6" in
  https://releases.invalid/latest) printf '0.7.0\\n' > "$5" ;;
  https://releases.invalid/releases/0.7.0/${name}.sha256) cp '${archive}.sha256' "$5" ;;
  https://releases.invalid/releases/0.7.0/${name}) cp '${archive}' "$5" ;;
  *) exit 92 ;;
esac
`, { mode: 0o755 });
  for (const tool of ['npm', 'npx', 'pkg', 'apt', 'apt-get', 'wget']) {
    fs.writeFileSync(path.join(m.bin, tool), `#!${SH}\necho ${tool} >> '${m.root}/forbidden-hooks'\nexit 93\n`, { mode: 0o755 });
  }
  const binaries = ['node', 'lark-cli'].map(tool => [path.join(m.bin, tool), fs.readFileSync(path.join(m.bin, tool))]);
  const result = m.install('--lang', 'en', { OV_SUPERAGENT_DOWNLOAD_BASE: 'https://releases.invalid' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(requests, 'utf8').trim().split('\n'), [
    'https://releases.invalid/latest',
    `https://releases.invalid/releases/0.7.0/${name}.sha256`,
    `https://releases.invalid/releases/0.7.0/${name}`,
  ]);
  assert.equal(fs.existsSync(path.join(m.root, 'bundled-node-calls')), false);
  assert.equal(fs.existsSync(path.join(m.root, 'forbidden-hooks')), false);
  for (const [binary, contents] of binaries) assert.deepEqual(fs.readFileSync(binary), contents);
  assert.equal(fs.readlinkSync(path.join(m.superagent, 'current/node/bin/node')), path.join(m.bin, 'node'));
  assert.equal(fs.readFileSync(path.join(m.root, 'runtime-checks'), 'utf8'), `pi ${m.bin}/lark-cli\n`);
  // Online checksum verification is mandatory, not merely a requested sidecar.
  fs.writeFileSync(`${archive}.sha256`, `${'0'.repeat(64)}  ${name}\n`);
  const corrupted = m.install({ OV_SUPERAGENT_DOWNLOAD_BASE: 'https://releases.invalid' });
  assert.notEqual(corrupted.status, 0);
  assert.match(corrupted.stderr, /SHA-256 mismatch/);
  assert.deepEqual(fs.readdirSync(path.join(m.superagent, 'releases')), ['0.7.0']);
});

posixTest('native Termux honors an explicit native LARK_CLI_BIN without modifying it or requiring PATH lark-cli', (t) => {
  const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
  const override = path.join(m.root, "custom 'lark' $cli\\bin");
  fs.renameSync(path.join(m.bin, 'lark-cli'), override);
  const contents = fs.readFileSync(override);
  const archive = m.archive('0.5.0', { platform: 'linux-arm64' });
  const result = m.install('--file', archive, { LARK_CLI_BIN: override });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(override), contents);
  assert.equal(fs.existsSync(path.join(m.bin, 'lark-cli')), false);
  assert.equal(fs.readFileSync(path.join(m.root, 'runtime-checks'), 'utf8'), `pi ${override}\n`);
  const launcher = path.join(m.superagent, 'bin/ov-superagent');
  const launch = (extra = {}) => {
    const run = spawnSync(launcher, ['--version'], { encoding: 'utf8', env: { HOME: m.home, PATH: `${m.bin}:${process.env.PATH}`, ...extra } });
    assert.equal(run.status, 0, run.stderr);
    return fs.readFileSync(path.join(m.root, 'native-lark-env'), 'utf8');
  };
  assert.equal(launch(), override, 'fresh shell uses the persisted, safely quoted default');
  assert.equal(launch({ LARK_CLI_BIN: '/later/native-lark' }), '/later/native-lark', 'caller override wins');
  const replacement = path.join(m.root, 'replacement-lark');
  fs.copyFileSync(override, replacement);
  const upgrade = m.install('--file', m.archive('0.6.0', { platform: 'linux-arm64' }), { LARK_CLI_BIN: replacement });
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(launch(), replacement, 'successful install regenerates the system dependency default');
  assert.deepEqual(fs.readFileSync(override), contents);
  for (const [value, message] of [['relative/lark-cli', /must be an absolute path/], [m.root, /must be an executable file/], [path.join(m.root, 'missing'), /must be an executable file/]]) {
    const failed = m.install('--file', archive, { LARK_CLI_BIN: value });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, message);
  }
});

for (const [name, options, message] of [
  ['old Node', { nodeVersion: '22.18.0' }, /Node >=22\.19/],
  ['older major Node', { nodeVersion: '20.99.0' }, /Node >=22\.19/],
  ['glibc Node on PATH', { nodePlatform: 'linux' }, /process.platform android/],
  ['non-arm64 Node on PATH', { nodeArch: 'x64' }, /process.arch arm64/],
  ['Node without working SQLite', { sqliteWorks: false }, /with node:sqlite is required/],
  ['broken lark-cli', { larkStatus: 1 }, /lark-cli --version failed/],
  ['invalid lark-cli version', { larkVersion: 'not-a-version' }, /invalid version/],
  ['unsupported Android CPU', { arch: 'x86_64' }, /Only native Termux arm64/],
]) {
  posixTest(`native Termux refuses ${name} before activation`, (t) => {
    const m = machine(t, { userspace: 'bionic', arch: 'aarch64', ...options });
    const result = m.install('--file', m.archive('0.5.0', { platform: 'linux-arm64' }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(fs.existsSync(path.join(m.superagent, 'current')), false);
    assert.equal(fs.existsSync(path.join(m.root, 'bundled-node-calls')), false);
  });
}

for (const [binary, message] of [['node', /Node >=22\.19\.0 must be installed on PATH/], ['lark-cli', /lark-cli must be installed on PATH/]]) {
  posixTest(`native Termux requires ${binary} on PATH`, (t) => {
    const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
    const archive = m.archive('0.5.0', { platform: 'linux-arm64' });
    fs.unlinkSync(path.join(m.bin, binary));
    // No fallback to any Node/lark-cli installed on the test host.
    const result = m.install('--file', archive, { PATH: m.bin });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(fs.existsSync(path.join(m.superagent, 'current')), false);
  });
}

posixTest('native Termux preserves checksum, deployment lock, runtime and OV activation gates', (t) => {
  const m = machine(t, { userspace: 'bionic', arch: 'aarch64', nodeVersion: '24.0.0' });
  const archive = m.archive('0.5.0', { platform: 'linux-arm64' });
  assert.equal(m.install('--file', archive).status, 0);
  const active = fs.realpathSync(path.join(m.superagent, 'current'));
  const next = m.archive('0.6.0', { platform: 'linux-arm64' });
  for (const [env, message] of [
    [{ TEST_NODE_STATUS: '1' }, /运行不了这个版本/],
    [{ TEST_PI_STATUS: '1' }, /check-pi\.mjs failed/],
  ]) {
    const failed = m.install('--file', next, env);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, message);
    assert.equal(fs.realpathSync(path.join(m.superagent, 'current')), active);
    assert.deepEqual(fs.readdirSync(path.join(m.superagent, 'releases')), ['0.5.0']);
    assert.equal(fs.existsSync(path.join(m.superagent, 'deploy.lock')), false);
  }
  fs.mkdirSync(path.join(m.superagent, 'deploy.lock'));
  assert.match(m.install('--file', next).stderr, /另一个安装或升级正在进行/);
  fs.rmdirSync(path.join(m.superagent, 'deploy.lock'));
  fs.writeFileSync(`${next}.sha256`, `${'0'.repeat(64)}  x\n`);
  assert.match(m.install('--file', next).stderr, /校验失败/);
  assert.equal(fs.realpathSync(path.join(m.superagent, 'current')), active);
  assert.equal(fs.existsSync(path.join(m.root, 'bundled-node-calls')), false);
});

for (const kind of ['pi']) {
  posixTest(`native Termux fails closed and cleans pending release if ${kind} check is missing`, (t) => {
    const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
    const result = m.install('--file', m.archive('0.5.0', { platform: 'linux-arm64', omitCheck: kind }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`check-${kind}\\.mjs failed`));
    assert.equal(fs.existsSync(path.join(m.superagent, 'current')), false);
    assert.equal(fs.existsSync(path.join(m.superagent, 'bin/ov-superagent')), false);
    assert.deepEqual(fs.readdirSync(path.join(m.superagent, 'releases')), []);
    assert.equal(fs.existsSync(path.join(m.superagent, 'deploy.lock')), false);
  });
}

for (const [command, message] of [['ln', /Cannot replace the release Node/], ['cp', /Cannot replace the release pm2 launcher/], ['chmod', /Cannot replace the release pm2 launcher/]]) {
  posixTest(`native Termux cleans pending release when ${command} replacement fails`, (t) => {
    const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
    assert.equal(m.install('--file', m.archive('0.5.0', { platform: 'linux-arm64' })).status, 0);
    const active = fs.realpathSync(path.join(m.superagent, 'current'));
    const archive = m.archive('0.6.0', { platform: 'linux-arm64' });
    const realCommand = execFileSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(m.bin, command), `#!${SH}\ncase "$*" in *releases/.pending-*) exit 1 ;; esac\nexec '${realCommand}' "$@"\n`, { mode: 0o755 });
    const result = m.install('--file', archive);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(fs.realpathSync(path.join(m.superagent, 'current')), active);
    assert.deepEqual(fs.readdirSync(path.join(m.superagent, 'releases')), ['0.5.0']);
    assert.equal(fs.existsSync(path.join(m.superagent, 'deploy.lock')), false);
    assert.equal(fs.existsSync(path.join(m.root, 'bundled-node-calls')), false);
  });
}

posixTest('inherited Termux variables and Bionic mappings do not misclassify a glibc guest', (t) => {
  const m = machine(t);
  const result = m.install('--file', m.archive('0.5.0'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.lstatSync(path.join(m.superagent, 'current/node/bin/node')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(m.superagent, 'bin/ov-superagent'), 'utf8').split('\n')[0], '#!/bin/sh');
  assert.ok(fs.existsSync(path.join(m.root, 'bundled-node-calls')));
});

posixTest('musl guests retain rejection even with Termux variables and Bionic mappings', (t) => {
  const m = machine(t, { userspace: 'musl' });
  const result = m.install('--file', m.archive('0.5.0'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /musl/);
});

posixTest('installs a release under ~/.ov-superagent, adds the launcher and PATH, and never touches pm2', (t) => {
  const m = machine(t);
  const bashRc = path.join(m.home, process.platform === 'darwin' ? '.bash_profile' : '.bashrc');
  const first = m.install('--file', m.archive('0.5.0'));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.realpathSync(path.join(m.superagent, 'current')), fs.realpathSync(path.join(m.superagent, 'releases', '0.5.0')));
  const launcher = fs.readFileSync(path.join(m.superagent, 'bin', 'ov-superagent'), 'utf8');
  assert.equal(fs.statSync(path.join(m.superagent, 'bin', 'ov-superagent')).mode & 0o111, 0o111);
  assert.match(launcher, /exec "\$HOME\/\.ov-superagent\/current\/node\/bin\/node" "\$HOME\/\.ov-superagent\/current\/packages\/cli\/bin\/ov-superagent\.mjs" "\$@"/);
  // `ovsa` is the short command; it is the same launcher as the ov-superagent alias.
  assert.equal(fs.readFileSync(path.join(m.superagent, 'bin', 'ovsa'), 'utf8'), launcher);
  assert.equal(fs.statSync(path.join(m.superagent, 'bin', 'ovsa')).mode & 0o111, 0o111);
  assert.equal(fs.existsSync(path.join(m.superagent, 'bin', 'vika')), false);
  assert.match(fs.readFileSync(bashRc, 'utf8'), /export PATH="\$HOME\/\.ov-superagent\/bin:\$PATH"/);
  assert.equal(fs.existsSync(path.join(m.superagent, 'deploy.lock')), false, 'the lock is released');
  assert.match(first.stderr, /下一步：运行 ~\/\.ov-superagent\/bin\/ovsa setup/);
  // Without an instance, running the installer again still leads to setup.
  const retried = m.install('--file', m.archive('0.5.0'));
  assert.match(retried.stderr, /已经是 OpenViking SuperAgent 0\.5\.0[\s\S]*下一步：运行 ~\/\.ov-superagent\/bin\/ovsa setup/);

  fs.writeFileSync(path.join(m.superagent, 'config.json'), '{}');
  const second = m.install('--file', m.archive('0.6.0'));
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.realpathSync(path.join(m.superagent, 'rollback')), fs.realpathSync(path.join(m.superagent, 'releases', '0.5.0')));
  assert.match(second.stderr, /ovsa restart/);
  assert.doesNotMatch(second.stderr, /下一步/);
  const again = m.install('--file', m.archive('0.6.0'));
  assert.match(again.stderr, /已经是 OpenViking SuperAgent 0\.6\.0/);
  assert.doesNotMatch(again.stderr, /ovsa restart|下一步/);
  assert.equal(fs.readFileSync(bashRc, 'utf8').match(/\.ov-superagent\/bin/g).length, 1, 'PATH is added once');
  assert.equal(m.pm2Calls(), false);
});

posixTest('a shell rc file that cannot be written does not turn a completed install into a failure', (t) => {
  const m = machine(t);
  fs.mkdirSync(path.join(m.home, '.zshrc'));
  const result = m.install('--file', m.archive('0.5.0'), { SHELL: '/bin/zsh' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(m.superagent, 'bin', 'ov-superagent')));
  assert.match(result.stderr, /写不了 ~\/\.zshrc；OpenViking SuperAgent 已安装完成/);
  assert.match(result.stderr, /export PATH="\$HOME\/\.ov-superagent\/bin:\$PATH"/);
});

posixTest('refuses a corrupted archive, another platform, or a Node that cannot run here, leaving the install as it was', (t) => {
  const m = machine(t);
  assert.equal(m.install('--file', m.archive('0.5.0')).status, 0);
  const corrupted = m.archive('0.6.0');
  fs.writeFileSync(`${corrupted}.sha256`, `${'0'.repeat(64)}  x\n`);
  const bad = m.install('--file', corrupted);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /校验失败/);

  const other = m.install('--file', m.archive('0.6.0', { platform: PLATFORM === 'linux-x64' ? 'darwin-arm64' : 'linux-x64' }));
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /不是给/);

  const broken = m.install('--file', m.archive('0.6.1', { nodeWorks: false }));
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /运行不了这个版本/);
  assert.equal(fs.realpathSync(path.join(m.superagent, 'current')), fs.realpathSync(path.join(m.superagent, 'releases', '0.5.0')));
  assert.deepEqual(fs.readdirSync(path.join(m.superagent, 'releases')), ['0.5.0']);
  assert.equal(fs.existsSync(path.join(m.superagent, 'deploy.lock')), false);
});

posixTest('waits for a running upgrade instead of racing it', (t) => {
  const m = machine(t);
  fs.mkdirSync(path.join(m.superagent, 'deploy.lock'), { recursive: true });
  const blocked = m.install('--file', m.archive('0.5.0'));
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /另一个安装或升级正在进行/);
  assert.ok(fs.existsSync(path.join(m.superagent, 'deploy.lock')), 'someone else\'s lock is left alone');
});

posixTest('takes over a lock not renewed for 5 minutes, whether a directory or a stray file', (t) => {
  const m = machine(t);
  const lock = path.join(m.superagent, 'deploy.lock');
  const longAgo = new Date(Date.now() - 10 * 60_000);
  for (const make of [() => fs.mkdirSync(lock, { recursive: true }), () => fs.writeFileSync(lock, '')]) {
    fs.mkdirSync(m.superagent, { recursive: true });
    make();
    fs.utimesSync(lock, longAgo, longAgo);
    const result = m.install('--file', m.archive('0.5.0'));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(lock), false, 'the lock is released');
    assert.deepEqual(fs.readdirSync(m.superagent).filter((name) => name.startsWith('deploy.lock')), [], 'nothing is left aside');
  }
});

posixTest('an unavailable OV is reported at the end and does not stop the install', (t) => {
  const m = machine(t);
  const first = m.install('--file', m.archive('0.5.0', { ovWorks: false }));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(path.basename(fs.realpathSync(path.join(m.superagent, 'current'))), '0.5.0');
  assert.match(first.stderr, /OpenViking 检查未通过（不影响安装）：\n实例 primary 的 OpenViking 不可用：offline\n下一步：运行 ~\/\.ov-superagent\/bin\/ovsa setup\n$/);
  // An upgrade of a machine with instances: installed, then the warning comes last.
  fs.writeFileSync(path.join(m.superagent, 'config.json'), '{}');
  const upgrade = m.install('--lang', 'en', '--file', m.archive('0.6.0', { ovWorks: false }));
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(path.basename(fs.realpathSync(path.join(m.superagent, 'current'))), '0.6.0');
  assert.match(upgrade.stderr, /ovsa restart moves them to 0\.6\.0\nthe OpenViking check failed \(the install is not affected\):\n实例 primary 的 OpenViking 不可用：offline\n$/);
  assert.doesNotMatch(upgrade.stderr, /OpenViking is ready/);
  // A check that fails without a word is still reported (native Termux runs it with its own Node).
  const termux = machine(t, { userspace: 'bionic', arch: 'aarch64' });
  const silent = termux.install('--file', termux.archive('0.5.0', { platform: 'linux-arm64' }), { TEST_OV_STATUS: '1' });
  assert.equal(silent.status, 0, silent.stderr);
  assert.ok(fs.existsSync(path.join(termux.superagent, 'current')));
  assert.match(silent.stderr, /OpenViking 检查未通过（不影响安装）：\nOpenViking 检查没有完成\n/);
});

// A curl fixture serving releases from releases.invalid (TOS) and
// github.invalid/dl (GitHub Releases, only when OV_SUPERAGENT_GITHUB_BASE names
// it). $BASE/latest answers TEST_LATEST and the GitHub rolling latest
// TEST_GH_LATEST (missing when empty), each after TEST_TOS_DELAY or
// TEST_GH_DELAY seconds; TEST_TOS_DOWN / TEST_GH_DOWN fail every request to that
// host, TEST_TOS_BADSUM / TEST_GH_BADSUM serve a wrong checksum and
// TEST_TOS_ONLY / TEST_GH_ONLY name the only version that host has. The version
// query to resolve.invalid is recorded without its output path and answers
// TEST_RESOLVE_BODY with exit status TEST_RESOLVE_STATUS. A speed probe (the
// first bytes of an archive) is recorded with its range and time limit and
// reports TEST_TOS_SPEED / TEST_GH_SPEED bytes (default 1 MiB) received in the
// second after the first byte; TEST_PROBE_DOWN fails every probe.
// TEST_TOS_STALL / TEST_GH_STALL make that host's archive download stop after
// its first byte, as a download that has slowed to nothing.
function onlineReleases(m, versions) {
  const archives = Object.fromEntries(versions.map(version => [version, m.archive(version)]));
  const resolves = path.join(m.root, 'resolves');
  const downloads = path.join(m.root, 'downloads');
  const probes = path.join(m.root, 'probes');
  const sources = [['https://releases.invalid/releases', 'TOS'], ['https://github.invalid/dl/openviking-superagent@', 'GH']];
  const directory = (prefix, host, version) => (host === 'TOS' ? `${prefix}/${version}` : `${prefix}${version}`);
  const has = (host, version) => `{ [ -z "\${TEST_${host}_ONLY:-}" ] || [ "$TEST_${host}_ONLY" = '${version}' ]; }`;
  const served = versions.map(version => {
    const name = path.basename(archives[version]);
    return sources.map(([prefix, host]) => `  ${directory(prefix, host, version)}/${name}.sha256) ${has(host, version)} || exit 22; if [ -n "\${TEST_${host}_BADSUM:-}" ]; then printf '%s  ${name}\\n' ${'0'.repeat(64)} > "$5"; else cp '${archives[version]}.sha256' "$5"; fi ;;
  ${directory(prefix, host, version)}/${name}) ${has(host, version)} || exit 22; [ -z "\${TEST_${host}_STALL:-}" ] || { printf x > "$5"; sleep 30 </dev/null >/dev/null 2>&1; exit 0; }; cp '${archives[version]}' "$5" ;;`).join('\n');
  }).join('\n');
  // Without -f a missing file is a 404 with its body, and curl exits 0.
  const measured = versions.map(version => {
    const name = path.basename(archives[version]);
    return sources.map(([prefix, host]) => `  ${directory(prefix, host, version)}/${name}) ${has(host, version)} || { printf '404 9 0.100000 0.100000'; exit 0; }; printf '206 %s 0.100000 1.100000' "\${TEST_${host}_SPEED:-1048576}" ;;`).join('\n');
  }).join('\n');
  fs.writeFileSync(path.join(m.bin, 'curl'), `#!${SH}
if [ "$1" = -fsS ]; then
  printf '[%s]' "$1" "$2" "$3" "$4" "$6" "$7" "$8" >> '${resolves}'; echo >> '${resolves}'
  [ "\${TEST_RESOLVE_STATUS:-0}" = 0 ] || exit "$TEST_RESOLVE_STATUS"
  printf '%s' "\${TEST_RESOLVE_BODY:-}" > "$5"; exit 0
fi
if [ "$1" = -sL ] && [ "$2" = -r ] && [ "$4" = -m ] && [ "$6" = -o ] && [ "$7" = /dev/null ] && [ "$8" = -w ]; then
  printf '%s %s %s\\n' "$3" "$5" "\${10}" >> '${probes}'
  [ -z "\${TEST_PROBE_DOWN:-}" ] || { printf '000 0 0.000000 0.001000'; exit 7; }
  case "\${10}" in
    https://releases.invalid/*) [ -z "\${TEST_TOS_DOWN:-}" ] || { printf '000 0 0.000000 0.001000'; exit 7; } ;;
    https://github.invalid/*) [ -z "\${TEST_GH_DOWN:-}" ] || { printf '000 0 0.000000 0.001000'; exit 7; } ;;
  esac
  case "\${10}" in
${measured}
    *) exit 92 ;;
  esac
  exit 0
fi
[ "$1" = -fsSL ] && [ "$2" = --retry ] && [ "$3" = 3 ] && [ "$4" = -o ] || exit 91
printf '%s\\n' "$6" >> '${downloads}'
case "$6" in
  https://releases.invalid/*) [ -z "\${TEST_TOS_DOWN:-}" ] || exit 7 ;;
  https://github.invalid/*) [ -z "\${TEST_GH_DOWN:-}" ] || exit 7 ;;
esac
# The delay's sleep keeps no pipe of the caller open once this script is killed.
case "$6" in
  https://releases.invalid/latest) sleep "\${TEST_TOS_DELAY:-0}" </dev/null >/dev/null 2>&1; [ -n "\${TEST_LATEST:-}" ] || exit 22; printf '%s\\n' "$TEST_LATEST" > "$5" ;;
  https://github.invalid/dl/openviking-superagent-latest/latest) sleep "\${TEST_GH_DELAY:-0}" </dev/null >/dev/null 2>&1; [ -n "\${TEST_GH_LATEST:-}" ] || exit 22; printf '%s\\n' "$TEST_GH_LATEST" > "$5" ;;
${served}
  *) exit 92 ;;
esac
`, { mode: 0o755 });
  const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
  return { archives, resolves: () => lines(resolves), downloads: () => lines(downloads), probes: () => lines(probes) };
}
const ONLINE = { OV_SUPERAGENT_DOWNLOAD_BASE: 'https://releases.invalid', OV_SUPERAGENT_RESOLVE_URL: 'https://resolve.invalid/superagent.json' };
const SYSTEM = process.platform === 'darwin' ? 'darwin' : 'linux';
const UNAME_M = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const resolveCall = requested => `[-fsS][-m][3][-o][-A][superagent-installer/${requested} (${SYSTEM}; ${UNAME_M})][https://resolve.invalid/superagent.json]`;
const installed = m => path.basename(fs.realpathSync(path.join(m.superagent, 'current')));

posixTest('the version query counts the install, but $BASE/latest stays authoritative', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.5.0', '0.7.0']);
  const result = m.install({ ...ONLINE, TEST_LATEST: '0.7.0', TEST_RESOLVE_BODY: '{"harness":"superagent","schema":1,"version":"0.5.0"}' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(installed(m), '0.7.0');
  assert.deepEqual(online.resolves(), [resolveCall('latest')]);
  assert.match(online.downloads()[0], /\/latest$/);
  assert.doesNotMatch(result.stderr, /resolve|openviking\.ai/);
});

posixTest('when $BASE/latest cannot be read, a valid resolver version is installed instead', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.5.0']);
  const result = m.install({ ...ONLINE, TEST_RESOLVE_BODY: '{"harness":"superagent","schema":1,"version":"0.5.0","windows_version":"0.5.0-windows-preview-1"}\n' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(installed(m), '0.5.0');
  assert.deepEqual(online.resolves(), [resolveCall('latest')]);
  // Without a usable answer the install fails as before.
  for (const env of [{ TEST_RESOLVE_STATUS: '22' }, { TEST_RESOLVE_STATUS: '28' }, { TEST_RESOLVE_BODY: 'not json' }, { TEST_RESOLVE_BODY: '{"version":"../0.5.0"}' }]) {
    const failed = m.install({ ...ONLINE, ...env });
    assert.notEqual(failed.status, 0, JSON.stringify(env));
    assert.match(failed.stderr, /读不到最新版本：https:\/\/releases\.invalid\/latest/);
  }
});

posixTest('a requested version is installed as asked, and the query still counts it', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.5.0', '0.7.0']);
  const result = m.install('--version', '0.5.0', { ...ONLINE, TEST_LATEST: '0.7.0', TEST_RESOLVE_BODY: '{"version":"0.7.0"}' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(installed(m), '0.5.0');
  assert.deepEqual(online.resolves(), [resolveCall('0.5.0')]);
  assert.ok(!online.downloads().some(url => url.endsWith('/latest')));
});

posixTest('DO_NOT_TRACK, an empty OV_SUPERAGENT_RESOLVE_URL or a local --file sends no version query', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  for (const env of [{ ...ONLINE, DO_NOT_TRACK: '1' }, { ...ONLINE, DO_NOT_TRACK: 'true' }, { ...ONLINE, OV_SUPERAGENT_RESOLVE_URL: '' }]) {
    const result = m.install({ ...env, TEST_LATEST: '0.7.0' });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(m.install('--file', online.archives['0.7.0'], ONLINE).status, 0);
  assert.deepEqual(online.resolves(), []);
  assert.equal(m.install({ ...ONLINE, DO_NOT_TRACK: '0', TEST_LATEST: '0.7.0' }).status, 0);
  assert.deepEqual(online.resolves(), [resolveCall('latest')], 'DO_NOT_TRACK=0 does not opt out');
});

// Both download sources: TOS (releases.invalid) and GitHub Releases (github.invalid/dl).
const DUAL = { ...ONLINE, OV_SUPERAGENT_RESOLVE_URL: '', OV_SUPERAGENT_GITHUB_BASE: 'https://github.invalid/dl/' };
const TOS_LATEST = 'https://releases.invalid/latest';
const GH_LATEST = 'https://github.invalid/dl/openviking-superagent-latest/latest';
const archivesFrom = (online, host) => online.downloads().filter(url => url.startsWith(host) && !url.endsWith('/latest'));
const fileName = version => `superagent-${version}-${PLATFORM}.tar.gz`;

posixTest('both sources are asked for latest at once and, at equal speed, the first to answer serves the whole download', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  // TOS answers first; the slow GitHub read is stopped, not waited for.
  const started = Date.now();
  const tos = m.install('--lang', 'en', { ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_GH_DELAY: '5' });
  assert.equal(tos.status, 0, tos.stderr);
  assert.ok(Date.now() - started < 4500, 'the losing latest read is not waited for');
  assert.equal(installed(m), '0.7.0');
  assert.deepEqual(online.downloads().filter(url => url.endsWith('/latest')).sort(), [GH_LATEST, TOS_LATEST]);
  assert.deepEqual(archivesFrom(online, 'https://releases.invalid'), [
    `https://releases.invalid/releases/0.7.0/${fileName('0.7.0')}.sha256`,
    `https://releases.invalid/releases/0.7.0/${fileName('0.7.0')}`,
  ]);
  assert.deepEqual(archivesFrom(online, 'https://github.invalid'), []);
  assert.match(tos.stderr, /Speed +releases\.invalid 1\.0 MB\/s · github\.invalid 1\.0 MB\/s\nDownload .* releases\.invalid/);

  // GitHub answers first: checksum and archive both come from GitHub Releases.
  const second = machine(t);
  const github = onlineReleases(second, ['0.7.0']);
  const result = second.install({ ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_TOS_DELAY: '5' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(installed(second), '0.7.0');
  assert.deepEqual(archivesFrom(github, 'https://github.invalid'), [
    `https://github.invalid/dl/openviking-superagent@0.7.0/${fileName('0.7.0')}.sha256`,
    `https://github.invalid/dl/openviking-superagent@0.7.0/${fileName('0.7.0')}`,
  ]);
  assert.deepEqual(archivesFrom(github, 'https://releases.invalid'), []);
});

posixTest('when one source is down, the other serves latest, checksum and archive', (t) => {
  for (const [down, up] of [['TOS', 'https://github.invalid'], ['GH', 'https://releases.invalid']]) {
    const m = machine(t);
    const online = onlineReleases(m, ['0.7.0']);
    const result = m.install({ ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', [`TEST_${down}_DOWN`]: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(installed(m), '0.7.0');
    assert.equal(archivesFrom(online, up).length, 2, down);
  }
});

posixTest('a checksum mismatch or a missing version on one source retries the same version from the other', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  const result = m.install('--lang', 'en', { ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_GH_DELAY: '1', TEST_TOS_BADSUM: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(installed(m), '0.7.0');
  assert.match(result.stderr, /releases\.invalid: the package failed verification \(SHA-256 mismatch\); trying the other download source/);
  assert.deepEqual(archivesFrom(online, 'https://github.invalid'), [
    `https://github.invalid/dl/openviking-superagent@0.7.0/${fileName('0.7.0')}.sha256`,
    `https://github.invalid/dl/openviking-superagent@0.7.0/${fileName('0.7.0')}`,
  ]);

  // GitHub's latest names a version only TOS has (a TOS-only preview): the same
  // version comes from TOS, never an older one from GitHub.
  const second = machine(t);
  const other = onlineReleases(second, ['0.6.0', '0.7.0']);
  const fallback = second.install({ ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_TOS_DELAY: '1', TEST_GH_ONLY: '0.6.0' });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(installed(second), '0.7.0');
  assert.deepEqual(archivesFrom(other, 'https://releases.invalid'), [
    `https://releases.invalid/releases/0.7.0/${fileName('0.7.0')}.sha256`,
    `https://releases.invalid/releases/0.7.0/${fileName('0.7.0')}`,
  ]);
});

posixTest('with both sources failing the install fails as before', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  const down = m.install({ ...DUAL, TEST_TOS_DOWN: '1', TEST_GH_DOWN: '1' });
  assert.notEqual(down.status, 0);
  assert.match(down.stderr, new RegExp(`读不到最新版本：${TOS_LATEST.replaceAll('.', '\\.')}, ${GH_LATEST.replaceAll('.', '\\.')}`));
  const corrupt = m.install('--lang', 'en', { ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_TOS_BADSUM: '1', TEST_GH_BADSUM: '1' });
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /install failed: the package failed verification \(SHA-256 mismatch\)/);
  const missing = m.install('--version', '0.6.0', { ...DUAL });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /这个版本没有 .* 的安装包/);
  assert.ok(!fs.existsSync(path.join(m.superagent, 'current')), 'nothing is installed');
  assert.ok(online.downloads().length > 0);
});

posixTest('the source the bootstrap names is asked first and alone, and the other still backs it up', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  const result = m.install({ ...DUAL, OV_SUPERAGENT_SOURCE: 'github', TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(online.downloads(), [
    GH_LATEST,
    `https://github.invalid/dl/openviking-superagent@0.7.0/${fileName('0.7.0')}.sha256`,
    `https://github.invalid/dl/openviking-superagent@0.7.0/${fileName('0.7.0')}`,
  ]);

  const second = machine(t);
  const backup = onlineReleases(second, ['0.7.0']);
  const fallback = second.install({ ...DUAL, OV_SUPERAGENT_SOURCE: 'github', TEST_LATEST: '0.7.0', TEST_GH_DOWN: '1' });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(archivesFrom(backup, 'https://releases.invalid').length, 2);

  // A requested version is measured on both too: TOS does not have it, so
  // GitHub serves it without a failed try on TOS first.
  const third = machine(t);
  const pinned = onlineReleases(third, ['0.5.0']);
  const asked = third.install('--version', '0.5.0', { ...DUAL, TEST_TOS_ONLY: '0.4.0' });
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(pinned.probes().length, 2);
  assert.deepEqual(pinned.downloads(), [
    `https://github.invalid/dl/openviking-superagent@0.5.0/${fileName('0.5.0')}.sha256`,
    `https://github.invalid/dl/openviking-superagent@0.5.0/${fileName('0.5.0')}`,
  ]);
  assert.match(asked.stderr, /测速 +github\.invalid 1\.0 MB\/s · releases\.invalid 测速失败/);
});

posixTest('the source that downloads the archive faster serves it, whichever answered latest first', (t) => {
  const tosArchive = `https://releases.invalid/releases/0.7.0/${fileName('0.7.0')}`;
  const ghArchive = `https://github.invalid/dl/openviking-superagent@0.7.0/${fileName('0.7.0')}`;
  // TOS answers latest first, but GitHub delivers the archive four times as fast.
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  const github = m.install('--lang', 'en', { ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_GH_DELAY: '1', TEST_TOS_SPEED: '1048576', TEST_GH_SPEED: '4194304' });
  assert.equal(github.status, 0, github.stderr);
  assert.equal(installed(m), '0.7.0');
  // Both archives are probed, from their first byte, for a few seconds at most.
  assert.deepEqual(online.probes().sort(), [`0-8388607 5 ${ghArchive}`, `0-8388607 5 ${tosArchive}`]);
  assert.deepEqual(archivesFrom(online, 'https://github.invalid'), [`${ghArchive}.sha256`, ghArchive]);
  assert.deepEqual(archivesFrom(online, 'https://releases.invalid'), []);
  assert.match(github.stderr, /Speed +github\.invalid 4\.0 MB\/s · releases\.invalid 1\.0 MB\/s\n/);
  assert.match(github.stderr, /Download .* github\.invalid/);

  // GitHub answers latest first, TOS is faster.
  const second = machine(t);
  const tos = onlineReleases(second, ['0.7.0']);
  const result = second.install({ ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_TOS_DELAY: '1', TEST_TOS_SPEED: '3145728', TEST_GH_SPEED: '524288' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(archivesFrom(tos, 'https://releases.invalid'), [`${tosArchive}.sha256`, tosArchive]);
  assert.deepEqual(archivesFrom(tos, 'https://github.invalid'), []);

  // The bootstrap's source is still asked for latest alone, but the faster
  // source serves the archive.
  const third = machine(t);
  const preferred = onlineReleases(third, ['0.7.0']);
  const named = third.install({ ...DUAL, OV_SUPERAGENT_SOURCE: 'github', TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_TOS_SPEED: '2097152' });
  assert.equal(named.status, 0, named.stderr);
  assert.deepEqual(preferred.downloads(), [GH_LATEST, `${tosArchive}.sha256`, tosArchive]);

  // The faster source failing its checksum still falls back to the slower one.
  const fourth = machine(t);
  const backup = onlineReleases(fourth, ['0.7.0']);
  const fallback = fourth.install('--lang', 'en', { ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_GH_SPEED: '4194304', TEST_GH_BADSUM: '1' });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stderr, /github\.invalid: the package failed verification \(SHA-256 mismatch\); trying the other download source/);
  assert.deepEqual(archivesFrom(backup, 'https://releases.invalid'), [`${tosArchive}.sha256`, tosArchive]);
});

posixTest('a download that slows below half the other source\'s measured speed hands over to it', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  const started = Date.now();
  const result = m.install('--lang', 'en', { ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_GH_SPEED: '4194304', TEST_TOS_SPEED: '1048576', TEST_GH_STALL: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(installed(m), '0.7.0');
  assert.match(result.stderr, /github\.invalid: download too slow: under 0\.5 MB\/s for 10s; trying the other download source\nDownload .* releases\.invalid/);
  assert.ok(Date.now() - started < 20_000, 'given up after about ten seconds');
  assert.equal(archivesFrom(online, 'https://releases.invalid').length, 2);
});

posixTest('a speed test that measures nothing leaves the order as it was, and one source is never measured', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  const result = m.install('--lang', 'en', { ...DUAL, TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0', TEST_GH_DELAY: '1', TEST_PROBE_DOWN: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(online.probes().length, 2);
  assert.match(result.stderr, /Speed +releases\.invalid failed · github\.invalid failed/);
  assert.equal(archivesFrom(online, 'https://releases.invalid').length, 2);
  assert.deepEqual(archivesFrom(online, 'https://github.invalid'), []);

  const single = machine(t);
  const alone = onlineReleases(single, ['0.7.0']);
  const tosOnly = single.install({ ...ONLINE, OV_SUPERAGENT_RESOLVE_URL: '', TEST_LATEST: '0.7.0' });
  assert.equal(tosOnly.status, 0, tosOnly.stderr);
  assert.deepEqual(alone.probes(), []);
  assert.doesNotMatch(tosOnly.stderr, /测速/);
});

posixTest('any source\'s latest is authoritative; the resolver version is used only when both fail', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.5.0', '0.7.0']);
  const env = { ...DUAL, OV_SUPERAGENT_RESOLVE_URL: 'https://resolve.invalid/superagent.json', TEST_RESOLVE_BODY: '{"version":"0.5.0"}' };
  const github = m.install({ ...env, TEST_TOS_DOWN: '1', TEST_GH_LATEST: '0.7.0' });
  assert.equal(github.status, 0, github.stderr);
  assert.equal(installed(m), '0.7.0');
  const resolved = m.install({ ...env, TEST_TOS_ONLY: '0.5.0', TEST_GH_ONLY: '0.5.0' });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.equal(installed(m), '0.5.0');
  assert.deepEqual(online.resolves(), [resolveCall('latest'), resolveCall('latest')]);
  // DO_NOT_TRACK still sends no query with two sources.
  assert.equal(m.install({ ...env, DO_NOT_TRACK: '1', TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0' }).status, 0);
  assert.equal(online.resolves().length, 2);
});

posixTest('a latest answer that is not a version loses the race, and is refused as before when nothing else answers', (t) => {
  const m = machine(t);
  onlineReleases(m, ['0.7.0']);
  const github = m.install({ ...DUAL, TEST_LATEST: '../0.7.0', TEST_GH_LATEST: '0.7.0', TEST_GH_DELAY: '1' });
  assert.equal(github.status, 0, github.stderr);
  assert.equal(installed(m), '0.7.0');
  const refused = m.install('--lang', 'en', { ...ONLINE, TEST_LATEST: '../0.7.0', TEST_RESOLVE_BODY: '{"version":"0.7.0"}' });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /invalid version: \.\.\/0\.7\.0/);
});

posixTest('OV_SUPERAGENT_DOWNLOAD_BASE alone keeps the install on that location; an empty OV_SUPERAGENT_GITHUB_BASE skips GitHub', (t) => {
  const m = machine(t);
  const online = onlineReleases(m, ['0.7.0']);
  assert.equal(m.install({ ...ONLINE, OV_SUPERAGENT_RESOLVE_URL: '', TEST_LATEST: '0.7.0', TEST_GH_LATEST: '0.7.0' }).status, 0);
  assert.equal(m.install({ ...DUAL, OV_SUPERAGENT_GITHUB_BASE: '', TEST_TOS_DOWN: '1', TEST_GH_LATEST: '0.7.0' }).status, 1);
  assert.ok(!online.downloads().some(url => url.startsWith('https://github.invalid')));
});

posixTest('no variable runs into non-ASCII text, which macOS /bin/sh would read as part of its name', () => {
  const offending = fs.readFileSync(INSTALLER, 'utf8').split('\n')
    .map((line, index) => [index + 1, line])
    .filter(([, line]) => !line.trimStart().startsWith('#') && /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line));
  assert.deepEqual(offending, []);
});

posixTest('the installer speaks the language the ov-superagent command would: --lang or OV_SUPERAGENT_LANG, the saved one, then Chinese', (t) => {
  const m = machine(t);
  const english = m.install('--file', m.archive('0.5.0'), { LANG: 'en_US.UTF-8', OV_SUPERAGENT_LANG: 'en' });
  assert.equal(english.status, 0, english.stderr);
  assert.match(english.stderr, /^Installing OpenViking SuperAgent superagent-0\.5\.0-[\s\S]*Verify +SHA-256 matches[\s\S]*next: run ~\/\.ov-superagent\/bin\/ovsa setup\n$/);
  assert.doesNotMatch(english.stderr, /[一-鿿]/);
  const flagged = m.install('--lang', 'en', '--file', m.archive('0.6.0'));
  assert.match(flagged.stderr, /^Installing OpenViking SuperAgent superagent-0\.6\.0-/);
  assert.equal(fs.readFileSync(path.join(m.superagent, 'language'), 'utf8'), 'en\n', '--lang is kept');
  const saved = m.install('--file', m.archive('0.6.0'), { LANG: 'zh_CN.UTF-8' });
  assert.match(saved.stderr, /OpenViking SuperAgent 0\.6\.0 is installed already/);
  const wrong = m.install('--lang', 'fr');
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /OpenViking SuperAgent install failed: --lang takes zh or en/);
});


posixTest('a legacy home is left untouched and does not block a fresh install', (t) => {
  const m = machine(t);
  for (const name of ['.vika', '.ovsa', '.superagent']) {
    const legacy = path.join(m.home, name);
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'config.json'), '{}');
    fs.writeFileSync(path.join(legacy, 'secrets.env'), 'TEST_SECRET=keep-me');
  }
  const installed = m.install('--file', m.archive('0.5.0'));
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stderr, /旧版安装 ~\/\.vika/);
  assert.ok(fs.existsSync(path.join(m.superagent, 'current')));
  assert.equal(fs.existsSync(path.join(m.superagent, 'config.json')), false, 'nothing is migrated');
  for (const name of ['.vika', '.ovsa', '.superagent']) {
    assert.equal(fs.readFileSync(path.join(m.home, name, 'secrets.env'), 'utf8'), 'TEST_SECRET=keep-me');
  }
  assert.equal(m.pm2Calls(), false, 'no legacy pm2 home, so pm2 is not run');
  assert.deepEqual(fs.readdirSync(path.join(m.superagent, 'bin')), ['ov-superagent', 'ovsa']);
});

for (const userspace of ['bionic', 'glibc']) {
  posixTest(`legacy runit cleanup is narrowly scoped (${userspace})`, (t) => {
    const m = machine(t, { userspace, arch: 'aarch64' });
    const serviceRoot = path.join(m.root, 'services');
    const calls = path.join(m.root, 'sv-calls');
    fs.writeFileSync(path.join(m.bin, 'sv'), `#!${SH}
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and the OpenViking contributors.
# SPDX-License-Identifier: AGPL-3.0
printf '%s\\n' "$*" >> '${calls}'
`, { mode: 0o755 });
    const service = (name, body, supervised = false) => {
      const dir = path.join(serviceRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'run'), body);
      if (supervised) {
        fs.mkdirSync(path.join(dir, 'supervise'));
        fs.writeFileSync(path.join(dir, 'supervise/ok'), '');
      }
      return dir;
    };
    for (const name of ['vika', 'ovsa', 'superagent']) fs.mkdirSync(path.join(m.home, `.${name}`));
    const matching = service('vika', `exec '${m.home}/.vika/current/bin/vika' start`, true);
    const inactive = service('ovsa', `exec '${m.home}/.ovsa/current/bin/ovsa' start`);
    const current = service('ov-superagent', `exec '${m.home}/.ov-superagent/bin/ov-superagent' start`, true);
    const mismatched = service('superagent', `exec '${m.home}/.ov-superagent/bin/ov-superagent' start`, true);
    const unrelated = service('other', `exec '${m.home}/.vika/current/bin/vika' start`, true);
    const result = m.install('--file', m.archive('0.5.0', { platform: 'linux-arm64' }), { SVDIR: serviceRoot });
    assert.equal(result.status, 0, result.stderr);
    for (const dir of [current, mismatched, unrelated]) assert.equal(fs.existsSync(path.join(dir, 'down')), false);
    for (const dir of [matching, inactive]) assert.equal(fs.existsSync(path.join(dir, 'down')), userspace === 'bionic');
    assert.equal(fs.existsSync(calls), userspace === 'bionic');
    if (userspace === 'bionic') assert.equal(fs.readFileSync(calls, 'utf8'), `-w 5 down ${matching}\n`);
  });
}

posixTest('refused native Termux installs leave legacy runit services running and enabled', (t) => {
  const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
  fs.mkdirSync(path.join(m.home, '.vika'));
  const serviceRoot = path.join(m.root, 'services');
  const service = path.join(serviceRoot, 'vika');
  fs.mkdirSync(path.join(service, 'supervise'), { recursive: true });
  fs.writeFileSync(path.join(service, 'supervise/ok'), '');
  fs.writeFileSync(path.join(service, 'run'), `exec '${m.home}/.vika/current/bin/vika' start`);
  const calls = path.join(m.root, 'sv-calls');
  fs.writeFileSync(path.join(m.bin, 'sv'), `#!${SH}
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and the OpenViking contributors.
# SPDX-License-Identifier: AGPL-3.0
printf '%s\\n' "$*" >> '${calls}'
`, { mode: 0o755 });
  const archive = m.archive('0.5.0', { platform: 'linux-arm64' });
  const untouched = () => {
    assert.equal(fs.existsSync(path.join(service, 'down')), false);
    assert.equal(fs.existsSync(calls), false);
    assert.equal(fs.existsSync(path.join(m.superagent, 'current')), false);
  };
  fs.mkdirSync(path.join(m.superagent, 'deploy.lock'), { recursive: true });
  const locked = m.install('--file', archive, { SVDIR: serviceRoot });
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /另一个安装或升级正在进行/);
  untouched();
  fs.rmdirSync(path.join(m.superagent, 'deploy.lock'));
  for (const gate of ['TEST_NODE_STATUS', 'TEST_PI_STATUS']) {
    const failed = m.install('--file', archive, { SVDIR: serviceRoot, [gate]: '1' });
    assert.notEqual(failed.status, 0, gate);
    untouched();
    assert.deepEqual(fs.readdirSync(path.join(m.superagent, 'releases')), []);
    assert.equal(fs.existsSync(path.join(m.superagent, 'deploy.lock')), false);
  }
});

posixTest('legacy runit cleanup refuses service, run and down symlinks', (t) => {
  const m = machine(t, { userspace: 'bionic', arch: 'aarch64' });
  const serviceRoot = path.join(m.root, 'services');
  fs.mkdirSync(serviceRoot);
  const outside = path.join(m.root, 'outside');
  fs.mkdirSync(outside);
  const protectedFile = path.join(outside, 'protected');
  fs.writeFileSync(protectedFile, 'keep');
  for (const name of ['vika', 'ovsa', 'superagent']) fs.mkdirSync(path.join(m.home, `.${name}`));
  fs.writeFileSync(path.join(outside, 'run'), `exec '${m.home}/.vika/current/bin/vika' start`);
  fs.symlinkSync(outside, path.join(serviceRoot, 'vika'));
  for (const name of ['ovsa', 'superagent']) fs.mkdirSync(path.join(serviceRoot, name));
  fs.symlinkSync(path.join(outside, 'run'), path.join(serviceRoot, 'ovsa/run'));
  fs.writeFileSync(path.join(serviceRoot, 'superagent/run'), `exec '${m.home}/.superagent/current/bin/superagent' start`);
  fs.symlinkSync(protectedFile, path.join(serviceRoot, 'superagent/down'));
  const result = m.install('--file', m.archive('0.5.0', { platform: 'linux-arm64' }), { SVDIR: serviceRoot });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(outside, 'down')), false);
  assert.equal(fs.existsSync(path.join(serviceRoot, 'ovsa/down')), false);
});

// The legacy pm2, systemctl and launchctl are fakes that only record calls.
function legacyMachine(t) {
  const m = machine(t);
  const calls = path.join(m.root, 'legacy-calls');
  const recorder = (name, jlist = '') => `#!/bin/sh
echo "${name} PM2_HOME=\${PM2_HOME:-} $*" >> "${calls}"
${jlist ? `[ "$1" = jlist ] && printf '%s' '${jlist}'` : ''}
exit 0
`;
  const bin = path.join(m.root, 'bin');
  fs.writeFileSync(path.join(bin, 'systemctl'), recorder('systemctl'), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'launchctl'), recorder('launchctl'), { mode: 0o755 });
  const legacy = path.join(m.home, '.vika');
  const release = path.join(legacy, 'releases', '0.4.0', 'bin');
  fs.mkdirSync(release, { recursive: true });
  fs.mkdirSync(path.join(legacy, 'pm2'));
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"keep":true}');
  const jlist = JSON.stringify([
    { name: 'vika-primary', pm2_env: { name: 'vika-primary' } },
    { name: 'vika-web' }, { name: 'vika-updater' }, { name: 'vika-alpha' }, { name: 'unrelated' },
  ]);
  fs.writeFileSync(path.join(release, 'pm2'), recorder('legacy-pm2', jlist), { mode: 0o755 });
  const read = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '');
  return { ...m, legacy, read };
}

posixTest('a legacy install has its pm2 apps deleted and its autostart disabled, its data kept', (t) => {
  const m = legacyMachine(t);
  const units = path.join(m.home, '.config', 'systemd', 'user');
  fs.mkdirSync(units, { recursive: true });
  fs.writeFileSync(path.join(units, 'vika.service'), 'ExecStart=/x/.vika/bin/vika start');
  fs.writeFileSync(path.join(units, 'superagent.service'), 'ExecStart=/x/.ov-superagent/bin/ovsa start');
  const agents = path.join(m.home, 'Library', 'LaunchAgents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'com.vika.agent.plist'), '<plist/>');
  const installed = m.install('--file', m.archive('0.5.0'));
  assert.equal(installed.status, 0, installed.stderr);
  const calls = m.read();
  assert.match(calls, /systemctl PM2_HOME= --user disable --now vika\.service/);
  assert.doesNotMatch(calls, /superagent\.service/, 'the current unit name is left alone');
  assert.match(calls, /launchctl PM2_HOME= bootout gui\/\d+ .*com\.vika\.agent\.plist/);
  assert.ok(fs.existsSync(path.join(agents, 'com.vika.agent.plist.disabled')));
  const pm2Home = path.join(m.legacy, 'pm2');
  for (const app of ['vika-primary', 'vika-web', 'vika-updater', 'vika-alpha']) {
    assert.ok(calls.includes(`legacy-pm2 PM2_HOME=${pm2Home} delete ${app}\n`), app);
  }
  assert.doesNotMatch(calls, /delete unrelated/);
  assert.equal(calls.match(/delete vika-primary/g).length, 1);
  assert.equal(fs.readFileSync(path.join(m.legacy, 'config.json'), 'utf8'), '{"keep":true}');
  assert.equal(m.pm2Calls(), false, 'the release pm2 is preferred over one on PATH');
});

posixTest('a legacy pm2 failure never fails the install', (t) => {
  const m = legacyMachine(t);
  fs.writeFileSync(path.join(m.legacy, 'releases', '0.4.0', 'bin', 'pm2'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const installed = m.install('--file', m.archive('0.5.0'));
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(m.read(), '', 'no autostart entries, so nothing else is called');
});

posixTest('without a legacy release pm2, the pm2 on PATH is used against the legacy PM2_HOME', (t) => {
  const m = legacyMachine(t);
  fs.rmSync(path.join(m.legacy, 'releases'), { recursive: true });
  const installed = m.install('--file', m.archive('0.5.0'));
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(m.pm2Calls(), true);
});
