// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshInvocation } from '../../../managed-dsh.cjs';

import { execFile as execFileCallback } from '../../daemon/src/platform/index.mjs';
import { WINDOWS_CODEX_APP, isCodexAppPath, refreshCodexApp } from '../../daemon/src/platform/codex-app.mjs';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { cleanPm2ControlEnv } from '../../console/src/pm2.mjs';
import { safeError } from '../../daemon/src/logger.mjs';
import { AGY_MINIMUM, AGY_UPDATE_COMMAND, agyVersionProblem } from '../../daemon/src/agy-runtime.mjs';
import { prepareAgyGeminiDir } from '../../daemon/src/ov-isolation.mjs';
import { managedPiBin } from '../../daemon/src/pi-runtime.mjs';
import { assertSupportedOpencodeVersion } from '../../daemon/src/opencode-runtime.mjs';
import { DSH_DEFAULT_MODEL, DSH_INSTALL_COMMAND, assertSupportedDshVersion, dshVersionText, isTestedDshVersion } from '../../daemon/src/dsh-runtime.mjs';
import {
  parseQoderVersion,
  qoderAuthConfigured,
  qoderCliBin,
  qoderConfigDirEnv,
  qoderDefaultCli,
  qoderTokenEnvVars,
} from '../../daemon/src/qoder-runtime.mjs';
import {
  resolveDeerflowConfigPath,
  resolveDeerflowPython,
} from '../../daemon/src/deerflow-runtime.mjs';
import { t } from './i18n.mjs';
import { belowMinimum, cliVersion } from './runtime-update.mjs';
import { probeAcp, probeAgyAcp, probeAppServer, probeCopilotHeadless, probeDroidJsonRpc, probeDsh } from './runtime-probe.mjs';

// Setup only checks the agent runtimes; installing and logging in to them is
// the user's business. Pi ships with OpenViking SuperAgent and reuses the user's ~/.pi/agent.

// What people call each runtime, by its id.
export const RUNTIME_LABELS = Object.freeze({
  codex: 'Codex', claude: 'Claude Code', pi: 'Pi', traex: 'TraeX', opencode: 'OpenCode', agy: 'Antigravity', qoder: 'Qoder',
  dsh: 'DeepSeek Harness', copilot: 'GitHub Copilot', droid: 'Factory Droid', deerflow: 'DeerFlow',
});

const execFile = promisify(execFileCallback);
const require = createRequire(import.meta.url);
const { DAEMON_SECRET_ENV_FIELDS, loadSecretsFile } = require('../../../deployment-config.cjs');

export { findExecutable as which } from '../../daemon/src/platform/index.mjs';
import { findExecutable as which } from '../../daemon/src/platform/index.mjs';

// A configured `*_BIN` is either an absolute path or a bare command name that
// the shell would find on PATH. `path.resolve('dsh')` is `$CWD/dsh`: resolving
// a bare name skipped the PATH search and pinned a path that usually does not
// exist, so a working install was reported as broken (and pinned into the
// manifest). A value carrying a separator stays a path, as before.
function locateBinary(candidate, env) {
  return path.isAbsolute(candidate) || candidate.includes(path.sep)
    ? path.resolve(candidate)
    : which(candidate, env);
}

async function run(execFileImpl, command, args, env) {
  try {
    const { stdout, stderr } = await execFileImpl(command, args, { env, timeout: 20_000 });
    return { ok: true, stdout: String(stdout), stderr: String(stderr ?? '') };
  } catch (error) {
    return { ok: false, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? '') };
  }
}

// What ~/.ov-superagent/secrets.env gives the daemon (deployment-config.cjs), so
// the probes see the keys the daemon will have. A file that cannot be read gives
// nothing here; the daemon reports it when it starts.
function daemonSecrets(env) {
  try { return loadSecretsFile(env); } catch { return {}; }
}

// The environment the daemon starts a runtime in: what pm2 forwards from this
// shell (cleanPm2ControlEnv, an allowlist) plus the secrets file. A login, an
// endpoint or a config home that only this shell has never reaches the daemon,
// so it cannot make a runtime usable there.
function daemonEnv(env) {
  return { ...daemonSecrets(env), ...cleanPm2ControlEnv(env) };
}

