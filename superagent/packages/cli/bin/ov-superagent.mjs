#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0


import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { isLanguage, languageChoice, saveLanguage, setLanguage, t } from '../src/i18n.mjs';
import { PALETTE, flushOutput, padEnd, styler, width } from '../src/ui.mjs';

// The `ov-superagent` command. Each subcommand loads only what it needs, so `setup`
// and `help` work before any manifest exists. --lang zh|en anywhere on the
// line (but in `ovsa pi`, whose arguments are Pi's) picks the language and
// keeps it for later commands; alone, it only does that.

// [command, arguments, what it does], in groups.
const commands = () => {
  const target = t('[实例|console]', '[instance|console]');
  return [
    [t('配置', 'Set up'), [
      ['setup', '', t('添加、修改或删除实例：接入消息渠道、设主渠道等',
        'Add, change or remove an instance: connect messaging channels, pick the primary channel')],
      ['connector add', t('<Git 仓库> [渠道...] [--ref <版本>] [--yes]', '<Git repository> [connector...] [--ref <ref>] [--yes]'),
        t('在本机安装或更新外部渠道', 'Install or update external connectors on this machine')],
      ['connector on|off', t('<渠道> [实例]', '<connector> [instance]'),
        t('给一个实例打开或关掉外部渠道；打开时可加 --variables <文件>', 'Turn an external connector on or off for one instance; on takes --variables <file>')],
      ['connector list', '', t('查看装了哪些外部渠道、哪些实例打开了', 'Show the external connectors and the instances that have them on')],
      ['connector remove', t('<渠道>', '<connector>'), t('从本机删除外部渠道', 'Remove an external connector from this machine')],
      ['login', t('<lark|weixin|email|telegram|slack|qq|onebot|dingtalk|外部渠道>', '<lark|weixin|email|telegram|slack|qq|onebot|dingtalk|external>'), t('登录过期或改了密码后重新授权；后面可加实例名',
        'Authorize again after a login expired or a password changed; an instance name may follow')],
    ]],
    [t('运行', 'Run'), [
      ['start', target, t('启动本机已安装的版本；不写实例时启动全部', 'Start the installed release; everything when no instance is named')],
      ['stop', target, t('停止', 'Stop')],
      ['restart', `${target} [--wait]`, t('交给升级服务重启并立即返回；--wait 等待结果', 'Restart through the console and return; --wait follows it to the end')],
      ['status', '', t('查看各进程状态：pid、启动时间、重启次数；没起来的说明原因', 'Show each process: pid, start time, restarts, and why one is not serving')],
      ['usage', t('[实例] [--json]', '[instance] [--json]'), t('查看实例本次启动的 Token 用量', 'Show token usage since an instance started')],
      ['logs', t('[实例]', '[instance]'), t('查看日志', 'Show the logs')],
      ['console auth', '[--key|--host|--show|--off]', t('给控制台设 API key，让别的机器不用 SSH 也能打开；--off 关掉',
        'Give the console an API key so other machines can open it without SSH; --off turns it off')],
    ]],
    [t('维护', 'Maintain'), [
      ['upgrade', t('[实例|all] [--wait]', '[instance|all] [--wait]'), t('升级到最新版本；不写时升级全部；--wait 等待结果', 'Upgrade to the latest release; everything when no instance is named; --wait follows it to the end')],
      ['job', t('<任务编号> [--wait]', '<job-id> [--wait]'), t('查看交给升级服务的重启或升级任务；--wait 等它结束', 'Show how a restart or upgrade handed to the console went; --wait follows it to the end')],
      ['lock', t('[实例] [--break]', '[instance] [--break]'),
        t('查看实例锁是谁的；--break 删掉没人持有的锁', 'Show whose the instance lock is; --break removes one nothing holds')],
      ['autostart', '<enable|disable>', t('开机自动启动（不需要 sudo）', 'Start at login (no sudo needed)')],
      ['pi', t('[参数...]', '[arguments...]'), t('打开内置的 Pi（例如用 /login 登录模型）', 'Open the built-in Pi (e.g. /login to a model)')],
    ]],
    [t('选项', 'Options'), [
      ['--lang', '<zh|en>', t('切换界面语言，之后的命令都用它', 'Switch the interface language, for later commands too')],
    ]],
  ];
};

