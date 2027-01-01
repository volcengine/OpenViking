// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// External connectors from a Git repository. `ovsa connector add` installs the
// code once for this machine; each instance then turns a connector on or off,
// with its own variables, login and process. See docs/external-connector.md.
//
//   ~/.ov-superagent/connectors/<id>/        shared
//     installed.json                         source, current version and its Python
//     <version>/src
//   <dataDir>/connectors/<id>-<key>/         one instance's own, named in its entry
//     variables.json                         0600
//     state/                                 login and data of the connector
//
// <key> stands for the repository and the directory in it, so that another
// connector with the same id never gets this login. An update leaves earlier
// versions: a running instance restarts its connector from the one it was
// started with.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs, promisify } from 'node:util';
import { isInside } from '../../console/src/pm2.mjs';
import { connectorSettings, privateRegularFile, projectDir } from '../../daemon/src/config.mjs';
import { ConnectorProcess, connectorInstances } from '../../daemon/src/connectors/process.mjs';
import { updateManifest } from '../../daemon/src/deployment-manifest.mjs';
import { InstanceLock, inspect } from '../../daemon/src/lock.mjs';
import { safeError } from '../../daemon/src/logger.mjs';
import { findExecutable } from '../../daemon/src/platform/index.mjs';
import { ProcessRegistry, connectorEnv, readConnectorVariables } from '../../daemon/src/process-utils.mjs';
import { daemonAnswer } from './control.mjs';
import { t } from './i18n.mjs';
import { chooseInstance, connectorsOf, imLabel, loadInstances } from './instances.mjs';
import { manifestPath, superagentCommand, superagentHome } from './manifest.mjs';
import { GoBack, PromptAborted } from './prompt.mjs';
import { showScan, showWait } from './qr.mjs';

const { BUILTIN_CONNECTORS, EXTERNAL_CONNECTOR_ID, RESERVED_CONNECTOR_IDS, consoleTargetsFor, resolvedDeploymentDaemonEnv } = createRequire(import.meta.url)('../../../deployment-config.cjs');

const MANIFEST_FILE = 'ovsa.connector.json';
const MAX_MANIFEST_BYTES = 64 * 1024;
const FIELDS = ['schemaVersion', 'id', 'runtime', 'entry', 'notice', 'install', 'login', 'prompt', 'requires', 'env'];
// Variables that decide which program runs, or what the daemon tells it.
const HOST_VARIABLE = /^(?:PATH|HOME|SHELL|ENV|IFS|TMPDIR|PYTHON.*|(?:LD|DYLD|NODE|GIT|BASH|PERSONAL_AGENT)_.*)$/;
// For the downloads of an install script. A daemon is not given these, so a
// running connector that needs one declares it.
const DOWNLOAD = /^(?:HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE)$/i;
const execFileAsync = promisify(execFile);

const invalid = (what) => new Error(t(`${MANIFEST_FILE} 不合规：${what}`, `${MANIFEST_FILE} is invalid: ${what}`));
const pick = (env, wanted) => Object.fromEntries(Object.entries(env).filter(([name]) => wanted(name)));
const readText = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const printable = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max
  && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value);
const validRule = (rule) => isObject(rule)
  && Object.keys(rule).every((key) => ['label', 'required', 'secret', 'default'].includes(key))
  && (rule.label === undefined || printable(rule.label, 96))
  && [rule.required, rule.secret].every((value) => value === undefined || typeof value === 'boolean')
  && (rule.default === undefined || (typeof rule.default === 'string' && !rule.secret));

// Opens the manifest and no other file: the repository may not be trusted yet.
function readConnectorManifest(source) {
  const file = path.join(source, MANIFEST_FILE);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) throw invalid(t('要是 64 KiB 以内的普通文件', 'it must be a regular file of at most 64 KiB'));
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw invalid('JSON'); }
  if (!isObject(value)) throw invalid('JSON');
  const unknown = Object.keys(value).find((key) => !FIELDS.includes(key));
  if (unknown) throw invalid(unknown);
  if (value.schemaVersion !== 1) throw invalid('schemaVersion');
  // email-… is for mailboxes, which setup names after the ones it knows.
  if (typeof value.id !== 'string' || !EXTERNAL_CONNECTOR_ID.test(value.id) || value.id.startsWith('email-')
    || [...BUILTIN_CONNECTORS, ...RESERVED_CONNECTOR_IDS].includes(value.id)) throw invalid('id');
  if (!['node', 'python3'].includes(value.runtime)) throw invalid('runtime');
  if (!printable(value.notice, 600)) throw invalid('notice');
  for (const field of ['entry', 'install', 'login', 'prompt']) {
    if (field !== 'entry' && value[field] === undefined) continue;
    if (typeof value[field] !== 'string' || !isInside(source, path.resolve(source, value[field]))) throw invalid(field);
  }
  const { requires = [], env = {} } = value;
  if (!Array.isArray(requires) || requires.some((id) => !BUILTIN_CONNECTORS.includes(id))) throw invalid('requires');
  if (!isObject(env)) throw invalid('env');
  const bad = Object.entries(env).find(([name, rule]) => !/^[A-Z][A-Z0-9_]{0,95}$/.test(name) || HOST_VARIABLE.test(name) || !validRule(rule));
  if (bad) throw invalid(`env.${bad[0]}`);
  return { ...value, requires, env };
}