// config.toml as { 'table.name': { key: value } }, the top level under ''. Only
// one-line string and boolean values are read, which is all the checks below
// need; anything else is skipped rather than misread.
function tomlTables(text) {
  const tables = { '': {} };
  let table = tables[''];
  for (const line of text.split(/\r?\n/).map((entry) => entry.trim())) {
    if (line.startsWith('[[')) { table = {}; continue; }
    const header = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      const name = header[1].split('.').map((part) => part.trim().replace(/^"(.*)"$/, '$1')).join('.');
      table = tables[name] ??= {};
      continue;
    }
    const pair = /^([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(true|false))\s*(?:#.*)?$/.exec(line);
    if (pair) table[pair[1]] = pair[4] ? pair[4] === 'true' : pair[2] ?? pair[3];
  }
  return tables;
}

// `codex login status` answers the OpenAI login only, but Codex also runs on a
// custom model provider (Ollama, OpenRouter, a self-hosted endpoint): the one
// config.toml selects at its top level and defines under
// [model_providers.<id>]. A provider set in a [profiles.<name>] table applies
// only under `--profile`, which the daemon never passes (and Codex 0.166 refuses
// to start on a top-level `profile = "<name>"`), so it does not count. Returns
// { id, missingKey } for such a provider, missingKey naming the variable it
// reads its key from (env_key) when `env` lacks it; null when Codex needs the
// OpenAI login.
function codexCustomProvider(env) {
  let text;
  try {
    text = fs.readFileSync(path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'config.toml'), 'utf8');
  } catch { return null; }
  const tables = tomlTables(text);
  const id = tables[''].model_provider;
  if (typeof id !== 'string' || !id || id === 'openai') return null;
  // Named but not defined, or defined as needing the OpenAI login: no way around it.
  const provider = tables[`model_providers.${id}`];
  if (!provider || provider.requires_openai_auth === true) return null;
  const key = typeof provider.env_key === 'string' ? provider.env_key : '';
  return { id, missingKey: key && !env[key]?.trim() ? key : '' };
}

// The standalone installer normally exposes a stable bin directory. A shell
// can also put the release itself on PATH. Only use its current link when
// both names point to the same file. Leave npm shims and manual pins alone.
function standaloneEntry(file) {
  const current = file.replace(/([\\/]packages[\\/]standalone[\\/])releases[\\/][^\\/]+([\\/](?:bin[\\/])?codex(?:\.exe)?)$/i, '$1current$2');
  if (current !== file) {
    try { if (fs.realpathSync.native(current) === fs.realpathSync.native(file)) return current; } catch {}
  }
  return file;
}

async function detectCodex({ env, execFileImpl }) {
  const explicit = env.CODEX_BIN;
  const found = explicit ? null : which('codex', env);
  const desktop = explicit ? explicit === WINDOWS_CODEX_APP : !found || isCodexAppPath(found);
  const bin = desktop ? await refreshCodexApp({ force: true, env }) : explicit || standaloneEntry(found);
  const result = { id: 'codex', label: RUNTIME_LABELS.codex, model: 'codex:', bin: desktop && bin ? WINDOWS_CODEX_APP : bin,
    binEnv: 'CODEX_BIN', available: false, note: t('未安装', 'not installed') };
  if (explicit && !bin) return { ...result, note: t('未找到 Codex 桌面版的命令行程序', 'Codex desktop CLI not found') };
  if (explicit && !desktop) {
    try {
      const file = locateBinary(explicit, env);
      if (!file || !fs.statSync(file).isFile()) return result;
      fs.accessSync(file, fs.constants.X_OK);
    } catch { return result; }
  }
  if (!bin) return result;
  const [login, version] = await Promise.all([['login', 'status'], ['--version']].map((args) => run(execFileImpl, bin, args, env)));
  result.version = cliVersion(version.stdout);
  if (login.ok) return { ...result, available: true, note: t('已登录', 'logged in') };
  const provider = codexCustomProvider(env);
  if (!provider) {
    return { ...result, note: t('未登录：先运行 codex login（或配置自定义 model provider）',
      'not logged in: run codex login first (or configure a custom model provider)') };
  }
  const { id, missingKey } = provider;
  if (missingKey) {
    // A key the daemon forwards can go in the secrets file; any other never reaches it.
    const fix = DAEMON_SECRET_ENV_FIELDS.includes(missingKey)
      ? t('写进 ~/.ov-superagent/secrets.env', 'add it to ~/.ov-superagent/secrets.env')
      : t('daemon 进程拿不到这个变量', 'the daemon process does not receive it');
    return { ...result, note: t(`未登录 OpenAI；自定义 model provider「${id}」要用 ${missingKey}：${fix}`,
      `no OpenAI login; the custom model provider "${id}" needs ${missingKey}: ${fix}`) };
  }
  return { ...result, available: true, note: t(`未登录 OpenAI，但配置了自定义 model provider「${id}」，可以直接用`,
    `no OpenAI login, but the custom model provider "${id}" is configured: usable as is`) };
}

