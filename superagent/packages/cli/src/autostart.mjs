// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import * as defaultPlatform from '../../daemon/src/platform/index.mjs';
import { WINDOWS_CODEX_APP, withoutCodexAppPath } from '../../daemon/src/platform/codex-app.mjs';
import { readManifest } from './manifest.mjs';
import { capabilitiesFor } from '../../daemon/src/capabilities.mjs';

import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { t } from './i18n.mjs';
import { serviceDirectory, termuxAutostart } from './termux-autostart.mjs';

// `ovsa autostart enable|disable`: start OpenViking SuperAgent at login/boot without sudo.
// Linux uses systemd, macOS launchd, Windows the Startup folder, and native
// Termux runit. The desktop mechanisms run `ovsa start`; runit supervises
// foreground PM2 directly. The enabling shell PATH is preserved so agent CLIs
// (codex, claude) remain available under a minimal service environment.

const execFile = promisify(execFileCallback);
const LABEL = 'com.superagent.agent';
const STARTUP_ENTRY = 'superagent-autostart.vbs';

// System units live in one shared directory, so the name carries a suffix
// derived from homeDir: installing a second instance (different HOME) must
// not overwrite the first instance's unit.
export function systemUnitName(homeDir) {
  const suffix = createHash('sha256').update(path.resolve(homeDir)).digest('hex').slice(0, 8);
  return `superagent-${suffix}.service`;
}

export function systemdUnit({ homeDir, pathValue, system = false, user = null }) {
  return `[Unit]
Description=OpenViking SuperAgent (local agent instances)
After=network-online.target

[Service]
Type=forking
PIDFile=${path.join(homeDir, '.ov-superagent', 'pm2', 'pm2.pid')}
${system && user != null ? `User=${user}\n` : ''}Environment=HOME=${homeDir}
Environment=PATH=${pathValue}
ExecStart=${path.join(homeDir, '.ov-superagent', 'bin', 'ov-superagent')} start
ExecStop=${path.join(homeDir, '.ov-superagent', 'bin', 'ov-superagent')} stop
Restart=on-failure

[Install]
WantedBy=${system ? 'multi-user.target' : 'default.target'}
`;
}

