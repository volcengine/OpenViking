// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { bundledDwsCli } from './dws-cli-bin.mjs';
import { bundledLarkCli } from './lark-cli-bin.mjs';
import { bundledRipgrep } from './ripgrep-bin.mjs';
import { bundledSlackCli } from './slack/cli.mjs';

// One catalog for every local runtime's PATH and command discovery prompt.
// Add future bundled CLIs here after wiring their installation and config.
// `connectors` names the IMs whose work a CLI serves: the prompt lists a CLI
// only on an instance that runs one of them (conversation-policy.mjs), while
// PATH keeps every installed binary (process-utils.mjs), so a runtime can still
// reach one another section names.
export function agentCliCommands(config = {}) {
  const dws = config.dwsCliBin === undefined ? bundledDwsCli() : config.dwsCliBin;
  return [
    { name: 'lark-cli', bin: config.larkCliBin || bundledLarkCli(), versionArgs: ['--version'], connectors: ['lark'] },
    { name: 'slack', bin: config.slackCliBin || bundledSlackCli(), versionArgs: ['version', '--skip-update', '--no-color'], connectors: ['slack'] },
    ...(config.connectors?.includes('dingtalk') && dws ? [{ name: 'dws', bin: dws, versionArgs: ['--version'], connectors: ['dingtalk'] }] : []),
    { name: 'rg', bin: config.ripgrepBin || bundledRipgrep(), versionArgs: ['--version'] },
  ];
}

export function ripgrepCommand(config = {}) {
  return agentCliCommands(config).find(({ name }) => name === 'rg').bin;
}

// Quote a single executable, not a shell command with arguments.
export function cliShellCommand(bin) {
  return /^[a-zA-Z0-9_@%+=:,./-]+$/.test(bin) ? bin : `'${bin.replaceAll("'", "'\\''")}'`;
}

export function cliCommandCode(bin, args = '') {
  const command = cliShellCommand(bin) + args;
  const fence = '`'.repeat(Math.max(0, ...(command.match(/`+/g) || []).map(run => run.length)) + 1);
  return `${fence}${command}${fence}`;
}