// `claude auth status` answers the Anthropic login only, but Claude Code also
// runs on an Anthropic-compatible endpoint (ANTHROPIC_BASE_URL away from the
// official host: a gateway, Ollama, OpenRouter) or on a key. Returns what it runs
// on instead, for the note, or ''.
function claudeWithoutLogin(env) {
  const base = env.ANTHROPIC_BASE_URL?.trim();
  if (base && !/^https?:\/\/api\.anthropic\.com(?:\/|$)/i.test(base)) return `ANTHROPIC_BASE_URL=${base}`;
  return ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].find((key) => env[key]?.trim()) ?? '';
}

async function detectClaude({ env, execFileImpl }) {
  const bin = which('claude', env);
  const result = { id: 'claude', label: RUNTIME_LABELS.claude, model: 'claude:', bin, binEnv: 'CLAUDE_BIN', available: false, note: t('未安装', 'not installed') };
  if (!bin) return result;
  const [status, version] = await Promise.all([['auth', 'status'], ['--version']].map((args) => run(execFileImpl, bin, args, env)));
  result.version = cliVersion(version.stdout);
  let loggedIn = false;
  try { loggedIn = JSON.parse(status.stdout || '{}').loggedIn === true; } catch {}
  if (loggedIn) return { ...result, available: true, note: t('已登录', 'logged in') };
  const via = claudeWithoutLogin(env);
  return via
    ? { ...result, available: true, note: t(`未登录 Anthropic，但配置了 ${via}，可以直接用`, `no Anthropic login, but ${via} is configured: usable as is`) }
    : { ...result, note: t('未登录：先运行 claude auth login', 'not logged in: run claude auth login first') };
}

function qoderConfigFromEnv(env) {
  return {
    qoderSite: env.OV_SUPERAGENT_QODER_SITE,
    qoderConfigDir: env[qoderConfigDirEnv({ qoderSite: env.OV_SUPERAGENT_QODER_SITE })],
    qoderBin: env.QODER_BIN,
  };
}

// Qoder is one CLI (the daemon driver speaks its private SDK protocol), so
// setup checks the binary, its version and the sign-in. A PAT in the
// environment counts as signed in.
async function detectQoder({ env, execFileImpl }) {
  const config = qoderConfigFromEnv(env);
  const cliName = qoderDefaultCli(config);
  const result = {
    id: 'qoder', label: RUNTIME_LABELS.qoder, model: 'qoder', bin: null, binEnv: 'QODER_BIN',
    available: false, note: t('未安装', 'not installed'),
  };
  const bin = qoderCliBin(config, env, {
    findExecutable: (name) => which(name, env),
    exists: (file) => fs.existsSync(file),
  });
  if (!bin) {
    return { ...result, note: t(`未安装 ${cliName}`, `${cliName} not installed`) };
  }
  const authenticated = qoderAuthConfigured(config, env);
  const probe = await run(execFileImpl, bin, ['--version'], env);
  const version = probe.ok ? parseQoderVersion(probe.stdout || probe.stderr) : null;
  if (!version) {
    return { ...result, bin, note: t(`${cliName} 版本无法识别`, `unrecognised ${cliName} version`) };
  }
  if (!authenticated) {
    return {
      ...result,
      bin,
      version: version.raw,
      note: t(
        `未登录或未配置 PAT：先运行 ${cliName} 登录，或设置 ${qoderTokenEnvVars(config)[0]}`,
        `not logged in and no PAT: run ${cliName} login, or set ${qoderTokenEnvVars(config)[0]}`,
      ),
    };
  }
  return {
    ...result,
    bin,
    available: true,
    version: version.raw,
    note: t(`已登录，v${version.raw}`, `logged in, v${version.raw}`),
  };
}

async function detectPi({ env, execFileImpl, piBin }) {
  const piModels = await run(execFileImpl, process.execPath, [piBin, '--list-models'], { ...env, PI_OFFLINE: '1' });
  const models = piModels.stdout.split('\n').slice(1).map((line) => line.trim().split(/\s+/))
    .filter((columns) => columns.length >= 2).map(([provider, model]) => `${provider}/${model}`);
  return {
    id: 'pi', label: RUNTIME_LABELS.pi, builtIn: true, model: 'pi', bin: null, binEnv: null,
    available: models.length > 0,
    note: models.length > 0 ? t(`用 ~/.pi/agent 里的 ${models[0]}`, `uses ${models[0]} from ~/.pi/agent`)
      : t('没有可用模型：运行 ovsa pi 后 /login，或编辑 ~/.pi/agent/models.json', 'no model yet: run ovsa pi and /login, or edit ~/.pi/agent/models.json'),
  };
}

