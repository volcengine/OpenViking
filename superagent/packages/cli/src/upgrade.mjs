// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { capabilities } from '../../daemon/src/capabilities.mjs';

import { assertUpgradeTarget, defaultUpdaterEndpoint, loadTargets, readUpdaterToken, upgradeTargetNames } from '../../updater/src/targets.mjs';
import { restartCommand } from './control.mjs';
import { t } from './i18n.mjs';
import { leaveRestartNotices, prepareUpdater, runUpdaterJob, takeNote } from './updater-client.mjs';

// `ovsa upgrade [target] [--wait]`. First a blocking request: the updater
// publishes the latest release and moves itself onto it. Then the upgrade of
// the instances is handed to it as a job; --wait follows the job to its end.
export async function upgradeCommand(args, {
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  restartDirect = () => restartCommand('updater', { env, stdout, stderr }),
  updaterReadyOptions,
  pollIntervalMs,
} = {}) {
  if (!capabilities.updater) {
    stderr.write('Automatic release upgrades are not available on this platform. Stop OpenViking SuperAgent and update the installation manually.\n');
    return 1;
  }
  const wait = args.includes('--wait');
  let parsed;
  try { parsed = takeNote(args); } catch { parsed = null; }
  const [target = 'all', ...extra] = (parsed?.rest ?? ['-']).filter((arg) => arg !== '--wait');
  if (extra.length > 0 || target.startsWith('-')) {
    stderr.write(`usage: ovsa upgrade [${upgradeTargetNames().join('|')}] [--note <text>] [--wait]\n`);
    return 2;
  }
  assertUpgradeTarget(target);
  const socketPath = env.OV_SUPERAGENT_UPDATER_SOCKET || defaultUpdaterEndpoint();
  const token = await readUpdaterToken().catch(() => '');
  const state = await prepareUpdater({ socketPath, token, upgrade: true, restartDirect, readyOptions: updaterReadyOptions });
  const version = state.version ? ` ${state.version}` : '';
  stdout.write(state.published
    ? t(`已发布${version}，升级服务已切换到该版本（${state.release}）\n`, `Published${version}; the updater now runs it (${state.release})\n`)
    : t(`已是最新版本${version}（${state.release}）\n`, `Already on the latest release${version} (${state.release})\n`));
  leaveRestartNotices({ env, target, targets: loadTargets(env), action: 'upgrade', note: parsed.note });
  return runUpdaterJob({
    socketPath,
    token,
    body: { action: 'upgrade', target, published: state.published === true },
    wait,
    stdout,
    stderr,
    ...(pollIntervalMs ? { intervalMs: pollIntervalMs } : {}),
  });
}
