// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { capabilities } from '../../daemon/src/capabilities.mjs';

import { assertUpgradeTarget, defaultConsoleEndpoint, readConsoleToken, upgradeTargetNames } from '../../console/src/targets.mjs';
import { pm2Defaults, restartCommand } from './control.mjs';
import { t } from './i18n.mjs';
import { prepareConsole, runConsoleJob } from './console-client.mjs';

// What the blocking step amounts to, for the terminal that ran it. A published
// preview can be older than the installed release (the Windows channel only
// publishes some builds); the console keeps the newer one, and saying
// "published" there would describe a downgrade nobody wanted.
export function upgradeAnnouncement(state) {
  const version = state.version ? ` ${state.version}` : '';
  if (state.skippedOlder) {
    const stale = state.staleVersion ? ` ${state.staleVersion}` : '';
    return t(
      `发布通道的最新版本${stale} 比当前${version} 旧，已保持当前版本（${state.release}）\n`,
      `The published preview${stale} is older than the installed${version}; kept it (${state.release})\n`,
    );
  }
  return state.published
    ? t(`已发布${version}，升级服务已切换到该版本（${state.release}）\n`, `Published${version}; the console now runs it (${state.release})\n`)
    : t(`已是最新版本${version}（${state.release}）\n`, `Already on the latest release${version} (${state.release})\n`);
}

// `ovsa upgrade [target] [--wait]`. First a blocking request: the console
// publishes the latest release and moves itself onto it. Then the upgrade of
// the instances is handed to it as a job; --wait follows the job to its end.
// The console remembers what it published, so the job needs no word of it
// from here, and an interrupted command loses nothing by being run again.
export async function upgradeCommand(args, {
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  restartDirect = () => restartCommand('console', { env, stdout, stderr }),
  consoleReadyOptions,
  pollIntervalMs,
} = {}) {
  if (!capabilities.upgrade) {
    stderr.write('Automatic release upgrades are not available on this platform. Run the installer again, then run ovsa restart.\n');
    return 1;
  }
  const wait = args.includes('--wait');
  const [named = 'all', ...extra] = args.filter((arg) => arg !== '--wait');
  if (extra.length > 0 || named.startsWith('-')) {
    stderr.write(`usage: ovsa upgrade [${upgradeTargetNames().join('|')}] [--wait]\n`);
    return 2;
  }
  // The name people see (Bob) works too, as in the other commands.
  const target = assertUpgradeTarget(named.toLowerCase());
  const socketPath = env.OV_SUPERAGENT_CONSOLE_SOCKET || defaultConsoleEndpoint();
  const token = await readConsoleToken().catch(() => '');
  // The environment this command would restart the apps with (console-client.mjs).
  const { pm2Env } = pm2Defaults(env);
  const state = await prepareConsole({ socketPath, token, env: pm2Env, upgrade: true, restartDirect, readyOptions: consoleReadyOptions });
  stdout.write(upgradeAnnouncement(state));
  // Nothing moved: there is no release to roll the apps onto, so a job would
  // only restart them on the release they already run.
  if (state.skippedOlder) return 0;
  return runConsoleJob({
    socketPath,
    token,
    env: pm2Env,
    body: { action: 'upgrade', target },
    wait,
    stdout,
    stderr,
    ...(pollIntervalMs ? { intervalMs: pollIntervalMs } : {}),
  });
}