// Looks for every runtime at once, so the whole search takes as long as the
// slowest one and nobody has to wait for it: each answer is [{ id, label,
// model, bin, binEnv, available, note, version? }], in the order setup prefers
// them. best() is the first one that can work right away, known as soon as the
// ones before it have answered, and one that still needs a model when there is
// no other; null when none can run. all() is the whole list.
export function searchRuntimes({
  env = process.env,
  execFileImpl = execFile,
  piBin = managedPiBin(),
  probe = probeAppServer,
  acpProbe = probeAcp,
  agyProbe = probeAgyAcp,
  dshProbe = probeDsh,
  copilotProbe = probeCopilotHeadless,
  droidProbe = probeDroidJsonRpc,
} = {}) {
  // Codex and Claude Code read their login and endpoint from the environment, so
  // they are judged in the one the daemon will start them in.
  const spawnEnv = daemonEnv(env);
  const answers = [
    detectCodex({ env: spawnEnv, execFileImpl }),
    detectClaude({ env: spawnEnv, execFileImpl }),
    detectPi({ env, execFileImpl, piBin }),
    detectTraex({ env, execFileImpl, probe }),
    detectOpencode({ env, execFileImpl, probe: acpProbe }),
    detectAgy({ env, execFileImpl, probe: agyProbe }),
    detectQoder({ env: spawnEnv, execFileImpl }),
    detectDsh({ env, execFileImpl, probe: dshProbe }),
    detectCopilot({ env, execFileImpl, probe: copilotProbe }),
    detectDroid({ env, execFileImpl, probe: droidProbe }),
    detectDeerflow({ env: spawnEnv, execFileImpl }),
  ];
  // A search nobody has asked for yet must not end the process by failing.
  for (const answer of answers) answer.catch(() => {});
  return {
    async best() {
      let unready = null;
      for (const answer of answers) {
        const runtime = await answer;
        if (runtime?.available && !runtime.needsModel) return runtime;
        if (runtime?.available) unready ??= runtime;
      }
      return unready;
    },
    // best() leaves one below the daemon's minimum to setup, which names it.
    async all() {
      return (await Promise.all(answers)).filter(Boolean).map((runtime) => (belowMinimum(runtime)
        ? { ...runtime, available: false, note: t(`${runtime.version} 太旧，跑不了，更新用 ${runtime.id} update`, `${runtime.version} is too old to run; update it with ${runtime.id} update`) } : runtime));
    },
  };
}

export async function detectRuntimes(options) {
  return searchRuntimes(options).all();
}

// The same two answers from runtimes that are found already.
export function foundRuntimes(runtimes) {
  const usable = runtimes.filter(({ available }) => available);
  return { best: async () => usable.find(({ needsModel }) => !needsModel) ?? usable[0] ?? null, all: async () => runtimes };
}

// TraeX installs under any of these names; the first one that passes is used.
const TRAEX_COMMANDS = ['traex', 'traecli', 'trae-cli'];