async function usage(stream) {
  const groups = commands();
  const commandWidth = Math.max(...groups.flatMap(([, rows]) => rows).map(([name, args]) => width(`${name} ${args}`.trim()))) + 2;
  const s = styler(stream);
  if (!s.enabled) {
    const rows = groups.flatMap(([, entries]) => entries).map(([name, args, text]) => `  ${padEnd(`${name} ${args}`.trim(), commandWidth)}${text}`);
    stream.write(`${t('用法：ovsa <命令>', 'Usage: ovsa <command>')}\n\n${rows.join('\n')}\n`);
    return;
  }
  const { releaseInfo } = await import('../src/version.mjs');
  const lines = [`
  ${s.bold(s.gradient('OpenViking SuperAgent', PALETTE.sunset))}  ${s.gray(releaseInfo().version)}
`,
    `  ${t('用法', 'Usage')}  ${s.accent('ovsa')} ${s.gray(t('<命令>', '<command>'))}`];
  for (const [group, rows] of groups) {
    lines.push('', `  ${s.violet(group)}`);
    for (const [name, args, text] of rows) {
      lines.push(`    ${padEnd(`${s.accent(name)} ${s.gray(args)}`, commandWidth)}${text}`);
    }
  }
  stream.write(`${lines.join('\n')}\n`);
}

// The instances on this machine, so their names need not be remembered.
async function listInstances() {
  try {
    const { describeInstances, loadInstances } = await import('../src/instances.mjs');
    const deployment = loadInstances();
    process.stdout.write(deployment
      ? `\n${t('本机的实例（实例名  机器人名字  接入的 IM）：', 'Instances here (name  bot name  IMs):')}\n${describeInstances(deployment)}\n`
      : t('\n还没有实例：运行 ovsa setup 添加一个。\n', '\nNo instance yet: run ovsa setup to add one.\n'));
  } catch {}
}

// Commands that act on instances need the manifest that lists them.
async function needInstances() {
  const { manifestPath } = await import('../src/manifest.mjs');
  if (!fs.existsSync(manifestPath())) throw new Error(t('还没有任何实例：先运行 ovsa setup', 'No instance yet: run ovsa setup first'));
}