function xml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function launchAgent({ homeDir, pathValue }) {
  const log = path.join(homeDir, '.ov-superagent', 'logs', 'autostart.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(path.join(homeDir, '.ov-superagent', 'bin', 'ov-superagent'))}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(pathValue)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

function targets(homeDir, platform, env = process.env) {
  if (platform.loginService === 'launchd') {
    return { file: path.join(homeDir, 'Library', 'LaunchAgents', `${LABEL}.plist`) };
  }
  if (platform.loginService === 'startupFolder') {
    // The shell runs this folder at logon. Windows has no per-user service
    // manager to ask instead, and a scheduled task would need more privilege
    // than the feature is worth.
    const roaming = env.APPDATA || path.join(env.USERPROFILE || homeDir, 'AppData', 'Roaming');
    return { file: path.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', STARTUP_ENTRY) };
  }
  return { file: path.join(homeDir, '.config', 'systemd', 'user', 'superagent.service') };
}

// A .vbs starts the launcher with no console window; a .cmd in the Startup
// folder would flash one at every logon. UTF-16LE with a BOM because WSH reads
// anything else as ANSI and a profile path need not be ASCII.
export function startupEntry(homeDir, pathValue = null) {
  const vb = (value) => String(value).replaceAll('"', '""');
  const launcher = path.join(homeDir, '.ov-superagent', 'bin', 'ov-superagent.cmd');
  const logs = path.join(homeDir, '.ov-superagent', 'logs');
  const log = path.join(logs, 'autostart.log');
  return [
    "' OpenViking SuperAgent: start it when this user logs in. Written by `ovsa autostart enable`.",
    "' Delete this file, or run `ovsa autostart disable`, to stop it.",
    'Option Explicit',
    'Dim shell, q, command',
    'Set shell = CreateObject("WScript.Shell")',
    'q = Chr(34)',
    `shell.Environment("PROCESS")("HOME") = "${vb(homeDir)}"`,
    ...(pathValue == null ? [] : [`shell.Environment("PROCESS")("PATH") = "${vb(pathValue)}"`]),
    // mkdir first: the redirect would fail, silently, if the directory were gone.
    `command = "cmd /d /c (if not exist " & q & "${vb(logs)}" & q & " mkdir " & q & "${vb(logs)}" & q & ")"`,
    `command = command & " & " & q & "${vb(launcher)}" & q & " start >> " & q & "${vb(log)}" & q & " 2>&1"`,
    'shell.Run command, 0, False',
  ].join('\r\n') + '\r\n';
}

export function autostartEnabled({ env = process.env, homeDir = defaultPlatform.homeDir(env) || os.homedir(), platform = defaultPlatform, uid = process.getuid?.(), systemUnitDir = '/etc/systemd/system' } = {}) {
  if (platform.loginService === 'runit') {
    const directory = serviceDirectory(env);
    return fs.existsSync(path.join(directory, 'run')) && !fs.existsSync(path.join(directory, 'down'));
  }
  if (!capabilitiesFor(platform).autostart) return false;
  // Root installs a system unit (see autostartCommand); check there too.
  if (uid === 0 && platform.loginService === 'systemd'
    && fs.existsSync(path.join(systemUnitDir, systemUnitName(homeDir)))) return true;
  return fs.existsSync(targets(homeDir, platform, env).file);
}

// Roll back this attempt without deleting an already installed startup file.
function writeAutostartFile(file, contents) {
  let previous = null;
  try {
    previous = fs.readFileSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fs.writeFileSync(file, contents);
  const written = fs.statSync(file, { bigint: true });
  return () => {
    const current = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    // Another invocation may have disabled or updated autostart while we waited.
    if (!current || current.ino !== written.ino || current.ctimeNs !== written.ctimeNs) return false;
    if (previous === null) {
      fs.rmSync(file, { force: true });
      return false;
    }
    fs.writeFileSync(file, previous);
    return true;
  };
}

// `disable` leaves a note, and `enable` takes it away: a later first instance
// must not turn this on again unasked (setup.mjs).
const declinedNote = (homeDir) => path.join(homeDir, '.ov-superagent', 'autostart-off');

export function autostartDeclined({ env = process.env, homeDir = defaultPlatform.homeDir(env) || os.homedir() } = {}) {
  return fs.existsSync(declinedNote(homeDir));
}

export async function autostartCommand(args, options = {}) {
  const { env = process.env, homeDir = defaultPlatform.homeDir(env) || os.homedir() } = options;
  const code = await changeAutostart(args, options);
  if (code !== 0) return code;
  if (args[0] === 'enable') fs.rmSync(declinedNote(homeDir), { force: true });
  else {
    fs.mkdirSync(path.dirname(declinedNote(homeDir)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(declinedNote(homeDir), '');
  }
  return code;
}

async function changeAutostart([action, ...extra], {
  env = process.env,
  homeDir = defaultPlatform.homeDir(env) || os.homedir(),
  platform = defaultPlatform,
  execFileImpl = execFile,
  output = process.stdout,
  uid = process.getuid?.(),
  systemUnitDir = '/etc/systemd/system',
} = {}) {
  if (!['enable', 'disable'].includes(action) || extra.length) {
    output.write('usage: ovsa autostart <enable|disable>\n');
    return 2;
  }
  if (!capabilitiesFor(platform).autostart) {
    output.write(t('这台系统没有可用的开机自启方式\n', 'Autostart is not available on this system\n'));
    return 1;
  }
  if (platform.loginService === 'runit') return termuxAutostart(action, { homeDir, env, execFileImpl, output });
  const { file } = targets(homeDir, platform, env);
  if (platform.loginService === 'startupFolder') {
    return action === 'disable'
      ? disableStartupEntry({ file, output })
      : enableStartupEntry({ file, homeDir, env, output });
  }
  if (action === 'disable') {
    if (platform.loginService === 'launchd') await execFileImpl('launchctl', ['bootout', `gui/${uid}`, file]).catch(() => {});
    else if (uid === 0) {
      // Root may have a system unit instead of (or besides) a user unit.
      let removed = false;
      for (const name of [systemUnitName(homeDir)]) {
        const systemFile = path.join(systemUnitDir, name);
        if (!fs.existsSync(systemFile)) continue;
        await execFileImpl('systemctl', ['disable', '--now', name]).catch(() => {});
        fs.rmSync(systemFile, { force: true });
        removed = true;
      }
      if (removed) await execFileImpl('systemctl', ['daemon-reload']).catch(() => {});
      await execFileImpl('systemctl', ['--user', 'disable', '--now', 'superagent.service']).catch(() => {});
    } else await execFileImpl('systemctl', ['--user', 'disable', '--now', 'superagent.service']).catch(() => {});
    fs.rmSync(file, { force: true });
    if (platform.loginService !== 'launchd') await execFileImpl('systemctl', ['--user', 'daemon-reload']).catch(() => {});
    output.write(t('开机自启已关闭\n', 'Autostart is off\n'));
    return 0;
  }
  const pathValue = env.PATH || '/usr/bin:/bin';
  if (platform.loginService === 'launchd') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.ov-superagent', 'logs'), { recursive: true });
    const restore = writeAutostartFile(file, launchAgent({ homeDir, pathValue }));
    const domain = `gui/${uid}`;
    const unloaded = await execFileImpl('launchctl', ['bootout', domain, file]).then(() => true, () => false);
    try {
      await execFileImpl('launchctl', ['bootstrap', domain, file]);
    } catch (error) {
      if (restore() && unloaded) {
        await execFileImpl('launchctl', ['bootstrap', domain, file]).catch(() => {});
      }
      throw error;
    }
    output.write(t(`开机自启已开启（${file}）\n`, `Autostart is on (${file})\n`));
    return 0;
  }
  if (uid === 0) {
    // Root in a container/server has no user bus (user@0.service often
    // fails, `systemctl --user` -> "Failed to connect to bus"), and linger
    // is meaningless. Install a system unit instead. It runs as the owner
    // of homeDir (root for a root-owned home, with full root privileges);
    // HOME is set explicitly because PM2 derives its paths from it and a
    // system service otherwise gets HOME=/root regardless of homeDir.
    const unitName = systemUnitName(homeDir);
    const systemFile = path.join(systemUnitDir, unitName);
    let user = 'root';
    try { user = String(fs.statSync(homeDir).uid); } catch { /* keep root */ }
    fs.mkdirSync(systemUnitDir, { recursive: true });
    const restoreSystem = writeAutostartFile(systemFile, systemdUnit({ homeDir, pathValue, system: true, user }));
    try {
      await execFileImpl('systemctl', ['daemon-reload']);
      await execFileImpl('systemctl', ['enable', unitName]);
    } catch (error) {
      restoreSystem();
      await execFileImpl('systemctl', ['daemon-reload']).catch(() => {});
      throw error;
    }
    // Retire a user unit an earlier install left for this instance, or both
    // would start it once a user bus exists again. No --now: that would stop
    // a currently running instance, and the new system unit is only enabled,
    // not started, so the agent would stay down until the next reboot.
    if (fs.existsSync(file)) {
      await execFileImpl('systemctl', ['--user', 'disable', 'superagent.service']).catch(() => {});
      fs.rmSync(file, { force: true });
      await execFileImpl('systemctl', ['--user', 'daemon-reload']).catch(() => {});
    }
    output.write(t(`开机自启已开启（${systemFile}）\n`, `Autostart is on (${systemFile})\n`));
    return 0;
  }
  const loginctlUser = String(uid ?? env.USER ?? '');
  const lingerArgs = loginctlUser ? ['show-user', loginctlUser, '--property=Linger', '--value'] : [];
  const lingerEnabled = async () => {
    if (!lingerArgs.length) return false;
    const { stdout } = await execFileImpl('loginctl', lingerArgs);
    return String(stdout).trim().toLowerCase() === 'yes';
  };
  let lingers = await lingerEnabled().catch(() => false);
  if (!lingers) {
    await execFileImpl('loginctl', ['enable-linger', ...(loginctlUser ? [loginctlUser] : [])]).catch(() => {});
    lingers = await lingerEnabled().catch(() => false);
  }
  if (!lingers) {
    output.write(t('无法开启 linger，未写入 systemd 用户服务。请运行 sudo loginctl enable-linger "$USER"，然后重试。\n',
      'Could not enable linger; the systemd user service was not installed. Run sudo loginctl enable-linger "$USER", then retry.\n'));
    return 1;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const restore = writeAutostartFile(file, systemdUnit({ homeDir, pathValue }));
  try {
    await execFileImpl('systemctl', ['--user', 'daemon-reload']);
    await execFileImpl('systemctl', ['--user', 'enable', 'superagent.service']);
  } catch (error) {
    restore();
    await execFileImpl('systemctl', ['--user', 'daemon-reload']).catch(() => {});
    // No user bus (container, or no logind session): systemctl's raw error
    // does not say what to do. Name the likely causes and the ways out.
    const detail = `${error?.message ?? ''} ${error?.stderr ?? ''}`;
    if (/Failed to connect to bus|No medium found/i.test(detail)) {
      output.write(t('无法连接 systemd 用户总线（user bus），未写入用户服务。常见于容器或没有 logind 登录会话的环境：请先登录一次桌面/SSH 会话并确认 loginctl enable-linger "$USER" 已开启后重试；容器里请以 root 运行 ovsa autostart enable，将改装 system unit。\n',
        'Could not reach the systemd user bus; the user service was not installed. This is common in containers or without a logind session: log in once (desktop/SSH), make sure loginctl enable-linger "$USER" is on, then retry; in a container, run ovsa autostart enable as root to install a system unit instead.\n'));
      return 1;
    }
    throw error;
  }
  output.write(t(`开机自启已开启（${file}）\n`, `Autostart is on (${file})\n`));
  return 0;
}


// Windows: the Startup folder needs no elevation, and the user can see, disable
// or delete the entry themselves (Task Manager lists it on its Startup tab).
function enableStartupEntry({ file, homeDir, env, output }) {
  const launcher = path.join(homeDir, '.ov-superagent', 'bin', 'ov-superagent.cmd');
  if (!fs.existsSync(launcher)) {
    output.write(t(`没找到 ${launcher}：先运行安装脚本，再开启开机自启\n`,
      `${launcher} is missing: run the installer first, then enable autostart\n`));
    return 1;
  }
  fs.mkdirSync(path.join(homeDir, '.ov-superagent', 'logs'), { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Keep custom tool directories, but don't freeze the desktop package version at login.
  const inherited = env.PATH ?? env.Path ?? null;
  const clean = withoutCodexAppPath(inherited);
  let bin = env.CODEX_BIN;
  if (clean !== inherited && bin == null) {
    // The launcher sets HOME to homeDir. Its manifest is optional here:
    // without a confirmed desktop selection keep the caller's PATH intact.
    try { bin = readManifest({ ...env, HOME: homeDir }).value?.env?.CODEX_BIN; }
    catch { /* missing or invalid deployment */ }
  }
  const text = startupEntry(homeDir, bin === WINDOWS_CODEX_APP && clean !== inherited ? clean || null : inherited);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  output.write(t(`开机自启已开启（${file}）\n`, `Autostart is on (${file})\n`));
  output.write(t('登录这个用户后自动启动，不是系统服务，也不需要管理员；输出在 ~/.ov-superagent/logs/autostart.log\n',
    'It starts when this user logs in, as no service and with no administrator; output goes to ~/.ov-superagent/logs/autostart.log\n'));
  return 0;
}

function disableStartupEntry({ file, output }) {
  fs.rmSync(file, { force: true });
  output.write(t('开机自启已关闭\n', 'Autostart is off\n'));
  return 0;
}