async function detectTraex({ env, execFileImpl, probe }) {
  // A configured binary is authoritative. Do not silently replace it with an
  // unrelated login/configuration from PATH when it fails verification.
  const explicit = env.TRAEX_BIN?.trim() || env.TRAECLI_BIN?.trim();
  const candidates = explicit ? [explicit] : TRAEX_COMMANDS.map((name) => which(name, env)).filter(Boolean);
  const seen = new Set();
  let best = null;
  for (const candidate of candidates) {
    const located = locateBinary(candidate, env);
    let bin = located || candidate;
    let installed = false;
    try {
      if (located) {
        fs.accessSync(located, fs.constants.X_OK);
        installed = fs.statSync(located).isFile();
        // Keep the resolved candidate path as the pinned binary; only follow a
        // symlink so aliases that point at the same real file deduplicate.
        // /var -> /private/var on macOS must not rewrite a plain file path.
        if (installed && fs.lstatSync(located).isSymbolicLink()) {
          bin = fs.realpathSync(located);
        }
      }
    } catch {}
    if (seen.has(bin)) continue;
    seen.add(bin);
    const result = {
      id: 'traex', label: RUNTIME_LABELS.traex, model: 'traex', bin, binEnv: 'TRAECLI_BIN',
      installed, protocolCompatible: false, loggedIn: false, available: false,
      note: t(`找不到可执行文件：${candidate}`, `Executable not found: ${candidate}`),
    };
    if (installed) {
      const protocol = await probe(bin, { env });
      result.protocolCompatible = protocol.compatible;
      if (!protocol.compatible) {
        result.note = t(`不支持 OpenViking SuperAgent 所需的 app-server 握手：${bin}；请升级到支持 app-server 的 TraeX`,
          `Required app-server handshake failed: ${bin}; update to a TraeX with app-server support`);
        if (protocol.reason) result.note += ` (${protocol.reason})`;
      } else {
        const login = await run(execFileImpl, bin, ['login', 'status'], env);
        result.loggedIn = login.ok;
        result.available = login.ok;
        result.note = login.ok ? t('protocol 兼容，已登录', 'Protocol compatible, logged in')
          : t(`protocol 兼容，但登录检查未通过：运行 ${bin} login`, `Protocol compatible, but login check failed: run ${bin} login`);
      }
    }
    if (result.available) return result;
    if (!best || result.protocolCompatible) best = result;
  }
  return best ?? {
    id: 'traex', label: RUNTIME_LABELS.traex, model: 'traex', bin: null, binEnv: 'TRAECLI_BIN',
    installed: false, protocolCompatible: false, loggedIn: false, available: false,
    note: t('未安装', 'not installed'),
  };
}

// DSH owns model execution; OpenViking SuperAgent supplies the bridge and personal_agent MCP.
// Never reuse the daemon's real DSH_HOME here: the probe runs in a private
// temporary home, and model routes are DSH's own settings document there.
//
// `dataDir` probes one instance's own home instead. Setup uses it when the
// operator edits an instance that already exists: that instance's routes live
// in its home, and a throwaway home can never see them, so a configured
// instance would otherwise read as "no route".
export async function detectDsh({
  env = process.env, execFileImpl = execFile, probe = probeDsh, dataDir = '', dshHomeMode = 'isolated', homeDir,
} = {}) {
  const explicit = env.DSH_BIN?.trim();
  const bin = explicit ? locateBinary(explicit, env) : which('dsh', env);
  const result = {
    id: 'dsh', label: RUNTIME_LABELS.dsh, model: 'dsh', bin, binEnv: 'DSH_BIN',
    installed: Boolean(bin), available: false, note: '', route: '', fallbackRoute: '', needsModel: false,
  };
  if (!bin) {
    result.note = explicit
      ? t(`找不到可执行文件：${explicit}（既不是绝对路径，也不在 PATH 里）`,
        `Cannot find the executable ${explicit}: it is neither an absolute path nor on PATH`)
      : t(`未安装：请先自行安装 dsh（${DSH_INSTALL_COMMAND}，Node 24.22.3）`,
        `Not installed: install dsh yourself first (${DSH_INSTALL_COMMAND}, Node 24.22.3)`);
    return result;
  }
  const invocation = dshInvocation(bin, ['--version']);
  let version = await run(execFileImpl, invocation.command, invocation.args, env);
  for (let attempt = 0; attempt < 2 && version.ok && !version.stdout.trim(); attempt += 1) {
    // DSH Desktop's Electron launcher occasionally answers nothing on a cold
    // start (the same binary prints a version on the next try); retry twice
    // with a short pause before calling the install broken.
    await new Promise((resolve) => setTimeout(resolve, 250));
    version = await run(execFileImpl, invocation.command, invocation.args, env);
  }
  if (!version.ok) {
    result.note = t(`无法执行：${bin}`, `Cannot execute: ${bin}`);
    return result;
  }
  // Electron sometimes logs the version instead of printing it, and sometimes
  // answers nothing at all. Take the version from either stream when present;
  // when it is not, let the bridge handshake below (the real gate) decide
  // instead of rejecting the runtime on an empty string.
  const versionText = dshVersionText(version.stdout, version.stderr);
  if (versionText) {
    try { assertSupportedDshVersion(versionText); } catch (error) { result.note = error.message; return result; }
  }
  const versionLabel = !versionText ? t('版本未知', 'unknown version')
    : isTestedDshVersion(versionText) ? versionText : t(`${versionText}，未经测试`, `${versionText}, untested`);
  const secrets = daemonSecrets(env);
  const credential = env.DEEPSEEK_API_KEY || secrets.DEEPSEEK_API_KEY;
  const probeEnv = { ...env, ...secrets, ...(credential ? { DEEPSEEK_API_KEY: credential } : {}) };
  // Availability is the protocol: the binary answers, the bridge handshake
  // succeeds, and DSH can enumerate its own routes. Whether those routes carry
  // credentials is DSH's configuration, not something a
  // keyless probe can decide — so it is reported, never used to hide the runtime.
  const handshake = await probe(bin, { env: probeEnv, ...(dataDir ? { dataDir, dshHomeMode, homeDir } : {}) });
  result.route = handshake.route ?? '';
  result.fallbackRoute = handshake.fallbackRoute ?? '';
  if (!handshake.compatible) {
    result.note = t(`SDK bridge 握手失败：${handshake.reason}`, `SDK bridge handshake failed: ${handshake.reason}`);
    return result;
  }
  result.available = true;
  // No route served a model: setup adds one (ensureDshModel) before it saves
  // the instance, so the runtime stays selectable but is not advertised as
  // ready. The summary line says so instead of naming it like a finished choice.
  result.needsModel = !handshake.route;
  const via = handshake.route || handshake.fallbackRoute || DSH_DEFAULT_MODEL;
  if (handshake.route) {
    result.note = t(`SDK bridge 兼容（${versionLabel}），model route ${via}`,
      `SDK bridge compatible (${versionLabel}), model route ${via}`);
    return result;
  }
  // No route served a model. This probe runs in a throwaway DSH home, so it can
  // never see the routes the model menu wrote into a real instance: say
  // what was actually verified (the protocol) instead of claiming the instance
  // has no model.
  const detail = handshake.note ? `（${handshake.note}）` : '';
  result.note = t(`SDK bridge 兼容（${versionLabel}）；model 目录由 DSH 自己管理，本机内置 route ${via} 需要 DEEPSEEK_API_KEY${detail}`,
    `SDK bridge compatible (${versionLabel}); model routes belong to DSH itself, and the built-in route ${via} needs DEEPSEEK_API_KEY${detail}`);
  return result;
}