// A link must not lead out of the connector: the prompt, for one, goes to the model.
function checkDeclaredFiles(source, manifest) {
  const root = fs.realpathSync(source);
  const bad = ['entry', 'install', 'login', 'prompt'].find((field) => {
    if (manifest[field] === undefined) return false;
    const file = path.resolve(source, manifest[field]);
    return !fs.statSync(file, { throwIfNoEntry: false })?.isFile() || !isInside(root, fs.realpathSync(file));
  });
  if (bad) throw invalid(bad);
}

// Checks the repository out in `work` and resolves the commit. Git runs as the
// user does, so a private repository works the way `git clone` does for them.
async function checkOut({ repo, ref, work, env, signal }) {
  const local = fs.existsSync(repo);
  // No option, no remote helper, and no credential: the address is shown and saved.
  if (!local && /^-|::|[?#\s]|^https?:\/\/[^/]*@|\/\/[^/@]*:[^/@]*@/i.test(repo)) throw new Error(t('仓库地址不合规；密钥不要写在地址里', 'The repository address is invalid; do not put a credential in it'));
  if (/^[-+^]|[:*\s]/.test(ref)) throw new Error(t('--ref 要填分支、标签或完整的提交', '--ref takes a branch, a tag or a full commit'));
  const from = local ? path.resolve(repo) : repo;
  const git = async (...args) => (await execFileAsync('git', ['-c', `core.hooksPath=${os.devNull}`, '-C', work, ...args],
    { env: { ...env, GIT_ALLOW_PROTOCOL: 'https:ssh:file', GIT_LFS_SKIP_SMUDGE: '1' }, timeout: 120_000, signal })).stdout.trim();
  let commit;
  try {
    await git('init', '-q');
    await git('fetch', '-q', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', from, ref);
    commit = await git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
    await git('checkout', '-q', '--detach', commit);
  } catch (error) {
    const why = safeError(error.stderr || error).trim().split('\n').at(-1);
    throw new Error(t(`取不到 ${repo} 的 ${ref}：${why}`, `Could not fetch ${ref} of ${repo}: ${why}`));
  }
  fs.rmSync(path.join(work, '.git'), { recursive: true, force: true });
  return { repo: from, ref, commit };
}

// The connectors of a repository: one at its root, or one per directory in it.
function findConnectors(work) {
  const has = (dir) => Boolean(fs.lstatSync(path.join(work, dir, MANIFEST_FILE), { throwIfNoEntry: false }));
  const dirs = has('.') ? ['.'] : fs.readdirSync(work, { withFileTypes: true }).filter((entry) => entry.isDirectory() && has(entry.name)).map(({ name }) => name);
  if (!dirs.length) throw new Error(t(`仓库的根目录和一级目录里都没有 ${MANIFEST_FILE}`, `The repository has no ${MANIFEST_FILE} at its root or in a directory there`));
  const found = dirs.map((dir) => ({ dir, ...readConnectorManifest(path.join(work, dir)) }));
  const twice = found.find(({ id }, index) => found.findIndex((other) => other.id === id) !== index);
  if (twice) throw invalid(`id ${twice.id}`);
  return found;
}

// NAME=value lines for the variables `env` declares; nothing is expanded, and
// a line that is wrong is named by its number, since it may hold a key.
function readVariables(file, env) {
  const values = {};
  fs.readFileSync(privateRegularFile(path.resolve(file), file), 'utf8').split(/\r?\n/).forEach((line, index) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return;
    const name = line.slice(0, Math.max(0, line.indexOf('='))).trim();
    if (!Object.hasOwn(env, name)) throw new Error(t(`${file} 第 ${index + 1} 行不是这个渠道声明的变量`, `Line ${index + 1} of ${file} is not a variable this connector declares`));
    values[name] = line.slice(line.indexOf('=') + 1).trim();
  });
  return values;
}

// Asks for every variable, or, without `again`, for a required one the instance
// lacks. Nothing is asked with a file, or without a prompter. A saved value is never shown: an
// update may no longer call it a secret.
async function askVariables({ prompter, agent, id, env, saved, file, again }) {
  const given = file ? readVariables(file, env) : {};
  const isAsked = (name) => again || (env[name].required && !saved[name] && !env[name].default);
  const asks = prompter && !file && Object.keys(env).some(isAsked);
  if (asks) prompter.info(t(`实例 ${agent.id} 的 ${id}：`, `${id} for instance ${agent.id}:`));
  const values = {};
  for (const [name, { label = name, required = false, secret = false, default: fallback = '' }] of Object.entries(env)) {
    const shown = label === name ? name : `${label} (${name})`;
    let value = given[name] ?? (required ? saved[name] || fallback : saved[name] ?? fallback);
    if (asks && isAsked(name)
      && !(saved[name] && await prompter.confirm(t(`${shown} 已配置，沿用吗？`, `${shown} is set. Keep it?`)))) {
      if (!secret) {
        value = await prompter.text(shown, { initial: fallback, label,
          validate: (typed) => (required && !typed ? t('这一项必填', 'This is required') : null) });
      } else {
        value = required || await prompter.confirm(t(`填写 ${shown} 吗？`, `Enter ${shown}?`), false) ? await prompter.secret(shown, { label }) : '';
      }
    }
    if (required && !value) throw new Error(t(`缺少 ${name}`, `${name} is missing`));
    values[name] = value;
  }
  return values;
}

// This Node by a path that outlives an upgrade: the one under `current`.
function lastingNode(env) {
  const current = path.join(superagentHome(env), 'current');
  const node = fs.realpathSync(process.execPath);
  const release = fs.existsSync(current) ? fs.realpathSync(current) : null;
  return release && isInside(release, node) ? path.join(current, path.relative(release, node)) : process.execPath;
}

// Starts and checks the connector the way the daemon will, without subscribing.
async function verifyConnector({ entry, agent, env, signal, hide }) {
  const daemonEnv = resolvedDeploymentDaemonEnv(loadInstances(env), env);
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const config = { ...connectorSettings(daemonEnv), connectors: [entry.id], externalConnectors: [entry], projectDir, dataDir: agent.dataDir,
    tempDir: agent.tempDir || daemonEnv.OV_SUPERAGENT_TEMP_DIR || path.join(agent.dataDir, 'tmp') };
  const connector = new ConnectorProcess(connectorInstances(config)[0], config, new ProcessRegistry(logger), logger);
  signal.throwIfAborted();
  try {
    const ended = new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    await Promise.race([connector.preflight(), ended]);
  } catch (error) {
    // It described itself and then refused the check: a login may be what it lacks.
    // One that exited or did not answer has not refused.
    const refused = Boolean(connector.manifest?.name === entry.id && connector.child && !/ timed out after \d+ms$/.test(error.message));
    const why = hide(error.message);
    throw Object.assign(new Error(t(`${entry.id} 自检没通过：${why}`, `${entry.id} did not pass its check: ${why}`)), { refused });
  } finally {
    await connector.stop();
  }
}

const connectorsHome = (env) => path.join(superagentHome(env), 'connectors');

export const isInstalled = (id, env) => EXTERNAL_CONNECTOR_ID.test(id) && fs.existsSync(path.join(connectorsHome(env), id, 'installed.json'));

// Undefined when it is not installed. One that cannot be read, such as after an
// interrupted install, is `broken`: installing it again or removing it still works.
function readInstalled(id, env) {
  const home = path.join(connectorsHome(env), id);
  const record = EXTERNAL_CONNECTOR_ID.test(id) ? readText(path.join(home, 'installed.json')) : null;
  if (record === null) return undefined;
  let source;
  try {
    const installed = JSON.parse(record);
    source = installed.source;
    const build = readBuild(path.join(home, installed.version));
    if (build.manifest.runtime === 'python3') fs.accessSync(installed.python, fs.constants.X_OK);
    return { id, home, source, python: installed.python, ...build };
  } catch {
    return { id, home, source, broken: true };
  }
}

// A build with every file it declares.
function readBuild(build) {
  const source = path.join(build, 'src');
  const manifest = readConnectorManifest(source);
  checkDeclaredFiles(source, manifest);
  return { build, manifest };
}

// The connectors installed on this machine, by id.
function installedConnectors(env) {
  let ids;
  try { ids = fs.readdirSync(connectorsHome(env)).sort(); } catch { return []; }
  return ids.map((id) => readInstalled(id, env)).filter(Boolean);
}

function installedConnector(id, env, { broken = false } = {}) {
  const connector = readInstalled(id, env);
  if (!connector) throw new Error(t(`本机没有装 ${id}：先运行 ${superagentCommand(env)} connector add <仓库>`, `${id} is not installed: run ${superagentCommand(env)} connector add <repository> first`));
  if (connector.broken && !broken) throw new Error(t(`${id} 的安装不完整：重新运行 ${superagentCommand(env)} connector add <仓库>`, `${id} is not completely installed: run ${superagentCommand(env)} connector add <repository> again`));
  return connector;
}

// The instance's entry when it runs the installed connector, and not a program
// of the same name added to config.json by hand.
export function entryOf(id, agent, env) {
  return (agent.externalConnectors ?? []).find((entry) => entry.id === id && isInside(path.join(connectorsHome(env), id), entry.args?.[0] ?? '')) ?? null;
}

// What setup offers for an instance: what it has on, in the version it runs, and
// what else is installed. One configured by hand under the same name is not
// offered, nor is a broken one.
export function offeredConnectors(agent, env) {
  return installedConnectors(env).flatMap((connector) => {
    const entry = entryOf(connector.id, agent, env);
    if (!entry) return connector.broken || connectorsOf(agent).includes(connector.id) ? [] : [connector];
    const build = path.dirname(entry.cwd);
    if (build === connector.build) return [connector];
    // One that cannot be read can still be turned off.
    try { return [{ ...connector, ...readBuild(build) }]; } catch { return [{ ...connector, manifest: { requires: [], env: {} } }]; }
  });
}

// What to say when a connector needs a built-in one that is not among `connectors`.
export function lacksRequired({ id, manifest }, connectors) {
  const missing = manifest.requires.filter((name) => !connectors.includes(name)).map(imLabel);
  return missing.length ? t(`${id} 要先接入${missing.join('、')}`, `${id} needs ${missing.join(', ')} connected first`) : null;
}

// The directory an instance keeps its variables and login of a connector in.
function ownDirectory({ id, source }) {
  const key = createHash('sha256').update(JSON.stringify([source.repo, source.dir])).digest('hex').slice(0, 8);
  return `${id}-${key}`;
}

// What config.json says about an installed connector that is on.
function connectorEntry(connector, env, variables = 'variables.json') {
  const { id, build, manifest, python } = connector;
  const cwd = path.join(build, 'src');
  return { id, command: python ?? lastingNode(env), args: [path.join(cwd, manifest.entry)], cwd, variables: `${ownDirectory(connector)}/${variables}`, env: Object.keys(manifest.env),
    ...(manifest.prompt ? { prompt: path.join(cwd, manifest.prompt) } : {}) };
}

// Matches a value as it is, and as JSON writes it, also inside other JSON: any
// character may be escaped, more than once.
// Only one part may take a run of backslashes, or a long one takes exponential time.
function asPrinted(value) {
  const letters = { '\b': 'b', '\f': 'f', '\n': 'n', '\r': 'r', '\t': 't' };
  return new RegExp(value.match(/\\+|[^\\]/g).map((part, index, parts) => {
    if (part[0] === '\\') return '(?:\\\\(?:u005c)?)+';
    const code = part.charCodeAt(0).toString(16).padStart(4, '0');
    const escaped = `(?:u${code}${letters[part] ? `|${letters[part]}` : ''})`;
    // After a backslash of the value, which took the run, an escape needs one more.
    return parts[index - 1]?.[0] === '\\' ? `(?:\\u${code}|(?<=(?:\\\\|u005c)\\\\)${escaped})` : `(?:\\\\*\\u${code}|\\\\+${escaped})`;
  }).join(''), 'gi');
}

// Takes the instance's values out of what a connector prints.
function hideValues(variables, env) {
  const values = Object.entries(variables).filter(([name, value]) => value && value !== env[name]?.default && (env[name]?.secret || value.length >= 4))
    .map(([, value]) => value).sort((left, right) => right.length - left.length).map(asPrinted);
  // No value holds such a run, and a long one still takes too long to match.
  return (text) => safeError(values.reduce((rest, value) => rest.replace(value, '[REDACTED]'), text.replace(/\\{200,}/g, (run) => run.slice(0, 200))));
}

// Ctrl-C aborts `ending` instead of ending the process, which then cleans up.
// Returns how to stop that.
function abortOn(events, ending) {
  const abort = () => ending.abort(new PromptAborted());
  for (const event of events) process.on(event, abort);
  return () => { for (const event of events) process.off(event, abort); };
}

// Runs `work` with a line on screen that says what it waits for. ←, Ctrl-C and a
// setup cancelled in the console abort `screen.signal`, and so does the end of the process.
async function attended({ prompter, label, canGoBack = false }, work) {
  const ending = new AbortController();
  const { signal } = ending;
  const onBack = canGoBack ? () => ending.abort(new GoBack()) : null;
  // The console is a server with handlers of its own; ← is how its setup is cancelled.
  const release = abortOn(typeof prompter.scan === 'function' ? ['exit'] : ['exit', 'SIGINT', 'SIGTERM'], ending);
  let view = null;
  const show = (open) => { view?.stop(); view = null; view = open(); };
  const screen = {
    signal,
    fail: (error) => ending.abort(error),
    say: (text) => view.say(text),
    wait: (text) => show(() => showWait(prompter, { label: text, onBack })),
    scan: (options) => show(() => showScan(prompter, { ...options, onBack })),
  };
  try {
    screen.wait(label);
    await work(screen).catch((error) => { if (!signal.aborted) throw error; });
    signal.throwIfAborted();
  } finally {
    release();
    view?.stop();
  }
}

// Runs `work` while no other command installs, checks or signs in a connector.
async function exclusively(env, work) {
  const lock = new InstanceLock(path.join(connectorsHome(env), '.lock'));
  try { lock.acquire(); } catch (error) {
    throw error.code === 'lock_held' ? new Error(t('另一个操作正在处理外部渠道，等它结束再运行', 'Another command is working on external connectors; run this again when it is done')) : error;
  }
  try { return await work(); } finally { lock.release(); }
}

// Runs the connector's login script. A line {"scan": <content>, "where": <app>} on
// its stdout is shown as a code to scan; any other line is shown as it is.
async function signIn({ connector: { id, build, manifest, python }, agent, state, variables, hide, screen, env }) {
  const { signal } = screen;
  const source = path.join(build, 'src');
  signal.throwIfAborted();
  const child = spawn(python ?? process.execPath, [path.join(source, manifest.login), state],
    { cwd: source, env: connectorEnv(variables, Object.keys(manifest.env), env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
  // Aborted, it is waited for: it may be writing the login.
  const ended = new Promise((resolve, reject) => { child.once('error', (error) => { if (!signal.aborted) reject(error); }).once('close', resolve); });
  const show = (line) => {
    if (signal.aborted || !line.trim()) return;
    let value = null;
    try { value = JSON.parse(line); } catch { /* Text to show. */ }
    if (typeof value?.scan !== 'string') { screen.say(hide(line)); return; }
    const where = printable(value.where, 32) ? value.where : id;
    // Nothing awaits this line, so a code that cannot be drawn ends the login.
    try {
      screen.scan({ url: value.scan, where, env, title: t(`用${where}扫码，给实例 ${agent.id} 登录 ${id}`, `Scan with ${where} to sign ${agent.id} in to ${id}`) });
    } catch (error) { screen.fail(error); }
  };
  for (const stream of [child.stdout, child.stderr]) readline.createInterface({ input: stream }).on('line', show);
  const code = await ended;
  signal.throwIfAborted();
  if (code !== 0) throw new Error(t(`${id} 没有登录成功`, `${id} was not signed in`));
}

// Turns a connector on for one instance: its variables, a check the way the
// daemon starts it, and a login when it refuses that check. One that is on and was
// set up keeps its login: only `ovsa login` replaces it. An update (`again` is
// false) asks for nothing but a missing variable, and never for a login.
// Its variables and config.json change only after that, both or neither.
async function connect({ connector, agent, prompter, env, file, ask = true, again = true, canGoBack = false }) {
  const { id, manifest } = connector;
  const lacking = lacksRequired(connector, connectorsOf(agent));
  if (lacking) throw new Error(lacking);
  const home = path.join(agent.dataDir, 'connectors', ownDirectory(connector));
  const state = path.join(home, 'state');
  const kept = path.join(home, 'variables.json');
  const before = readText(kept);
  const saved = before === null ? null : readConnectorVariables(kept);
  const variables = { ...saved, ...await askVariables({ prompter: ask ? prompter : null, agent, id, env: manifest.env, saved: saved ?? {}, file, again }) };
  const text = `${JSON.stringify(variables, null, 2)}\n`;
  const hide = hideValues(variables, manifest.env);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const name = `variables-${randomBytes(3).toString('hex')}.json`;
  const candidate = path.join(home, name);
  const label = t(`检查 ${agent.id} 的 ${id}`, `Checking ${id} for ${agent.id}`);
  await attended({ prompter, label, canGoBack }, async (screen) => {
    const check = () => verifyConnector({ entry: connectorEntry(connector, env, name), agent, env, signal: screen.signal, hide });
    const drop = () => fs.rmSync(candidate, { force: true });
    screen.signal.addEventListener('abort', drop, { once: true });
    try {
      fs.writeFileSync(candidate, text, { mode: 0o600, flag: 'wx' });
      await check().catch(async (error) => {
        if (!error.refused || !manifest.login) throw error;
        const now = entryOf(id, agent, env);
        if (!again || (now && saved)) {
          // `login` runs the version that is on, so another one is turned on anew.
          const steps = !saved ? ['connector on'] : now.cwd === path.join(connector.build, 'src') ? ['login'] : ['connector off', 'connector on'];
          const command = steps.map((step) => `${superagentCommand(env)} ${step} ${id} ${agent.id}`).join('; ');
          throw new Error(t(`${error.message}；要重新登录，运行 ${command}`, `${error.message}; to sign in, run ${command}`));
        }
        await signIn({ connector, agent, state, variables, hide, screen, env });
        screen.wait(label);
        await check();
      });
    } finally {
      drop();
    }
  });
  const put = (content) => {
    try {
      fs.writeFileSync(candidate, content, { mode: 0o600, flag: 'wx' });
      fs.renameSync(candidate, kept);
    } finally { fs.rmSync(candidate, { force: true }); }
  };
  put(text);
  try {
    saveEntry({ id, agent, entry: connectorEntry(connector, env), env });
  } catch (error) {
    if (before === null) fs.rmSync(kept, { force: true }); else put(before);
    throw error;
  }
}

// Puts an entry in the instance's configuration, or takes the connector out.
function saveEntry({ id, agent, entry = null, env }) {
  updateManifest(manifestPath(env), (value, now) => {
    if (JSON.stringify(now.agents.find((item) => item.id === agent.id)) !== JSON.stringify(agent)) {
      throw new Error(t('实例配置已被其他操作修改，请重新运行', 'The instance configuration changed elsewhere; run this again'));
    }
    const target = value.agents.find((item) => item.id === agent.id);
    const connectors = connectorsOf(target);
    const entries = target.externalConnectors ?? [];
    // In place: without a `channel`, the first connector is the primary one.
    if (!entry) Object.assign(target, { connectors: connectors.filter((item) => item !== id), externalConnectors: entries.filter((item) => item.id !== id) });
    else if (connectors.includes(id)) target.externalConnectors = entries.map((item) => (item.id === id ? entry : item));
    else Object.assign(target, { connectors: [...connectors, id], externalConnectors: [...entries, entry] });
    if (!target.externalConnectors.length) delete target.externalConnectors;
    if (!entry && target.channelNames) {
      delete target.channelNames[id];
      if (!Object.keys(target.channelNames).length) delete target.channelNames;
    }
  });
}

// The commands that restart these instances.
const restartHint = (env, agents) => agents.map((id) => `${superagentCommand(env)} restart ${id}`).join('; ');

// Copies one connector out of the checkout and runs its install script.
async function installOne({ found, work, source, env, signal }) {
  const { id, dir, runtime, install } = found;
  const from = path.join(work, dir);
  const python = runtime === 'python3' ? findExecutable('python3', env) : null;
  if (runtime === 'python3' && !python) throw new Error(t(`${id} 需要 python3，先装上`, `${id} needs python3; install it first`));
  const home = path.join(connectorsHome(env), id);
  const version = `${source.commit.slice(0, 12)}-${randomBytes(3).toString('hex')}`;
  const build = path.join(home, version);
  const src = path.join(build, 'src');
  fs.mkdirSync(build, { recursive: true, mode: 0o700 });
  try {
    fs.cpSync(from, src, { recursive: true, verbatimSymlinks: true });
    if (install) {
      const code = await new Promise((resolve, reject) => {
        spawn(python ?? process.execPath, [path.join(src, install)],
          { cwd: src, env: { ...pick(env, (name) => DOWNLOAD.test(name)), ...connectorEnv({}, [], env) }, stdio: 'inherit', signal })
          // Aborted, it is waited for: it may be writing where the cleanup deletes.
          .once('error', (error) => { if (!signal.aborted) reject(error); }).once('exit', resolve);
      });
      signal.throwIfAborted();
      if (code !== 0) throw new Error(t(`${id} 的安装脚本没有成功`, `The install script of ${id} failed`));
    }
    const installed = { id, source: { repo: source.repo, dir, commit: source.commit }, ...(python ? { python } : {}), ...readBuild(build) };
    const next = path.join(build, 'installed.json');
    fs.writeFileSync(next, `${JSON.stringify({ source: installed.source, version, python: installed.python }, null, 2)}\n`);
    fs.renameSync(next, path.join(home, 'installed.json'));
    return installed;
  } catch (error) {
    fs.rmSync(build, { recursive: true, force: true });
    throw error;
  }
}

// Moves the instances that have it on to the installed version. One whose check
// fails keeps the version it has.
async function updateInstances({ connector, prompter, ask, env }) {
  for (const agent of loadInstances(env)?.agents ?? []) {
    const entry = entryOf(connector.id, agent, env);
    if (!entry || isInside(connector.build, entry.args[0])) continue;
    try {
      await connect({ connector, agent, prompter, env, ask, again: false });
      prompter.success(t(`${agent.id} 的 ${connector.id} 已更新，重启后生效：${restartHint(env, [agent.id])}`, `${connector.id} is updated for ${agent.id}. Restart to use it: ${restartHint(env, [agent.id])}`));
    } catch (error) {
      if (error instanceof PromptAborted) throw error;
      prompter.warn(t(`${agent.id} 的 ${connector.id} 还是旧版本：${error.message}`, `${agent.id} stays on the earlier ${connector.id}: ${error.message}`));
    }
  }
}

async function add([repo, ...ids], { ref = 'main', yes = false }, { prompter, env }) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-connector-')));
  const ending = new AbortController();
  const { signal } = ending;
  const release = abortOn(['SIGINT', 'SIGTERM'], ending);
  try {
    const source = await checkOut({ repo, ref, work, env, signal });
    let found = findConnectors(work);
    const unknown = ids.find((id) => !found.some((item) => item.id === id));
    if (unknown) throw new Error(t(`仓库里没有 ${unknown}，有：${found.map(({ id }) => id).join('、')}`, `The repository has no ${unknown}; it has ${found.map(({ id }) => id).join(', ')}`));
    if (ids.length) found = found.filter(({ id }) => ids.includes(id));
    else if (found.length > 1 && !yes) {
      const picked = await prompter.multiselect(t('安装哪些渠道', 'Which connectors to install'),
        found.map(({ id }) => ({ label: id, value: id })), { initial: found.map((_, index) => index) });
      found = found.filter(({ id }) => picked.includes(id));
    }
    for (const item of found) checkDeclaredFiles(path.join(work, item.dir), item);
    const before = new Map(found.map(({ id }) => [id, readInstalled(id, env)]));
    const other = found.find(({ id, dir }) => before.get(id)?.source && (before.get(id).source.repo !== source.repo || before.get(id).source.dir !== dir));
    if (other) {
      throw new Error(t(`${other.id} 已从 ${before.get(other.id).source.repo} 安装；要换来源，先运行 ${superagentCommand(env)} connector remove ${other.id}`,
        `${other.id} is installed from ${before.get(other.id).source.repo}; to change that, run ${superagentCommand(env)} connector remove ${other.id} first`));
    }
    const fresh = found.filter(({ id }) => before.get(id)?.broken || before.get(id)?.source.commit !== source.commit);
    if (fresh.length) {
      prompter.info(`${source.repo}  ${source.ref} @ ${source.commit}`);
      for (const { id, notice } of fresh) prompter.warn(`${id}: ${notice}`);
      if (!yes && !await prompter.confirm(t('渠道以你的系统账号运行，只装你信任的代码。安装吗？', 'Connectors run as your system user; install only code you trust. Install?'), false)) {
        prompter.info(t('没有安装', 'Not installed'));
        return 1;
      }
    }
    for (const item of found) {
      const connector = !fresh.includes(item) ? before.get(item.id) : await installOne({ found: item, work, source, env, signal });
      prompter.success(fresh.includes(item) ? t(`${item.id} 已安装`, `${item.id} is installed`) : t(`${item.id} 已是最新`, `${item.id} is up to date`));
      await updateInstances({ connector, prompter, ask: !yes, env });
    }
    const agents = loadInstances(env)?.agents ?? [];
    const unused = found.filter(({ id }) => !agents.some((agent) => entryOf(id, agent, env)));
    for (const { id } of unused) prompter.info(t(`给实例打开：${superagentCommand(env)} connector on ${id}`, `Turn it on for an instance: ${superagentCommand(env)} connector on ${id}`));
    return 0;
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    release();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function on([id, instance], { variables: file }, { prompter, env }) {
  const connector = installedConnector(id, env);
  const agent = await chooseInstance({ deployment: loadInstances(env), requested: instance, prompter, question: t(`给哪个实例打开 ${id}`, `Which instance gets ${id}`) });
  const entry = entryOf(id, agent, env);
  if (!entry && agent.connectors.includes(id)) {
    throw new Error(t(`${agent.id} 已经有手工配置的 ${id}：先从 config.json 里去掉它`, `${agent.id} has a ${id} configured by hand: take it out of config.json first`));
  }
  await connect({ connector, agent, prompter, env, file });
  prompter.success(t(`${agent.id} 已打开 ${id}，重启后生效：${restartHint(env, [agent.id])}`, `${id} is on for ${agent.id}. Restart to use it: ${restartHint(env, [agent.id])}`));
  return 0;
}

// Turns a connector on for an instance that setup has just saved.
export const turnOn = ({ connector, instance, prompter, env, canGoBack }) => exclusively(env, () => connect({
  connector, agent: loadInstances(env).agents.find(({ id }) => id === instance), prompter, env, canGoBack,
}));

async function off([id, instance], _options, { prompter, env }) {
  const deployment = loadInstances(env);
  const agents = (deployment?.agents ?? []).filter((agent) => entryOf(id, agent, env));
  if (!agents.length) throw new Error(t(`没有实例打开 ${id}`, `No instance has ${id} on`));
  const agent = await chooseInstance({ deployment: { ...deployment, agents }, requested: instance, prompter, question: t(`关掉哪个实例的 ${id}`, `Which instance turns ${id} off`) });
  if (agent.channel === id) {
    throw new Error(t(`${id} 是 ${agent.id} 的主渠道，先换一个：${superagentCommand(env)} setup`, `${id} is the primary channel of ${agent.id}; choose another first: ${superagentCommand(env)} setup`));
  }
  saveEntry({ id, agent, env });
  prompter.success(t(`${agent.id} 已关掉 ${id}，登录和变量保留。重启后生效：${restartHint(env, [agent.id])}`,
    `${id} is off for ${agent.id}; its login and variables are kept. Restart to apply: ${restartHint(env, [agent.id])}`));
  return 0;
}

function list(_args, _options, { prompter, env }) {
  const connectors = installedConnectors(env);
  const agents = loadInstances(env)?.agents ?? [];
  if (!connectors.length) prompter.info(t('本机还没有装外部渠道', 'No external connector is installed'));
  for (const { id, source, build, broken } of connectors) {
    if (broken) { prompter.warn(t(`${id}  安装不完整，重新安装或删除它`, `${id}  not completely installed; install it again or remove it`)); continue; }
    const where = agents.flatMap((agent) => {
      const entry = entryOf(id, agent, env);
      if (!entry) return [];
      return [isInside(build, entry.args[0]) ? agent.id : t(`${agent.id}（旧版本）`, `${agent.id} (earlier version)`)];
    });
    prompter.info(`${id}  ${where.length ? t(`打开：${where.join('、')}`, `on: ${where.join(', ')}`) : t('没有实例打开', 'on nowhere')}  ${source.repo} @ ${source.commit.slice(0, 12)}`);
  }
  return 0;
}

// The instances whose daemon may still run a connector that config.json has off:
// it says so, or it is up and cannot say yet.
async function stillRunning(id, deployment) {
  const running = [];
  const targets = consoleTargetsFor(deployment);
  for (const agent of deployment.agents.filter((item) => !connectorsOf(item).includes(id))) {
    if (['free', 'stale'].includes(inspect(path.join(agent.dataDir, 'daemon.lock')).state)) continue;
    const { body } = await daemonAnswer(targets[agent.id], { fetchImpl: fetch });
    if (!body?.connectors || Object.hasOwn(body.connectors, id)) running.push(agent.id);
  }
  return running;
}

async function remove([id], _options, { prompter, env }) {
  const connector = installedConnector(id, env, { broken: true });
  const deployment = loadInstances(env) ?? { agents: [] };
  const using = deployment.agents.filter((agent) => entryOf(id, agent, env)).map((agent) => agent.id);
  if (using.length) throw new Error(t(`${using.join('、')} 还开着 ${id}，先关掉`, `${using.join(', ')} still has ${id} on; turn it off first`));
  const running = await stillRunning(id, deployment);
  if (running.length) throw new Error(t(`${running.join('、')} 还在运行 ${id}，先重启：${restartHint(env, running)}`, `${running.join(', ')} still runs ${id}; restart first: ${restartHint(env, running)}`));
  fs.rmSync(connector.home, { recursive: true, force: true });
  prompter.success(t(`${id} 已从本机删除，各实例的登录和变量保留`, `${id} is removed; the instances' logins and variables are kept`));
  return 0;
}

// `ovsa login <connector>`: signs an instance in again, with the version it runs.
// The daemon restarts a connector whose login expired, so it picks the new one
// up by itself; one that still works keeps its account until a restart.
export async function reauthorizeConnector({ id, agent, prompter, env }) {
  const entry = entryOf(id, agent, env);
  const connector = { id, ...readBuild(path.dirname(entry.cwd)) };
  if (connector.manifest.runtime === 'python3') connector.python = entry.command;
  if (!connector.manifest.login) {
    throw new Error(t(`${id} 没有单独的登录；改变量用 ${superagentCommand(env)} connector on ${id} ${agent.id}`,
      `${id} has no login of its own; to change its variables, run ${superagentCommand(env)} connector on ${id} ${agent.id}`));
  }
  const file = path.join(agent.dataDir, 'connectors', entry.variables);
  const home = path.dirname(file);
  const variables = readConnectorVariables(file);
  const hide = hideValues(variables, connector.manifest.env);
  await exclusively(env, () => attended({ prompter, label: t(`登录 ${agent.id} 的 ${id}`, `Signing ${agent.id} in to ${id}`) },
    (screen) => signIn({ connector, agent, state: path.join(home, 'state'), variables, hide, screen, env })));
  prompter.success(t(`${agent.id} 的 ${id} 已重新登录`, `${id} is signed in again for ${agent.id}`));
  prompter.info(t(`如果换了账号，重启后生效：${restartHint(env, [agent.id])}`, `If the account changed, restart to use it: ${restartHint(env, [agent.id])}`));
}

const COMMANDS = {
  add: { run: add, args: [1, Infinity], options: { ref: { type: 'string' }, yes: { type: 'boolean' } } },
  on: { run: on, args: [1, 2], options: { variables: { type: 'string' } } },
  off: { run: off, args: [1, 2], options: {} },
  list: { run: list, args: [0, 0], options: {} },
  remove: { run: remove, args: [1, 1], options: {} },
};

// Resolves with null when the command line is not one of these.
export async function connectorCommand([name, ...args], { prompter, env = process.env }) {
  const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null;
  let parsed;
  try { parsed = command && parseArgs({ args, options: command.options, allowPositionals: true }); } catch { return null; }
  if (!parsed || parsed.positionals.length < command.args[0] || parsed.positionals.length > command.args[1]) return null;
  const run = () => command.run(parsed.positionals, parsed.values, { prompter, env });
  return command.run === list ? run() : exclusively(env, run);
}