async function main([command, ...args], lang) {
  switch (command) {
    case 'setup': {
      const [{ setupCommand }, { Prompter }] = await Promise.all([import('../src/setup.mjs'), import('../src/prompt.mjs')]);
      const prompter = new Prompter({ setupWizard: true });
      try {
        return await setupCommand({ prompter, lang });
      } finally {
        prompter.close();
      }
    }
    case 'connector': {
      const [{ connectorCommand }, { Prompter }] = await Promise.all([import('../src/connectors.mjs'), import('../src/prompt.mjs')]);
      const prompter = new Prompter();
      try {
        const code = await connectorCommand(args, { prompter });
        if (code === null) break;
        return code;
      } finally {
        prompter.close();
      }
    }
    case 'console': {
      if (args[0] !== 'auth') break;
      await needInstances();
      const { consoleAuthCommand } = await import('../src/console-auth.mjs');
      return consoleAuthCommand(args.slice(1));
    }
    case 'start':
    case 'stop':
    case 'restart': {
      const wait = command === 'restart' && args.includes('--wait');
      const rest = wait ? args.filter((arg) => arg !== '--wait') : args;
      if (rest.length > 1 || rest.some((arg) => arg.startsWith('-'))) break;
      await needInstances();
      const control = await import('../src/control.mjs');
      if (command === 'restart') return control.consoleRestartCommand(rest[0], { wait });
      return control[`${command}Command`](rest[0]);
    }
    case 'status': {
      if (args.length) break;
      await needInstances();
      const { statusCommand } = await import('../src/control.mjs');
      return statusCommand();
    }
    case 'usage': {
      const { usageCommand } = await import('../src/usage.mjs');
      return usageCommand(args);
    }
    case 'lock': {
      const rest = args.filter((arg) => arg !== '--break');
      if (rest.length > 1 || rest.some((arg) => arg.startsWith('-'))) break;
      await needInstances();
      const { lockCommand } = await import('../src/control.mjs');
      return lockCommand(rest[0], { break: args.includes('--break') });
    }
    case 'logs': {
      if (args.length > 1) break;
      // Sequential on purpose: `control.mjs` imports the platform facade and
      // `instances.mjs` reaches the same facade through the CommonJS
      // `deployment-config.cjs`, so loading both at once makes the CJS `require`
      // run while the ES module is still evaluating (ERR_REQUIRE_ESM_RACE_CONDITION,
      // Node's own message names the fix). Loading one at a time costs nothing
      // here: these are three small modules and the command tails a log file.
      const { logsCommand } = await import('../src/control.mjs');
      const { chooseInstance, loadInstances } = await import('../src/instances.mjs');
      const { Prompter } = await import('../src/prompt.mjs');
      const prompter = new Prompter();
      const agent = await chooseInstance({ deployment: loadInstances(), requested: args[0], prompter, question: t('看哪个实例的日志', 'Whose logs') })
        .finally(() => prompter.close());
      return logsCommand(agent.id);
    }
    case 'login': {
      const [{ loginCommand }, { Prompter }] = await Promise.all([import('../src/login.mjs'), import('../src/prompt.mjs')]);
      const prompter = new Prompter();
      try {
        return await loginCommand(args, { prompter });
      } finally {
        prompter.close();
      }
    }
    case 'upgrade': {
      const { upgradeCommand } = await import('../src/upgrade.mjs');
      return upgradeCommand(args);
    }
    case 'job': {
      const wait = args.includes('--wait');
      const rest = args.filter((arg) => arg !== '--wait');
      if (rest.length !== 1 || rest[0].startsWith('-')) break;
      const { jobCommand } = await import('../src/control.mjs');
      return jobCommand(rest[0], { wait });
    }
    case 'autostart': {
      const { autostartCommand } = await import('../src/autostart.mjs');
      return autostartCommand(args);
    }
    case 'sail': {
      // The banner from setup.
      const [{ playBanner }, { releaseInfo }] = await Promise.all([import('../src/banner.mjs'), import('../src/version.mjs')]);
      await playBanner({ version: releaseInfo().version });
      return 0;
    }
    case 'pi': {
      const { managedPiBin } = await import('../../daemon/src/pi-runtime.mjs');
      const child = spawn(process.execPath, [managedPiBin(), ...args], { stdio: 'inherit' });
      return new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 0)));
    }
    case '--version':
    case 'version': {
      const { releaseInfo } = await import('../src/version.mjs');
      const release = releaseInfo();
      process.stdout.write(`ov-superagent ${release.version}${release.platform ? ` (${release.platform})` : ''}\n`);
      return 0;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      await usage(process.stdout);
      await listInstances();
      return 0;
    default:
      process.stderr.write(t(`ovsa：没有「${command}」这个命令\n\n`, `ovsa: there is no command "${command}"\n\n`));
      break;
  }
  await usage(process.stderr);
  return 2;
}

// --lang zh|en wherever it is, and the rest of the line.
function takeLanguage(argv) {
  if (argv[0] === 'pi') return { args: argv, lang: null };
  const args = [];
  let lang = null;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--lang') lang = argv[++index] ?? '';
    else if (argv[index].startsWith('--lang=')) lang = argv[index].slice('--lang='.length);
    else args.push(argv[index]);
  }
  return { args, lang };
}

const { args, lang } = takeLanguage(process.argv.slice(2));
try {
  setLanguage(languageChoice({ flag: lang }).language);
  if (lang !== null && !isLanguage(lang)) {
    process.stderr.write(t('--lang 只能是 zh 或 en\n', '--lang takes zh or en\n'));
    process.exitCode = 2;
  } else if (lang !== null && args.length === 0) {
    saveLanguage(lang);
    process.stdout.write(t('界面语言已切换为中文\n', 'The interface language is now English\n'));
    process.exitCode = 0;
  } else {
    if (lang !== null) saveLanguage(lang);
    process.exitCode = await main(args, lang);
  }
} catch (error) {
  process.stderr.write(`${error.name === 'PromptAborted' ? t('已取消', 'Cancelled') : error.message}\n`);
  process.exitCode = 1;
}
// Setup must return the terminal once it is over, finished or cancelled, though
// something it started still runs (the search for agents, an agent CLI being
// updated) or a stray handle keeps the event loop alive: otherwise the installer
// never reaches the shell prompt it is supposed to return to.
if (args[0] === 'setup' && process.stdin.isTTY) {
  // Do not let the shell reclaim the terminal while the final summary is
  // still queued (notably on Windows).
  await Promise.all([flushOutput(process.stdout), flushOutput(process.stderr)]);
  process.exit(process.exitCode ?? 0);
}