// OpenCode runs over ACP; an explicit OPENCODE_BIN is authoritative. ACP alone
// does not prove the user has a model credential, so an initialize handshake
// plus a supported version is what setup verifies (no session, no model call).
async function detectOpencode({ env, execFileImpl, probe }) {
  const explicit = env.OPENCODE_BIN?.trim();
  const bin = explicit ? locateBinary(explicit, env) : which('opencode', env);
  if (!bin) {
    return {
      id: 'opencode', label: RUNTIME_LABELS.opencode, model: 'opencode', bin: null, binEnv: 'OPENCODE_BIN',
      installed: false, available: false,
      note: explicit
        ? t(`找不到可执行文件：${explicit}（既不是绝对路径，也不在 PATH 里）`,
          `Cannot find the executable ${explicit}: it is neither an absolute path nor on PATH`)
        : t('未安装', 'not installed'),
    };
  }
  const result = {
    id: 'opencode', label: RUNTIME_LABELS.opencode, model: 'opencode', bin, binEnv: 'OPENCODE_BIN',
    installed: true, available: false,
    note: '',
  };
  const output = await run(execFileImpl, bin, ['--version'], env);
  if (!output.ok) {
    result.note = t(`无法执行：${bin}`, `Cannot execute: ${bin}`);
    return result;
  }
  let version;
  try {
    version = assertSupportedOpencodeVersion(output.stdout);
  } catch (error) {
    result.note = error.message;
    return result;
  }
  const handshake = await probe(bin, { env });
  if (!handshake.compatible) {
    result.note = t(`ACP 握手失败：${handshake.reason}`, `ACP handshake failed: ${handshake.reason}`);
    return result;
  }
  // Models and credentials stay OpenCode's own (`opencode auth login`).
  result.available = true;
  result.note = t(`protocol 兼容（${version.raw}），使用 opencode 自己的模型和登录配置`,
    `ACP compatible (${version.raw}), uses OpenCode's own model and login`);
  return result;
}

// `agy models` starts every MCP server it finds, OpenViking's included, and
// unlike `agy acp` takes no --gemini-dir, so the same filtered config home
// reaches it through HOME. The token stays reachable through its links.
async function agyLoginCheck(execFileImpl, bin, env) {
  let isolated;
  try {
    isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-agy-detect-'));
    prepareAgyGeminiDir(path.join(isolated, '.gemini'), env);
    const filtered = await run(execFileImpl, bin, ['models'], { ...env, HOME: isolated, USERPROFILE: isolated });
    if (filtered.ok) return filtered;
  } catch {
    // Fall through to the real home below.
  } finally {
    if (isolated) fs.rmSync(isolated, { recursive: true, force: true });
  }
  // Some installs keep the sign-in outside ~/.gemini (the OS keychain or the
  // Windows profile), which a replaced HOME/USERPROFILE hides. The runtime
  // itself keeps the real home and passes --gemini-dir, so the real home is
  // what decides whether agy is signed in.
  return run(execFileImpl, bin, ['models'], env);
}

