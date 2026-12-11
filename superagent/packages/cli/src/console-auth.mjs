// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { t } from './i18n.mjs';

// `ovsa console auth`: opens the console to other machines behind an API key,
// and moves it to another port. The key, the listen address and the port are
// saved in secrets.env, where the console reads them when it starts; then the
// console is restarted.

const require = createRequire(import.meta.url);
const { DEFAULT_CONSOLE_PORT, loadSecretsFile, resolveSecretsFilePath } = require('../../../deployment-config.cjs');

const KEY = 'OV_SUPERAGENT_CONSOLE_API_KEY';
const HOST = 'OV_SUPERAGENT_CONSOLE_HOST';
const PORT = 'OV_SUPERAGENT_CONSOLE_PORT';
const USAGE = 'ovsa console auth [--key <key>] [--host <address>] [-p|--port <port>] | --show | --off';

// Replaces the console's lines in secrets.env and keeps every other one.
function saveSecrets(env, values) {
  const file = resolveSecretsFilePath(env);
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const names = Object.keys(values);
  const lines = text.split(/\r?\n/).filter((line) => line.trim() && !names.some((name) => line.trim().startsWith(`${name}=`)));
  for (const [name, value] of Object.entries(values)) if (value) lines.push(`${name}=${value}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

function portNumber(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(t('端口要在 1 到 65535 之间', 'The port must be between 1 and 65535'));
  }
  return port;
}

export async function consoleAuthCommand(args, { env = process.env, stdout = process.stdout, restart } = {}) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--show' || arg === '--off') options[arg.slice(2)] = true;
    else if ((arg === '--key' || arg === '--host' || arg === '--port' || arg === '-p') && args[index + 1] !== undefined) {
      options[arg === '-p' ? 'port' : arg.slice(2)] = args[++index];
    } else throw new Error(t(`用法：${USAGE}`, `Usage: ${USAGE}`));
  }
  const saved = loadSecretsFile(env, [KEY, HOST, PORT]);
  const port = options.port === undefined ? saved[PORT] ?? String(DEFAULT_CONSOLE_PORT) : String(portNumber(options.port));
  if (options.show) {
    stdout.write(saved[KEY]
      ? `${KEY}=${saved[KEY]}\nhost: ${saved[HOST] ?? '0.0.0.0'}\nport: ${port}\n`
      : `${t('没有设置 API key：控制台只接受本机访问\n', 'No API key is set: the console answers this machine only\n')}port: ${port}\n`);
    return 0;
  }
  const restartConsole = restart ?? (async () => (await import('./control.mjs')).consoleRestartCommand('console', { env, stdout }));
  if (options.off) {
    saveSecrets(env, { [KEY]: null, [HOST]: null, ...(options.port === undefined ? {} : { [PORT]: port }) });
    stdout.write(t('已去掉 API key，控制台回到只接受本机访问\n', 'The API key is removed; the console answers this machine only again\n'));
    return restartConsole();
  }

  // A port on its own moves the console. It must not add the key the bare
  // command generates: listening on another port does not open it up.
  if (options.key === undefined && options.host === undefined && options.port !== undefined) {
    const file = saveSecrets(env, { [PORT]: port });
    stdout.write(t(`已保存到 ${file}\n`, `Saved to ${file}\n`));
    stdout.write(`port: ${port}\n`);
    stdout.write(t(`控制台将监听 http://127.0.0.1:${port}/\n`, `The console will listen on http://127.0.0.1:${port}/\n`));
    return restartConsole();
  }

  const key = options.key ?? randomBytes(32).toString('base64url');
  if (key.length < 16 || !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error(t('API key 至少 16 个可打印字符，不能有空格', 'The API key must be at least 16 printable characters without spaces'));
  }
  const host = options.host ?? saved[HOST];
  const file = saveSecrets(env, { [KEY]: key, [HOST]: host, ...(options.port === undefined ? {} : { [PORT]: port }) });
  stdout.write(t(`已保存到 ${file}\n`, `Saved to ${file}\n`));
  stdout.write(`${KEY}=${key}\nhost: ${host ?? '0.0.0.0'}\nport: ${port}\n`);
  stdout.write(t(`在别的机器上打开 http://<这台机器的地址>:${port}，输入这个 key\n`, `From another machine, open http://<this machine>:${port} and enter the key\n`));
  return restartConsole();
}
