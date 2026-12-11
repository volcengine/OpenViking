// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { homeDir } from '../../daemon/src/platform/index.mjs';
import { t } from './i18n.mjs';

// `ovsa console auth`: opens the console to other machines behind an API key.
// The key and the listen address are saved in secrets.env, where the console
// reads them when it starts; then the console is restarted.

const require = createRequire(import.meta.url);
const { loadSecretsFile, resolveSecretsFilePath } = require('../../../deployment-config.cjs');

const KEY = 'OV_SUPERAGENT_CONSOLE_API_KEY';
const HOST = 'OV_SUPERAGENT_CONSOLE_HOST';
const LOOPBACK = ['localhost', '127.0.0.1', '::1', '[::1]'];

// Windows Firewall asks once per program path whether it may accept connections
// from the network. An installed Windows console runs on the fixed
// runtime\node.exe the installer links (ecosystem.config.cjs), so the answer it
// gets now - or the rule an administrator adds - covers later releases. Say so
// when that console is opened beyond this machine; this only explains, it
// changes no firewall setting.
function windowsFirewallHint(host, platform, home) {
  if (platform !== 'win32' || (host && LOOPBACK.includes(host))) return null;
  if (!home || !fs.existsSync(path.join(home, '.ov-superagent', 'runtime', 'node.exe'))) return null;
  return t(
    'Windows 会问一次是否允许控制台接收网络连接（node.exe，需要管理员），选「允许访问」；这个选择按固定路径记住，以后升级不再问。\n',
    'Windows asks once whether the console may accept network connections (node.exe, administrator needed); allow it once and later upgrades do not ask again.\n',
  );
}

const USAGE = 'ovsa console auth [--key <key>] [--host <address>] | --show | --off';

// Replaces the console's lines in secrets.env and keeps every other one.
function saveSecrets(env, values) {
  const file = resolveSecretsFilePath(env);
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim() && ![KEY, HOST].some((name) => line.trim().startsWith(`${name}=`)));
  for (const [name, value] of Object.entries(values)) if (value) lines.push(`${name}=${value}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export async function consoleAuthCommand(args, {
  env = process.env,
  stdout = process.stdout,
  platform = process.platform,
  restart,
} = {}) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--show' || arg === '--off') options[arg.slice(2)] = true;
    else if ((arg === '--key' || arg === '--host') && args[index + 1] !== undefined) options[arg.slice(2)] = args[++index];
    else throw new Error(t(`用法：${USAGE}`, `Usage: ${USAGE}`));
  }
  const saved = loadSecretsFile(env, [KEY, HOST]);
  if (options.show) {
    stdout.write(saved[KEY]
      ? `${KEY}=${saved[KEY]}\nhost: ${saved[HOST] ?? '0.0.0.0'}\n`
      : t('没有设置 API key：控制台只接受本机访问\n', 'No API key is set: the console answers this machine only\n'));
    return 0;
  }
  const restartConsole = restart ?? (async () => (await import('./control.mjs')).consoleRestartCommand('console', { env, stdout }));
  if (options.off) {
    saveSecrets(env, {});
    stdout.write(t('已去掉 API key，控制台回到只接受本机访问\n', 'The API key is removed; the console answers this machine only again\n'));
    return restartConsole();
  }

  const key = options.key ?? randomBytes(32).toString('base64url');
  if (key.length < 16 || !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error(t('API key 至少 16 个可打印字符，不能有空格', 'The API key must be at least 16 printable characters without spaces'));
  }
  const host = options.host ?? saved[HOST];
  const file = saveSecrets(env, { [KEY]: key, [HOST]: host });
  stdout.write(t(`已保存到 ${file}\n`, `Saved to ${file}\n`));
  stdout.write(`${KEY}=${key}\nhost: ${host ?? '0.0.0.0'}\n`);
  stdout.write(t('在别的机器上打开 http://<这台机器的地址>:3737，输入这个 key\n', 'From another machine, open http://<this machine>:3737 and enter the key\n'));
  const hint = windowsFirewallHint(host, platform, homeDir(env));
  if (hint) stdout.write(hint);
  return restartConsole();
}