// Antigravity runs over ACP; an explicit AGY_BIN is authoritative. Handshake
// before login: an agy that is not Antigravity cannot answer the login check
// meaningfully, and `agy models` exits non-zero when nobody is signed in.
async function detectAgy({ env, execFileImpl, probe }) {
  const explicit = env.AGY_BIN?.trim();
  const bin = explicit ? locateBinary(explicit, env) : which('agy', env);
  const result = {
    id: 'agy', label: RUNTIME_LABELS.agy, model: 'agy', bin: bin ?? null, binEnv: 'AGY_BIN',
    installed: Boolean(bin), available: false, note: '',
  };
  if (!bin) {
    result.note = explicit
      ? t(`找不到可执行文件：${explicit}（既不是绝对路径，也不在 PATH 里）`,
        `Cannot find the executable ${explicit}: it is neither an absolute path nor on PATH`)
      : t('未安装', 'not installed');
    return result;
  }
  const version = await run(execFileImpl, bin, ['--version'], env);
  if (!version.ok) {
    result.note = t(`无法执行：${bin}`, `Cannot execute: ${bin}`);
    return result;
  }
  // The handshake refuses an old agy too; asking --version first says so
  // without calling it a handshake failure. Unreadable output is left to it.
  const versionLabel = version.stdout.trim();
  const tooOld = /\d+\.\d+\.\d+/.test(versionLabel) ? agyVersionProblem(versionLabel) : '';
  if (tooOld) {
    result.note = t(`agy 版本太旧（${versionLabel}）：需要 ${AGY_MINIMUM} 或更新，更早的版本会把超出提示词预算的工具裁掉。先运行 ${AGY_UPDATE_COMMAND}`, tooOld);
    return result;
  }
  const handshake = await probe(bin, { env });
  if (!handshake.compatible) {
    result.note = t(`ACP 握手失败：${handshake.reason}`, `ACP handshake failed: ${handshake.reason}`);
    return result;
  }
  const login = await agyLoginCheck(execFileImpl, bin, env);
  if (!login.ok) {
    if (/sign in/i.test(login.stderr)) {
      result.note = t('未登录：先运行 agy 登录', 'not logged in: run agy and sign in first');
      return result;
    }
    const detail = login.stderr.trim().split('\n').at(-1) || `${bin} models`;
    result.note = t(`无法列出模型：${detail}`, `Could not list models: ${detail}`);
    return result;
  }
  result.available = true;
  result.note = t(`protocol 兼容（${versionLabel}），已登录`,
    `ACP compatible (${versionLabel}), logged in`);
  return result;
}

// The start of detecting a CLI: an explicit `binEnv` is authoritative, else
// `command` is looked up on PATH; then it must run `--version`. Returns the
// result to report and the version's first line, or no version when the note
// already says why the CLI cannot be used.
async function locateCli({ id, label, command, binEnv, env, execFileImpl }) {
  const explicit = env[binEnv]?.trim();
  const bin = explicit ? locateBinary(explicit, env) : which(command, env);
  const result = { id, label, model: id, bin: bin ?? null, binEnv, installed: Boolean(bin), available: false, note: '' };
  if (!bin) {
    result.note = explicit
      ? t(`找不到可执行文件：${explicit}（既不是绝对路径，也不在 PATH 里）`,
        `Cannot find the executable ${explicit}: it is neither an absolute path nor on PATH`)
      : t('未安装', 'not installed');
    return { result };
  }
  const version = await run(execFileImpl, bin, ['--version'], env);
  if (!version.ok) {
    result.note = t(`无法执行：${bin}`, `Cannot execute: ${bin}`);
    return { result };
  }
  return { result, version: version.stdout.trim().split(/\r?\n/)[0] || 'unknown' };
}

