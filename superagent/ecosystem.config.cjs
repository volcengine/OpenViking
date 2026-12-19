// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

'use strict';

const fs = require('node:fs');
const { homeDir: platformHomeDir } = require('./packages/daemon/src/platform/index.mjs');
const { capabilities } = require('./packages/daemon/src/capabilities.mjs');
const { ecosystemSearchPath, pm2Bin, pm2Options } = require('./packages/console/src/pm2-platform.mjs');
const { defaultConsoleEndpoint } = require('./packages/console/src/targets.mjs');
const path = require('node:path');
const {
  deploymentDaemonEnvOverrides,
  loadDeploymentManifest,
  openVikingAgentEnv,
  resolvedDeploymentDaemonEnv,
} = require('./deployment-config.cjs');

const releaseDir = __dirname;
const daemonDir = path.join(releaseDir, 'packages', 'daemon');
const consoleDir = path.join(releaseDir, 'packages', 'console');
// The caller's PATH first; the usual system directories only as a fallback.
// Put first, they once handed the managed Pi a system Node v10.
const fallbackPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
// An installed release runs on the Node it ships; a source checkout on the
// Node running pm2. Windows packages keep it in runtime\, POSIX ones in node/bin/.
const releaseNode = [
  path.join(releaseDir, 'node', 'bin', 'node'),
  path.join(releaseDir, 'runtime', 'node.exe'),
].find(candidate => fs.existsSync(candidate));

const common = Object.freeze({
  interpreter: releaseNode ?? process.execPath,
  exec_mode: 'fork',
  ...pm2Options(),
  instances: 1,
  autorestart: true,
  wait_ready: true,
  time: false,
  merge_logs: true,
  filter_env: ['OPENVIKING_'],
});

function defined(values) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

function buildEcosystem(sourceEnv = process.env) {
  const homeDir = platformHomeDir(sourceEnv);
  if (!homeDir || !path.isAbsolute(homeDir)) throw new Error('HOME must be an absolute path');
  const baseDir = path.join(homeDir, '.ov-superagent');
  const deployment = loadDeploymentManifest(sourceEnv);
  if (deployment.agents.some((agent) => agent.port === 3737)) {
    throw new Error('agent port 3737 conflicts with the console port');
  }
  const sharedDaemonEnv = resolvedDeploymentDaemonEnv(deployment, sourceEnv);
  const systemDaemonEnvOverrides = deploymentDaemonEnvOverrides(sourceEnv);

  const daemonApps = deployment.agents.map((agent) => ({
    ...common,
    name: `superagent-${agent.id}`,
    script: path.join(daemonDir, 'src', 'main.mjs'),
    cwd: daemonDir,
    restart_delay: 2000,
    // A start that fails takes about a second, and pm2 counts it against
    // max_restarts: ten of those were spent in about half a minute, after which
    // the instance stayed down. Back off (5 s, growing to pm2's 15 s cap) and
    // keep trying for about five minutes instead, so a condition that clears
    // on its own (an OpenViking that is still booting) does clear.
    exp_backoff_restart_delay: 5000,
    min_uptime: '30s',
    max_restarts: 20,
    kill_timeout: 30000,
    listen_timeout: 30000,
    env: defined({
      ...sharedDaemonEnv,
      NODE_ENV: 'production',
      OV_SUPERAGENT_CONFIG: deployment.manifestPath,
      OV_SUPERAGENT_INSTANCE_ID: agent.id,
      OV_SUPERAGENT_UPGRADE_TARGET: agent.id,
      OV_SUPERAGENT_HOST: '127.0.0.1',
      OV_SUPERAGENT_HTTP_ENABLED: 'true',
      OV_SUPERAGENT_CHANNEL: agent.channel,
      OV_SUPERAGENT_CONNECTORS_JSON: JSON.stringify(agent.connectors),
      OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON: agent.externalConnectors?.length
        ? JSON.stringify(agent.externalConnectors) : undefined,
      OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON: agent.emailAccounts.length > 0 ? JSON.stringify(agent.emailAccounts) : undefined,
      OV_SUPERAGENT_PORT: String(agent.port),
      // Empty for an instance without the lark connector, so a profile in
      // pm2's own environment cannot leak into it.
      OV_SUPERAGENT_LARK_PROFILE: agent.profile || '',
      LARKSUITE_CLI_PROFILE: agent.profile || '',
      OV_SUPERAGENT_AGENT_NAME: agent.displayName,
      OV_SUPERAGENT_DATA_DIR: agent.dataDir,
      OV_SUPERAGENT_TEMP_DIR: agent.tempDir || sharedDaemonEnv.OV_SUPERAGENT_TEMP_DIR || '',
      OV_SUPERAGENT_WORKSPACE: agent.workspace,
      OV_SUPERAGENT_MODEL: agent.model,
      ...openVikingAgentEnv(agent),
      PATH: ecosystemSearchPath(sourceEnv, fallbackPath),
    }),
  }));

  // The console accepts connections from other machines when the owner opened
  // it (`ovsa console auth`), and Windows Firewall matches a program by its exact
  // image path. The Windows installer links the installed release's Node at
  // <base>\runtime\node.exe, so the console runs on that one path and the
  // firewall's answer for it outlives every upgrade. Only the installed release
  // uses it: a source checkout, an isolated copy and every other app keep the
  // release's own Node.
  const consoleNode = path.join(baseDir, 'runtime', 'node.exe');
  // realpath: a runner's 8.3 temp path and the release's real name can differ.
  const installedHere = (() => {
    try {
      const relative = path.relative(fs.realpathSync(path.join(baseDir, 'releases')), fs.realpathSync(releaseDir));
      return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
    } catch { return false; }
  })();
  const consoleApp = {
    ...common,
    ...(installedHere && fs.existsSync(consoleNode) ? { interpreter: consoleNode } : {}),
    name: 'superagent-console',
    script: path.join(consoleDir, 'src', 'main.mjs'),
    cwd: consoleDir,
    restart_delay: 1000,
    min_uptime: '10s',
    max_restarts: 10,
    kill_timeout: 5000,
    listen_timeout: 10000,
    env: {
      ...systemDaemonEnvOverrides,
      NODE_ENV: 'production',
      OV_SUPERAGENT_CONFIG: deployment.manifestPath,
      OV_SUPERAGENT_CONSOLE_RELEASE_LINK: path.join(baseDir, 'current'),
      OV_SUPERAGENT_CONSOLE_SOCKET: defaultConsoleEndpoint(homeDir),
      // The console drives the same pm2 daemon the ov-superagent command uses.
      PM2_HOME: sourceEnv.PM2_HOME || path.join(baseDir, 'pm2'),
      // bin\pm2 on POSIX, bin\pm2.cmd on Windows: the console's PM2 comes
      // from the release it drives either way.
      PM2_BIN: pm2Bin(releaseDir),
      PATH: ecosystemSearchPath(sourceEnv, fallbackPath),
    },
  };

  return {
    apps: [
      ...daemonApps,
      ...(capabilities.console ? [
        consoleApp,
        // Hand-over from a release whose console was still the pm2 app
        // superagent-updater. That release's code is what moves an install onto
        // this one, and it starts this file with `--only superagent-updater`.
        // Under that name main.mjs only replaces itself with superagent-console.
        // Nothing else starts this entry. Delete it, with the two other places
        // marked "hand-over", once no install from before the rename is upgraded.
        ...(capabilities.upgrade ? [{ ...consoleApp, name: 'superagent-updater' }] : []),
      ] : []),
    ],
  };
}

module.exports = {
  ...buildEcosystem(),
  buildEcosystem,
};