// GitHub Copilot runs as its headless server; the probe also reads the login.
export async function detectCopilot({ env = process.env, execFileImpl = execFile, probe = probeCopilotHeadless } = {}) {
  const { result, version } = await locateCli({
    id: 'copilot', label: RUNTIME_LABELS.copilot, command: 'copilot', binEnv: 'COPILOT_BIN', env, execFileImpl,
  });
  if (!version) return result;
  const handshake = await probe(result.bin, { env });
  if (!handshake.compatible) {
    result.note = t(`headless 握手失败：${handshake.reason}`, `Headless handshake failed: ${handshake.reason}`);
  } else if (!handshake.loggedIn) {
    result.note = t('未登录：先运行 copilot login', 'not logged in: run copilot login first');
  } else {
    result.available = true;
    result.note = t(`protocol 兼容（${version}），已登录`, `Headless protocol compatible (${version}), logged in`);
  }
  return result;
}

// Droid's login is a FACTORY_API_KEY or one of these files in the Factory
// home; their contents are opaque (on macOS a keychain-encrypted blob).
const DROID_AUTH_FILES = ['auth.v2.loginkeychain', 'auth.v2.keyring', 'auth.v2.file', 'auth.v2.key', 'auth.json'];

function hasDroidLogin(env) {
  if (env.FACTORY_API_KEY?.trim()) return true;
  const root = env.FACTORY_HOME_OVERRIDE?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return DROID_AUTH_FILES.some((name) => fs.existsSync(path.join(root, '.factory', name)));
}

// Factory Droid runs in stream-jsonrpc mode. Nothing shows that its session
// call proves a login (not measured signed out), so the login is read from
// the environment and the Factory home instead.
export async function detectDroid({ env = process.env, execFileImpl = execFile, probe = probeDroidJsonRpc } = {}) {
  const { result, version } = await locateCli({
    id: 'droid', label: RUNTIME_LABELS.droid, command: 'droid', binEnv: 'DROID_BIN', env, execFileImpl,
  });
  if (!version) return result;
  const handshake = await probe(result.bin, { env });
  if (!handshake.compatible) {
    result.note = t(`stream-jsonrpc 握手失败：${handshake.reason}`, `stream-jsonrpc handshake failed: ${handshake.reason}`);
  } else if (!hasDroidLogin(env)) {
    result.note = t('未登录：先运行 droid 登录或设置 FACTORY_API_KEY', 'not logged in: run droid and sign in or set FACTORY_API_KEY');
  } else {
    result.available = true;
    result.note = t(`protocol 兼容（${version}），已登录`, `stream-jsonrpc compatible (${version}), logged in`);
  }
  return result;
}

// DeerFlow runs embedded via deerflow-bridge.py using the Python environment
// where `deerflow-harness` is installed (`DEERFLOW_PYTHON` or `DEERFLOW_BIN`'s shebang).
export async function detectDeerflow({ env = process.env, execFileImpl = execFile } = {}) {
  const result = {
    id: 'deerflow',
    label: RUNTIME_LABELS.deerflow,
    model: 'deerflow',
    bin: null,
    binEnv: 'DEERFLOW_PYTHON',
    available: false,
    note: '',
  };
  const python = resolveDeerflowPython({}, env);
  if (!python) {
    result.note = t(
      '未安装：请安装 deerflow-harness 或设置 DEERFLOW_PYTHON / DEERFLOW_BIN',
      'not installed: install deerflow-harness or set DEERFLOW_PYTHON / DEERFLOW_BIN',
    );
    return result;
  }
  result.bin = python;
  const check = await run(execFileImpl, python, [
    '-c',
    'import importlib.metadata, deerflow.client, langgraph.checkpoint.sqlite; print(importlib.metadata.version("deerflow-harness"))',
  ], env);
  if (!check.ok) {
    result.note = t(
      'Python 环境缺少 deerflow-harness 或 langgraph-checkpoint-sqlite',
      'Python environment is missing deerflow-harness or langgraph-checkpoint-sqlite',
    );
    return result;
  }
  const version = check.stdout.trim().split(/\r?\n/)[0] || 'dev';
  const cfgPath = resolveDeerflowConfigPath({}, env);
  if (!cfgPath) {
    result.note = t(
      `已安装（${version}），但未找到 config.yaml：请设置 DEERFLOW_CONFIG 或 DEER_FLOW_CONFIG_PATH`,
      `installed (${version}), but config.yaml not found: set DEERFLOW_CONFIG or DEER_FLOW_CONFIG_PATH`,
    );
    return result;
  }
  result.available = true;
  result.note = t(
    `已就绪（${version}），配置：${path.basename(cfgPath)}`,
    `ready (${version}), config: ${path.basename(cfgPath)}`,
  );
  return result;
}
